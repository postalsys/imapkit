/**
 * The Gmail API (https://developers.google.com/gmail/api/reference/rest) on the HTTP server of the OAuth provider,
 * with the `oauth.google` option. A request carries an access token of the provider with a Gmail scope, and acts on
 * the account of the token's user: the same mailboxes and messages IMAP shows (src/gmail/view.ts), changed through
 * the same operations, so a change made over one protocol is seen over the other and in users.history.
 *
 * Strict like the IMAP side: an unknown route, parameter value, label or search operator is an error, never ignored.
 */

import type http from 'node:http';
import { getMessageData, parseTree, partsOf } from '../mimeparser.js';
import type { IMAPServer } from '../server.js';
import type { Message } from '../types.js';
import type { MailStore } from '../mail-store.js';
import type { OAuthProvider } from '../oauth/provider.js';
import { readRaw } from '../rest.js';
import { GmailView, SYSTEM_LABELS, FLAG_LABELS } from './view.js';
import type { GmailMessage } from './view.js';
import { MESSAGE_FORMATS, attachmentData, findPart, messageResource, parseAttachmentId } from './resource.js';
import type { MessageFormat } from './resource.js';
import { SearchError, compileQuery, parseQuery } from './search.js';
import { HISTORY_TYPES, historyRecords } from './history.js';

import { GOOGLE_SCOPES } from '../oauth/scopes.js';
import { deliverToLocalRecipients, recipientsOf } from '../oauth/deliver.js';

export { GOOGLE_SCOPES };

const GMAIL_SCOPES = Object.keys(GOOGLE_SCOPES).filter(scope => /mail\.google\.com|gmail\./.test(scope));
const SCOPE = {
    full: 'https://mail.google.com/',
    modify: 'https://www.googleapis.com/auth/gmail.modify',
    readonly: 'https://www.googleapis.com/auth/gmail.readonly',
    metadata: 'https://www.googleapis.com/auth/gmail.metadata',
    send: 'https://www.googleapis.com/auth/gmail.send',
    compose: 'https://www.googleapis.com/auth/gmail.compose',
    insert: 'https://www.googleapis.com/auth/gmail.insert',
    labels: 'https://www.googleapis.com/auth/gmail.labels'
};

/**
 * Whether the scopes of a token allow a route, as Google documents them per method: the full scope allows
 * everything, gmail.modify all but permanent deletion, gmail.readonly every read, gmail.metadata reads without
 * message content, gmail.send and gmail.compose sending (compose also drafts), gmail.insert adding messages and
 * gmail.labels the labels
 */
function scopeAllows(scopes: string[], key: string, query: URLSearchParams): boolean {
    const has = (...names: (keyof typeof SCOPE)[]) => names.some(name => scopes.includes(SCOPE[name]));
    if (has('full')) {
        return true;
    }
    if (key === 'DELETE messages/*' || key === 'POST messages/batchDelete') {
        return false;
    }
    if (has('modify')) {
        return true;
    }
    if (key === 'GET profile' || key === 'GET settings/*' || key === 'POST watch' || key === 'POST stop') {
        return true;
    }
    if (/ labels(\/\*)?$/.test(key) && has('labels')) {
        return true;
    }
    if (key === 'POST messages/send' && has('send', 'compose')) {
        return true;
    }
    if (/^\S+ drafts(\/|$)/.test(key) && has('compose')) {
        return true;
    }
    if ((key === 'POST messages' || key === 'POST messages/import') && has('insert')) {
        return true;
    }
    if (key.startsWith('GET ')) {
        if (has('readonly')) {
            return true;
        }
        // metadata: no message content and no search
        const format = (query.get('format') || 'full').toLowerCase();
        const content =
            /attachments/.test(key) || ((key === 'GET messages/*' || key === 'GET threads/*') && !['minimal', 'metadata'].includes(format)) || query.has('q');
        return has('metadata') && !content;
    }
    return false;
}

/** The route of a request as `METHOD resource/id/sub/subId`, ids as `*` */
function routeKey(method: string, segments: string[]): string {
    const [resource, id, sub, subId] = segments;
    return (
        method + ' ' + [resource, id && (['batchModify', 'batchDelete', 'send', 'import'].includes(id) ? id : '*'), sub, subId && '*'].filter(Boolean).join('/')
    );
}

// a message upload is at most 35 MB raw, base64url in JSON makes it larger
const BODY_LIMIT = 64 * 1024 * 1024;
const LIST_DEFAULT = 100;
const LIST_MAX = 500;
const HISTORY_MAX = 500;
// Gmail history ids are positive, the change log counts from 0 (no change yet)
const HISTORY_OFFSET = 1;

/** An error in the shape Google APIs answer with */
export class GmailError extends Error {
    code: number;
    status: string;
    reason: string;
    constructor(code: number, message: string, status?: string, reason?: string) {
        super(message);
        this.code = code;
        this.status =
            status ||
            { 400: 'INVALID_ARGUMENT', 401: 'UNAUTHENTICATED', 403: 'PERMISSION_DENIED', 404: 'NOT_FOUND', 405: 'METHOD_NOT_ALLOWED' }[code] ||
            'UNKNOWN';
        this.reason = reason || { 400: 'invalidArgument', 401: 'authError', 403: 'insufficientPermissions', 404: 'notFound' }[code] || 'backendError';
    }
    body(): Record<string, unknown> {
        return {
            error: { code: this.code, message: this.message, errors: [{ message: this.message, domain: 'global', reason: this.reason }], status: this.status }
        };
    }
}

const invalid = (message: string) => new GmailError(400, message);
const notFound = (what = 'Requested entity was not found.') => new GmailError(404, what);

interface Request {
    method: string;
    segments: string[];
    query: URLSearchParams;
    /** read before the account's store is in scope: the scope does not survive an await */
    body: Buffer;
    contentType: string;
    url: string;
    upload: boolean;
}

interface Answer {
    status: number;
    body?: unknown;
}

const list = (query: URLSearchParams, name: string): string[] =>
    query
        .getAll(name)
        .flatMap(value => value.split(','))
        .map(value => value.trim())
        .filter(Boolean);

function pageOf<T>(items: T[], query: URLSearchParams, max = LIST_MAX, fallback = LIST_DEFAULT): { page: T[]; nextPageToken?: string } {
    const size = query.has('maxResults') ? Number(query.get('maxResults')) : fallback;
    if (!Number.isInteger(size) || size < 1) {
        throw invalid('Invalid maxResults');
    }
    const token = query.get('pageToken');
    const offset = token ? Number(Buffer.from(token, 'base64url').toString()) : 0;
    if (!Number.isInteger(offset) || offset < 0) {
        throw invalid('Invalid pageToken');
    }
    const end = offset + Math.min(size, max);
    return { page: items.slice(offset, end), ...(end < items.length ? { nextPageToken: Buffer.from(String(end)).toString('base64url') } : {}) };
}

function readJson(request: Request): Record<string, any> {
    if (!request.body.length) {
        return {};
    }
    if (!/^application\/json\b/i.test(request.contentType)) {
        throw invalid('The body must be application/json');
    }
    try {
        const parsed = JSON.parse(request.body.toString('utf-8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('not an object');
        }
        return parsed;
    } catch {
        throw invalid('Invalid JSON payload received.');
    }
}

/** A message in a request: JSON `{ raw }`, or an upload (message/rfc822, or multipart/related with JSON metadata) */
function readMessage(request: Request): { raw: string; metadata: Record<string, any> } {
    if (!request.upload) {
        const metadata = readJson(request);
        if (typeof metadata.raw !== 'string' || !metadata.raw) {
            throw invalid("'raw' RFC822 payload message string or uploading message via /upload/* URL required");
        }
        return { raw: Buffer.from(metadata.raw, 'base64url').toString('binary'), metadata };
    }
    const type = request.contentType;
    if (/^message\/rfc822\b/i.test(type)) {
        return { raw: request.body.toString('binary'), metadata: {} };
    }
    if (/^multipart\/related\b/i.test(type)) {
        const tree = parseTree('Content-Type: ' + type + '\r\n\r\n' + request.body.toString('binary'));
        const [meta, message] = partsOf(tree) || [];
        if (!meta || !message) {
            throw invalid('A multipart upload has the metadata and the message');
        }
        let metadata: Record<string, any>;
        try {
            metadata = JSON.parse(Buffer.from(meta.body, 'binary').toString('utf-8') || '{}');
        } catch {
            throw invalid('Invalid JSON metadata in the upload');
        }
        return { raw: message.body, metadata };
    }
    throw invalid('An upload is message/rfc822 or multipart/related');
}

/**
 * The Gmail API handler for one account
 */
class GmailApi {
    server: IMAPServer;
    user: string;
    view: GmailView;

    constructor(server: IMAPServer, user: string) {
        this.server = server;
        this.user = user;
        this.view = new GmailView(server.store);
    }

    /** The current history id: the id of the newest change, one more than in the change log so that it starts at 1 */
    historyId(): number {
        const log = this.server.changeLog;
        return (log ? log.current(this.server.store) : 0) + HISTORY_OFFSET;
    }

    labelName(id: string): string {
        const path = this.view.state.labelPaths.get(id);
        return path || id;
    }

    requireMessage(id: string): GmailMessage {
        const entry = this.view.message(id);
        if (!entry) {
            throw notFound();
        }
        return entry;
    }

    /** The mailbox of a label that is not a flag, or an error */
    requireLabelMailbox(labelId: string) {
        if (!SYSTEM_LABELS.includes(labelId) && !this.view.state.labelPaths.has(labelId)) {
            throw invalid('Invalid label: ' + labelId);
        }
        const mailbox = this.view.mailboxOf(labelId);
        if (!mailbox) {
            throw invalid('Invalid label: ' + labelId + ', the account has no mailbox for it');
        }
        return mailbox;
    }

    // Labels

    labelResource(id: string, counts = false): Record<string, unknown> {
        const system = SYSTEM_LABELS.includes(id);
        const label: Record<string, unknown> = {
            id,
            name: system ? id : this.labelName(id),
            type: system ? 'system' : 'user',
            ...(system && ['UNREAD', 'STARRED', 'IMPORTANT', 'CHAT'].includes(id) ? {} : { messageListVisibility: 'show', labelListVisibility: 'labelShow' })
        };
        if (counts) {
            const messages = [...this.view.messages().values()].filter(entry => this.view.labelIds(entry).includes(id));
            const unread = messages.filter(entry => this.view.labelIds(entry).includes('UNREAD'));
            label.messagesTotal = messages.length;
            label.messagesUnread = unread.length;
            label.threadsTotal = new Set(messages.map(entry => entry.threadId)).size;
            label.threadsUnread = new Set(unread.map(entry => entry.threadId)).size;
        }
        return label;
    }

    labels(): Answer {
        const ids = new Set(SYSTEM_LABELS);
        for (const mailbox of this.view.mailboxes()) {
            const label = this.view.labelOf(mailbox);
            if (label) {
                ids.add(label);
            }
        }
        return { status: 200, body: { labels: [...ids].map(id => this.labelResource(id)) } };
    }

    label(id: string): Answer {
        if (!SYSTEM_LABELS.includes(id) && !this.view.state.labelPaths.has(id)) {
            throw notFound();
        }
        if (!SYSTEM_LABELS.includes(id) && !this.view.mailboxOf(id)) {
            throw notFound();
        }
        return { status: 200, body: this.labelResource(id, true) };
    }

    createLabel(request: Request): Answer {
        const body = readJson(request);
        if (typeof body.name !== 'string' || !body.name.trim()) {
            throw invalid('Invalid label name');
        }
        if (SYSTEM_LABELS.includes(body.name.toUpperCase()) || this.server.store.folderCache[body.name]) {
            throw new GmailError(409, 'Label name exists or conflicts', 'ALREADY_EXISTS', 'duplicate');
        }
        const mailbox = this.server.control.createMailbox(body.name, { subscribed: true });
        const id = this.view.labelOf(this.server.store.folderCache[mailbox.path]) as string;
        return { status: 200, body: this.labelResource(id) };
    }

    updateLabel(id: string, request: Request): Answer {
        if (SYSTEM_LABELS.includes(id)) {
            throw invalid('Invalid update request: system labels can not be changed');
        }
        const mailbox = this.view.mailboxOf(id);
        if (!mailbox) {
            throw notFound();
        }
        const body = readJson(request);
        if (body.name !== undefined && body.name !== mailbox.path) {
            if (typeof body.name !== 'string' || !body.name.trim()) {
                throw invalid('Invalid label name');
            }
            // the label keeps its id: trackMailboxIds() moves it with the mailbox
            this.server.control.renameMailbox(mailbox.path, body.name);
        }
        return { status: 200, body: this.labelResource(id) };
    }

    deleteLabel(id: string): Answer {
        if (SYSTEM_LABELS.includes(id)) {
            throw invalid('Invalid delete request: system labels can not be deleted');
        }
        const mailbox = this.view.mailboxOf(id);
        if (!mailbox) {
            throw notFound();
        }
        // Gmail keeps the messages of a deleted label: each loses the label (one held only by it stays in All Mail),
        // so history reports it, then the mailbox goes
        for (const entry of [...this.view.messages().values()].filter(entry => entry.locations.some(location => location.mailbox === mailbox))) {
            this.applyLabels(entry, [], [id]);
        }
        this.server.control.deleteMailbox(mailbox.path);
        this.view.invalidate();
        return { status: 204 };
    }

    // Messages

    listed(query: URLSearchParams, labelFilter = true): GmailMessage[] {
        const labelIds = labelFilter ? list(query, 'labelIds') : [];
        let match: ReturnType<typeof compileQuery>;
        try {
            match = compileQuery(parseQuery(query.get('q') || ''), id => this.labelName(id));
        } catch (err) {
            throw err instanceof SearchError ? invalid(err.message) : err;
        }
        const includeSpamTrash = query.get('includeSpamTrash') === 'true' || labelIds.some(id => id === 'SPAM' || id === 'TRASH');
        return [...this.view.messages().values()]
            .filter(entry => {
                const labels = this.view.labelIds(entry);
                if (!includeSpamTrash && (labels.includes('SPAM') || labels.includes('TRASH'))) {
                    return false;
                }
                return labelIds.every(id => labels.includes(id)) && match(entry, labels);
            })
            .sort((a, b) => {
                const date = (entry: GmailMessage) => new Date(entry.locations[0].message.internaldate).getTime();
                return date(b) - date(a) || (BigInt('0x' + b.id) > BigInt('0x' + a.id) ? 1 : -1);
            });
    }

    listMessages(query: URLSearchParams): Answer {
        const messages = this.listed(query);
        const { page, nextPageToken } = pageOf(messages, query);
        return {
            status: 200,
            body: {
                ...(page.length ? { messages: page.map(({ id, threadId }) => ({ id, threadId })) } : {}),
                ...(nextPageToken ? { nextPageToken } : {}),
                resultSizeEstimate: messages.length
            }
        };
    }

    format(query: URLSearchParams, fallback: MessageFormat = 'full'): MessageFormat {
        const format = (query.get('format') || fallback).toLowerCase() as MessageFormat;
        if (!MESSAGE_FORMATS.includes(format)) {
            throw invalid('Invalid format: ' + query.get('format'));
        }
        return format;
    }

    getMessage(id: string, query: URLSearchParams): Answer {
        const entry = this.requireMessage(id);
        return { status: 200, body: messageResource(this.view, entry, this.format(query), this.historyId(), list(query, 'metadataHeaders')) };
    }

    getAttachment(id: string, attachment: string): Answer {
        const entry = this.requireMessage(id);
        const ref = parseAttachmentId(attachment);
        const node = ref && ref.messageId === id ? findPart(entry.locations[0].message, ref.partId) : null;
        if (!node) {
            throw invalid('Invalid attachment token');
        }
        return { status: 200, body: attachmentData(node) };
    }

    /** Flags of a new message from its labels: read unless UNREAD, \Flagged for STARRED */
    flagsOf(labelIds: string[]): string[] {
        return [...(labelIds.includes('UNREAD') ? [] : ['\\Seen']), ...(labelIds.includes('STARRED') ? ['\\Flagged'] : [])];
    }

    /** Stores a new message in the mailboxes of its labels (All Mail without one), returns it */
    store(raw: string, labelIds: string[], internaldate: Date): GmailMessage {
        const mailboxes = labelIds.filter(id => !FLAG_LABELS[id]).map(id => this.requireLabelMailbox(id));
        if (!mailboxes.length) {
            const allMail = this.view.allMail();
            if (!allMail) {
                throw invalid('A message without a label is kept in All Mail, and the account has no \\All mailbox');
            }
            mailboxes.push(allMail);
        }
        const flags = this.flagsOf(labelIds);
        const { message } = this.server.appendMessage(mailboxes[0], flags, internaldate, raw);
        for (const mailbox of mailboxes.slice(1)) {
            this.server.copyMessage(mailbox, message);
        }
        this.view.invalidate();
        return this.requireMessage(this.view.messageId(message.EMAILID));
    }

    dateOf(raw: string, source: string | null): Date {
        if (source === 'dateHeader') {
            const header = getMessageData({ raw } as Message).tree.header.find(line => /^date\s*:/i.test(line));
            const date = header ? new Date(header.replace(/^date\s*:/i, '').trim()) : null;
            if (date && !isNaN(date.getTime())) {
                return date;
            }
        } else if (source && source !== 'receivedTime') {
            throw invalid('Invalid internalDateSource');
        }
        return new Date();
    }

    insertMessage(request: Request, importing: boolean): Answer {
        const { raw, metadata } = readMessage(request);
        const labelIds = ([] as string[]).concat(metadata.labelIds || []);
        const source = request.query.get('internalDateSource') || (importing ? 'dateHeader' : 'receivedTime');
        const entry = this.store(raw, labelIds, this.dateOf(raw, source));
        return { status: 200, body: { id: entry.id, threadId: entry.threadId, labelIds: this.view.labelIds(entry) } };
    }

    /** The addresses of the To, Cc and Bcc headers of a message */
    sendMessage(request: Request): Answer {
        const { raw } = readMessage(request);
        return { status: 200, body: this.send(raw) };
    }

    /** Sends a message: SENT in the account (and INBOX when sent to itself), INBOX for every other local recipient */
    send(raw: string): Record<string, unknown> {
        const recipients = recipientsOf(raw);
        if (!recipients.length) {
            throw invalid('Recipient address required');
        }
        const own = recipients.some(address => address.toLowerCase() === this.user.toLowerCase());
        const entry = this.store(raw, own ? ['SENT', 'INBOX'] : ['SENT'], new Date());
        deliverToLocalRecipients(this.server, raw, this.user);
        return { id: entry.id, threadId: entry.threadId, labelIds: this.view.labelIds(entry) };
    }

    /** Adds and removes labels: flags for UNREAD and STARRED, a copy or an expunge for a mailbox label */
    applyLabels(entry: GmailMessage, add: string[], remove: string[]): void {
        // every check before the first change, so a refused request changes nothing
        const adding = add.filter(id => !FLAG_LABELS[id]).map(id => this.requireLabelMailbox(id));
        const removing = remove.filter(id => !FLAG_LABELS[id]).map(id => this.requireLabelMailbox(id));
        const lastRemoved = removing.length > 0 && !adding.length && entry.locations.every(location => removing.includes(location.mailbox));
        const allMail = this.view.allMail();
        if (lastRemoved && !allMail) {
            throw invalid('Removing the last label of a message keeps it in All Mail, and the account has no \\All mailbox');
        }
        const control = this.server.control;
        const setFlag = (flag: string, mode: 'add' | 'remove') => {
            for (const { path, message } of entry.locations) {
                control.setFlags(path, [message.uid], [flag], mode);
            }
        };
        for (const id of add) {
            if (id === 'UNREAD') {
                setFlag('\\Seen', 'remove');
            } else if (id === 'STARRED') {
                setFlag('\\Flagged', 'add');
            }
        }
        for (const id of remove) {
            if (id === 'UNREAD') {
                setFlag('\\Seen', 'add');
            } else if (id === 'STARRED') {
                setFlag('\\Flagged', 'remove');
            }
        }
        const source = entry.locations[0];
        for (const mailbox of adding) {
            if (!entry.locations.some(location => location.mailbox === mailbox)) {
                this.server.copyMessage(mailbox, source.message);
            }
        }
        if (lastRemoved && allMail) {
            this.server.copyMessage(allMail, source.message);
        }
        for (const location of entry.locations.filter(location => removing.includes(location.mailbox))) {
            control.expungeMessages(location.path, [location.message.uid]);
        }
        this.view.invalidate();
    }

    labelChanges(body: Record<string, any>): { add: string[]; remove: string[] } {
        const add = ([] as string[]).concat(body.addLabelIds || []);
        const remove = ([] as string[]).concat(body.removeLabelIds || []);
        if (add.some(id => remove.includes(id))) {
            throw invalid('Label can not be both added and removed');
        }
        return { add, remove };
    }

    modify(id: string, request: Request): Answer {
        const entry = this.requireMessage(id);
        const { add, remove } = this.labelChanges(readJson(request));
        this.applyLabels(entry, add, remove);
        const after = this.requireMessage(id);
        return { status: 200, body: { id, threadId: after.threadId, labelIds: this.view.labelIds(after) } };
    }

    batchModify(request: Request): Answer {
        const body = readJson(request);
        const ids = ([] as string[]).concat(body.ids || []);
        if (!ids.length || ids.length > 1000) {
            throw invalid('ids must name 1 to 1000 messages');
        }
        const { add, remove } = this.labelChanges(body);
        for (const id of ids) {
            const entry = this.view.message(id);
            if (entry) {
                this.applyLabels(entry, add, remove);
            }
        }
        return { status: 204 };
    }

    trash(id: string): Answer {
        const entry = this.requireMessage(id);
        const trash = this.requireLabelMailbox('TRASH');
        if (!entry.locations.some(location => location.mailbox === trash)) {
            this.server.copyMessage(trash, entry.locations[0].message);
        }
        for (const location of entry.locations.filter(location => location.mailbox !== trash)) {
            this.server.control.expungeMessages(location.path, [location.message.uid]);
        }
        this.view.invalidate();
        const after = this.requireMessage(id);
        return { status: 200, body: { id, threadId: after.threadId, labelIds: this.view.labelIds(after) } };
    }

    untrash(id: string): Answer {
        const entry = this.requireMessage(id);
        const trash = this.requireLabelMailbox('TRASH');
        const target = this.view.allMail() || this.requireLabelMailbox('INBOX');
        const inTrash = entry.locations.filter(location => location.mailbox === trash);
        if (inTrash.length) {
            if (!entry.locations.some(location => location.mailbox === target)) {
                this.server.copyMessage(target, inTrash[0].message);
            }
            for (const location of inTrash) {
                this.server.control.expungeMessages(location.path, [location.message.uid]);
            }
            this.view.invalidate();
        }
        const after = this.requireMessage(id);
        return { status: 200, body: { id, threadId: after.threadId, labelIds: this.view.labelIds(after) } };
    }

    deleteMessage(id: string): Answer {
        const entry = this.requireMessage(id);
        for (const location of entry.locations) {
            this.server.control.expungeMessages(location.path, [location.message.uid]);
        }
        this.view.invalidate();
        return { status: 204 };
    }

    batchDelete(request: Request): Answer {
        const body = readJson(request);
        for (const id of ([] as string[]).concat(body.ids || [])) {
            if (this.view.message(id)) {
                this.deleteMessage(id);
            }
        }
        return { status: 204 };
    }

    // Threads

    thread(id: string, query: URLSearchParams): Answer {
        const format = this.format(query);
        const messages = [...this.view.messages().values()]
            .filter(entry => entry.threadId === id)
            .sort((a, b) => new Date(a.locations[0].message.internaldate).getTime() - new Date(b.locations[0].message.internaldate).getTime());
        if (!messages.length) {
            throw notFound();
        }
        const historyId = this.historyId();
        return {
            status: 200,
            body: {
                id,
                historyId: String(historyId),
                messages: messages.map(entry => messageResource(this.view, entry, format, historyId, list(query, 'metadataHeaders')))
            }
        };
    }

    listThreads(query: URLSearchParams): Answer {
        const seen = new Set<string>();
        const threads: { id: string; snippet: string; historyId: string }[] = [];
        for (const entry of this.listed(query)) {
            if (!seen.has(entry.threadId)) {
                seen.add(entry.threadId);
                const resource = messageResource(this.view, entry, 'minimal', this.historyId());
                threads.push({ id: entry.threadId, snippet: resource.snippet as string, historyId: resource.historyId as string });
            }
        }
        const { page, nextPageToken } = pageOf(threads, query);
        return {
            status: 200,
            body: { ...(page.length ? { threads: page } : {}), ...(nextPageToken ? { nextPageToken } : {}), resultSizeEstimate: threads.length }
        };
    }

    // History

    history(query: URLSearchParams): Answer {
        const start = Number(query.get('startHistoryId'));
        if (!query.has('startHistoryId') || !Number.isInteger(start) || start < 0) {
            throw invalid('Invalid startHistoryId');
        }
        const types = list(query, 'historyTypes');
        if (types.some(type => !(HISTORY_TYPES as readonly string[]).includes(type))) {
            throw invalid('Invalid historyTypes');
        }
        const log = this.server.changeLog;
        const entries = log && start >= HISTORY_OFFSET ? log.since(this.server.store, start - HISTORY_OFFSET) : null;
        if (!entries) {
            throw notFound('Requested entity was not found.');
        }
        const records = historyRecords(this.view, entries, { labelId: query.get('labelId') || undefined, historyTypes: types, offset: HISTORY_OFFSET });
        const { page, nextPageToken } = pageOf(records, query, HISTORY_MAX);
        return {
            status: 200,
            body: { ...(page.length ? { history: page } : {}), ...(nextPageToken ? { nextPageToken } : {}), historyId: String(this.historyId()) }
        };
    }

    // Drafts

    /** The draft id of a draft message: `r` + the message id, or the id the draft kept across an update */
    draftIdOf(entry: GmailMessage): string {
        for (const [draftId, messageId] of this.view.state.draftIds || []) {
            if (messageId === entry.id) {
                return draftId;
            }
        }
        return 'r' + entry.id;
    }

    /** The message of a draft id, or a 404 when there is no such draft */
    requireDraft(draftId: string): GmailMessage {
        const messageId = this.view.state.draftIds?.get(draftId) ?? (draftId.startsWith('r') ? draftId.slice(1) : '');
        const entry = messageId ? this.view.message(messageId) : undefined;
        if (!entry || !this.view.labelIds(entry).includes('DRAFT')) {
            throw notFound();
        }
        return entry;
    }

    /** The message of a draft request: `{ message: { raw } }` in JSON, or an upload */
    readDraft(request: Request): string {
        if (request.upload) {
            return readMessage(request).raw;
        }
        const body = readJson(request);
        const raw = body.message && typeof body.message.raw === 'string' ? body.message.raw : '';
        if (!raw) {
            throw invalid("'message.raw' RFC822 payload message string or uploading message via /upload/* URL required");
        }
        return Buffer.from(raw, 'base64url').toString('binary');
    }

    draftResource(draftId: string, entry: GmailMessage): Record<string, unknown> {
        return { id: draftId, message: { id: entry.id, threadId: entry.threadId, labelIds: this.view.labelIds(entry) } };
    }

    createDraft(request: Request): Answer {
        const entry = this.store(this.readDraft(request), ['DRAFT'], new Date());
        return { status: 200, body: this.draftResource('r' + entry.id, entry) };
    }

    getDraft(draftId: string, query: URLSearchParams): Answer {
        const entry = this.requireDraft(draftId);
        return {
            status: 200,
            body: { id: draftId, message: messageResource(this.view, entry, this.format(query), this.historyId(), list(query, 'metadataHeaders')) }
        };
    }

    /** Replaces the message of a draft; the draft keeps its id, the message gets a new one, as on Gmail */
    updateDraft(draftId: string, request: Request): Answer {
        const previous = this.requireDraft(draftId);
        const raw = this.readDraft(request);
        this.deleteMessage(previous.id);
        const entry = this.store(raw, ['DRAFT'], new Date());
        if (!this.view.state.draftIds) {
            this.view.state.draftIds = new Map();
        }
        this.view.state.draftIds.set(draftId, entry.id);
        return { status: 200, body: this.draftResource(draftId, entry) };
    }

    deleteDraft(draftId: string): Answer {
        const entry = this.requireDraft(draftId);
        this.deleteMessage(entry.id);
        this.view.state.draftIds?.delete(draftId);
        return { status: 204 };
    }

    listDrafts(query: URLSearchParams): Answer {
        const drafts = this.listed(query, false).filter(entry => this.view.labelIds(entry).includes('DRAFT'));
        const { page, nextPageToken } = pageOf(drafts, query);
        return {
            status: 200,
            body: {
                ...(page.length ? { drafts: page.map(entry => ({ id: this.draftIdOf(entry), message: { id: entry.id, threadId: entry.threadId } })) } : {}),
                ...(nextPageToken ? { nextPageToken } : {}),
                resultSizeEstimate: drafts.length
            }
        };
    }

    sendDraft(request: Request): Answer {
        const body = readJson(request);
        const draftId = typeof body.id === 'string' ? body.id : '';
        const entry = this.requireDraft(draftId);
        const raw = entry.locations[0].message.raw;
        if (!recipientsOf(raw).length) {
            throw invalid('Recipient address required');
        }
        this.deleteMessage(entry.id);
        this.view.state.draftIds?.delete(draftId);
        return { status: 200, body: this.send(raw) };
    }

    // Account

    profile(): Answer {
        const messages = [...this.view.messages().values()];
        return {
            status: 200,
            body: {
                emailAddress: this.user,
                messagesTotal: messages.length,
                threadsTotal: new Set(messages.map(entry => entry.threadId)).size,
                historyId: String(this.historyId())
            }
        };
    }

    watch(request: Request): Answer {
        const body = readJson(request);
        if (typeof body.topicName !== 'string' || !/^projects\/[^/]+\/topics\/[^/]+$/.test(body.topicName)) {
            throw invalid('Invalid topicName');
        }
        // like Gmail, a watch needs a topic it may publish to
        const pubsub = this.server.pubsub;
        if (!pubsub || !pubsub.topics.has(body.topicName)) {
            throw new GmailError(
                404,
                `Invalid topicName does not match projects/SOME_PROJECT/topics/SOME_TOPIC: Resource not found (resource=${body.topicName}).`
            );
        }
        if (!pubsub.gmailMayPublish(body.topicName)) {
            throw new GmailError(403, `Error sending test message to Cloud PubSub ${body.topicName} : User not authorized to perform this action.`);
        }
        this.view.state.watch = { topicName: body.topicName, labelIds: body.labelIds || [], labelFilterBehavior: body.labelFilterBehavior || 'include' };
        return { status: 200, body: { historyId: String(this.historyId()), expiration: String(Date.now() + 7 * 24 * 3600 * 1000) } };
    }

    stop(): Answer {
        delete this.view.state.watch;
        return { status: 204 };
    }

    sendAs(): Answer {
        return {
            status: 200,
            body: {
                sendAs: [{ sendAsEmail: this.user, displayName: '', replyToAddress: '', signature: '', isPrimary: true, isDefault: true, treatAsAlias: false }]
            }
        };
    }

    route(request: Request): Answer {
        const { method, segments, query } = request;
        const [resource, id, sub, subId] = segments;
        const key =
            method +
            ' ' +
            [resource, id && (['batchModify', 'batchDelete', 'send', 'import'].includes(id) ? id : '*'), sub, subId && '*'].filter(Boolean).join('/');
        switch (key) {
            case 'GET profile':
                return this.profile();
            case 'GET labels':
                return this.labels();
            case 'POST labels':
                return this.createLabel(request);
            case 'GET labels/*':
                return this.label(id);
            case 'PATCH labels/*':
            case 'PUT labels/*':
                return this.updateLabel(id, request);
            case 'DELETE labels/*':
                return this.deleteLabel(id);
            case 'GET messages':
                return this.listMessages(query);
            case 'POST messages':
                return this.insertMessage(request, false);
            case 'POST messages/import':
                return this.insertMessage(request, true);
            case 'POST messages/send':
                return this.sendMessage(request);
            case 'POST messages/batchModify':
                return this.batchModify(request);
            case 'POST messages/batchDelete':
                return this.batchDelete(request);
            case 'GET messages/*':
                return this.getMessage(id, query);
            case 'DELETE messages/*':
                return this.deleteMessage(id);
            case 'POST messages/*/modify':
                return this.modify(id, request);
            case 'POST messages/*/trash':
                return this.trash(id);
            case 'POST messages/*/untrash':
                return this.untrash(id);
            case 'GET messages/*/attachments/*':
                return this.getAttachment(id, subId);
            case 'GET threads':
                return this.listThreads(query);
            case 'GET threads/*':
                return this.thread(id, query);
            case 'GET history':
                return this.history(query);
            case 'GET drafts':
                return this.listDrafts(query);
            case 'POST drafts':
                return this.createDraft(request);
            case 'GET drafts/*':
                return this.getDraft(id, query);
            case 'PUT drafts/*':
                return this.updateDraft(id, request);
            case 'DELETE drafts/*':
                return this.deleteDraft(id);
            case 'POST drafts/send':
                return this.sendDraft(request);
            case 'POST watch':
                return this.watch(request);
            case 'POST stop':
                return this.stop();
            case 'GET settings/*':
                if (id === 'sendAs') {
                    return this.sendAs();
                }
                if (id === 'language') {
                    return { status: 200, body: { displayLanguage: 'en' } };
                }
                break;
        }
        throw notFound('The requested URL ' + request.url + ' was not found on this server.');
    }
}

/**
 * Answers a Gmail API request
 *
 * @param server IMAP server
 * @param provider OAuth provider, its access tokens authorize the requests
 * @param req HTTP request, its path starts with /gmail/v1/ or /upload/gmail/v1/
 * @param url Parsed request URL
 */
export async function handleGmail(server: IMAPServer, provider: OAuthProvider, req: http.IncomingMessage, url: URL): Promise<Answer> {
    try {
        const upload = url.pathname.startsWith('/upload/');
        let segments: string[];
        try {
            segments = url.pathname
                .replace(/^\/(upload\/)?gmail\/v1\//, '')
                .split('/')
                .map(decodeURIComponent);
        } catch {
            throw invalid('Invalid escape in the path');
        }
        if (segments[0] !== 'users' || !segments[1]) {
            throw notFound('The requested URL ' + url.pathname + ' was not found on this server.');
        }

        const token = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '')?.[1];
        const record = token ? provider.tokens.get(token) : undefined;
        const problem = provider.tokenProblem(record);
        // a service account's own token (no `sub`) has no mailbox
        if (!record || problem || record.serviceAccount) {
            throw new GmailError(
                401,
                'Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential.',
                'UNAUTHENTICATED',
                'authError'
            );
        }
        const scopes = record.scope.filter(scope => GMAIL_SCOPES.includes(scope));
        if (!scopes.length) {
            throw new GmailError(403, 'Request had insufficient authentication scopes.', 'PERMISSION_DENIED', 'insufficientPermissions');
        }
        const userId = segments[1];
        if (userId !== 'me' && userId.toLowerCase() !== record.user.toLowerCase()) {
            throw new GmailError(403, 'Delegation denied for ' + record.user, 'PERMISSION_DENIED', 'forbidden');
        }
        provider.emit('access', { via: 'gmail', client: record.clientId, user: record.user, result: 'ok', reason: null });

        const method = (req.method || 'GET').toUpperCase();
        if (!scopeAllows(scopes, routeKey(method, segments.slice(2)), url.searchParams)) {
            throw new GmailError(403, 'Request had insufficient authentication scopes.', 'PERMISSION_DENIED', 'insufficientPermissions');
        }
        const body = await readRaw(req, BODY_LIMIT, () => new GmailError(413, 'Request payload size exceeds the limit', 'INVALID_ARGUMENT', 'uploadTooLarge'));
        const request: Request = {
            method,
            segments: segments.slice(2),
            query: url.searchParams,
            body,
            contentType: req.headers['content-type'] || '',
            url: url.pathname,
            upload
        };
        return server.withStore(server.getStore(record.user), () => {
            return new GmailApi(server, record.user).route(request);
        });
    } catch (err) {
        req.resume();
        if (err instanceof GmailError) {
            return { status: err.code, body: err.body() };
        }
        const status = (err as { status?: number }).status;
        if (status === 413) {
            return { status: 413, body: new GmailError(413, (err as Error).message).body() };
        }
        const code = (err as { code?: string }).code;
        if (code === 'NONEXISTENT' || code === 'INVALID' || code === 'ALREADYEXISTS') {
            return { status: 400, body: invalid((err as Error).message).body() };
        }
        throw err;
    }
}

/**
 * Google's userinfo (GET /oauth2/v2/userinfo): the address of the token's user, for a token with an email, profile
 * or Gmail scope
 */
export function googleUserinfo(provider: OAuthProvider, authorization: string | undefined): Answer {
    const token = /^Bearer\s+(\S+)$/i.exec(authorization || '')?.[1];
    const record = token ? provider.tokens.get(token) : undefined;
    if (!record || provider.tokenProblem(record)) {
        return { status: 401, body: new GmailError(401, 'Request is missing required authentication credential.', 'UNAUTHENTICATED', 'authError').body() };
    }
    const claims = provider.userClaims(record.user, ['openid', 'email', 'profile']) as Record<string, unknown>;
    return {
        status: 200,
        body: {
            id: String(record.user),
            email: record.user,
            verified_email: true,
            ...(claims.name ? { name: claims.name } : {})
        }
    };
}

/**
 * Publishes `{ emailAddress, historyId }` to the topic of an account's watch for every change of the account, as
 * Gmail does, while Gmail may publish to it
 *
 * @param server IMAP server with the Pub/Sub emulator
 */
export function publishGmailChanges(server: IMAPServer): void {
    server.on('change', (store: MailStore, entry: { id: number }) => {
        const watch = store.state.gmail && store.state.gmail.watch;
        const pubsub = server.pubsub;
        if (!watch || !pubsub || !pubsub.gmailMayPublish(watch.topicName)) {
            return;
        }
        const data = JSON.stringify({ emailAddress: store.user, historyId: entry.id + HISTORY_OFFSET });
        pubsub.publish(watch.topicName, Buffer.from(data));
    });
}
