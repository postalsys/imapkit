/**
 * Microsoft Graph mail (https://learn.microsoft.com/graph/api/resources/mail-api-overview) and the Entra ID sign-in
 * paths on the HTTP server of the OAuth provider, with the `oauth.microsoft` option. A request carries an access
 * token of the provider with a Mail scope and acts on the account of the token's user, through the same mailboxes and
 * operations IMAP uses (src/graph/view.ts).
 *
 * Paging links (@odata.nextLink, @odata.deltaLink) name https://graph.microsoft.com, the host a client sends them to
 * (a client following links only on the Graph host moves them to this server the way it moves its other requests).
 * Strict like the IMAP side: an unknown route, property or filter clause is an error.
 */

import type http from 'node:http';
import { getMessageData } from '../mimeparser.js';
import type { IMAPServer } from '../server.js';
import type { OAuthProvider } from '../oauth/provider.js';
import { readRaw } from '../rest.js';
import { GraphView, ROOT_ID } from './view.js';
import { attachmentParts, attachmentResource, graphTime, messageResource, parseAttachmentId, select } from './resource.js';
import { FilterError, matches, parseFilter } from './filter.js';
import { decodedBody } from '../gmail/resource.js';
import { composeMessage } from './compose.js';
import { SubscriptionError, createSubscription, deleteSubscription, getSubscription, listSubscriptions, updateSubscription } from './subscriptions.js';
import type { MailStore } from '../mail-store.js';
import { deliverToLocalRecipients, recipientsOf, withoutBcc } from '../oauth/deliver.js';
import type { Mailbox, Message } from '../types.js';

const GRAPH_ORIGIN = 'https://graph.microsoft.com';
// Graph refuses a request body larger than 4 MB (large uploads go through upload sessions)
const BODY_LIMIT = 4 * 1024 * 1024;
const PAGE_DEFAULT = 10;
const PAGE_MAX = 1000;

const READ_SCOPES = ['Mail.Read', 'Mail.ReadWrite', 'Mail.ReadBasic', '.default'];
const WRITE_SCOPES = ['Mail.ReadWrite', '.default'];
const SEND_SCOPES = ['Mail.Send', '.default'];
// $batch takes at most 20 requests (https://learn.microsoft.com/graph/json-batching)
const BATCH_MAX = 20;

/** What the scopes of a token allow */
interface Permissions {
    read: boolean;
    write: boolean;
    send: boolean;
    /** Mail.ReadBasic only: messages without their body, MIME source or attachments */
    basicOnly: boolean;
}

/** Scope names without the resource prefix: https://graph.microsoft.com/Mail.Read is Mail.Read */
const shortScope = (scope: string) => scope.replace(/^https:\/\/[^/]+\//, '');

/** The text $search looks in: the subject, the body (when the token may see it) and the addresses */
const searchable = (resource: Record<string, unknown>): string =>
    [resource.subject, (resource.body as { content?: string } | undefined)?.content ?? '', JSON.stringify(resource.from), JSON.stringify(resource.toRecipients)]
        .join('\n')
        .toLowerCase();

export class GraphError extends Error {
    status: number;
    code: string;
    constructor(status: number, code: string, message: string) {
        super(message);
        this.status = status;
        this.code = code;
    }
    body(): Record<string, unknown> {
        return { error: { code: this.code, message: this.message, innerError: { date: graphTime(new Date()) } } };
    }
}

const badRequest = (message: string, code = 'BadRequest') => new GraphError(400, code, message);
const accessDenied = () => new GraphError(403, 'ErrorAccessDenied', 'Access is denied. Check credentials and try again.');
const itemNotFound = () => new GraphError(404, 'ErrorItemNotFound', 'The specified object was not found in the store.');

interface Answer {
    status: number;
    body?: unknown;
    raw?: Buffer | undefined;
    contentType?: string | undefined;
}

interface Request {
    method: string;
    segments: string[];
    query: URLSearchParams;
    body: Buffer;
    contentType: string;
    prefer: string;
    path: string;
}

function readJson(request: Request): Record<string, any> {
    if (!request.body.length) {
        return {};
    }
    try {
        const parsed = JSON.parse(request.body.toString('utf-8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('not an object');
        }
        return parsed;
    } catch {
        throw badRequest('Unable to read JSON request payload.', 'BadRequest');
    }
}

class GraphApi {
    server: IMAPServer;
    user: string;
    permissions: Permissions;
    view: GraphView;

    constructor(server: IMAPServer, user: string, permissions: Permissions) {
        this.server = server;
        this.user = user;
        this.permissions = permissions;
        this.view = new GraphView(server.store);
    }

    checkWrite(): void {
        if (!this.permissions.write) {
            throw accessDenied();
        }
    }

    checkSend(): void {
        if (!this.permissions.send) {
            throw accessDenied();
        }
    }

    requireFolder(id: string): Mailbox {
        const folder = this.view.folder(id);
        if (!folder) {
            throw itemNotFound();
        }
        return folder;
    }

    requireMessage(id: string): { mailbox: Mailbox; message: Message } {
        const found = this.view.message(id);
        if (!found) {
            throw itemNotFound();
        }
        return found;
    }

    /** A link to a later page, on the Graph host, with the request's query and the next $skip */
    nextLink(request: Request, skip: number): string {
        const query = new URLSearchParams(request.query);
        query.set('$skip', String(skip));
        query.delete('$skiptoken');
        return `${GRAPH_ORIGIN}${request.path}?${query.toString()}`;
    }

    page<T>(request: Request, items: T[], fallback = PAGE_DEFAULT): { value: T[]; '@odata.nextLink'?: string } {
        const top = request.query.has('$top') ? Number(request.query.get('$top')) : fallback;
        const skip = request.query.has('$skip') ? Number(request.query.get('$skip')) : 0;
        if (!Number.isInteger(top) || top < 1 || !Number.isInteger(skip) || skip < 0) {
            throw badRequest("Invalid value for '$top' or '$skip'.");
        }
        const end = skip + Math.min(top, PAGE_MAX);
        return { value: items.slice(skip, end), ...(end < items.length ? { '@odata.nextLink': this.nextLink(request, end) } : {}) };
    }

    // Folders

    folderResource(mailbox: Mailbox): Record<string, unknown> {
        const parent = this.view.parentOf(mailbox);
        const live = (mailbox.messages || []).filter(message => !message.ghost);
        return {
            id: this.view.folderId(mailbox),
            displayName: this.view.displayName(mailbox),
            parentFolderId: parent ? this.view.folderId(parent) : ROOT_ID,
            childFolderCount: this.view.children(mailbox).length,
            unreadItemCount: live.filter(message => !message.flags.includes('\\Seen')).length,
            totalItemCount: live.length,
            isHidden: false
        };
    }

    listFolders(request: Request, parent: Mailbox | null): Answer {
        return {
            status: 200,
            body: this.page(
                request,
                this.view.children(parent).map(mailbox => this.folderResource(mailbox))
            )
        };
    }

    /**
     * mailFolders/delta: every folder at first, then every folder again whenever a folder or its counts changed (a
     * message added, removed or flagged), nothing otherwise. Without the change log every request is a first one
     */
    folderDelta(request: Request): Answer {
        const log = this.server.changeLog;
        const current = log ? log.current(this.server.store) : 0;
        const token = request.query.get('$deltatoken');
        let changed = true;
        if (token !== null && log) {
            const since = /^\d+$/.test(token) ? Number(token) : NaN;
            const entries = Number.isInteger(since) ? log.since(this.server.store, since) : null;
            if (!entries) {
                throw new GraphError(410, 'SyncStateNotFound', 'The sync state generation is not found.');
            }
            changed = entries.length > 0;
        }
        const folders = changed ? this.view.mailboxes().map(mailbox => this.folderResource(mailbox)) : [];
        return {
            status: 200,
            body: { value: folders, '@odata.deltaLink': `${GRAPH_ORIGIN}${request.path}?$deltatoken=${current}` }
        };
    }

    createFolder(request: Request, parent: Mailbox | null): Answer {
        this.checkWrite();
        const body = readJson(request);
        if (typeof body.displayName !== 'string' || !body.displayName.trim()) {
            throw badRequest('displayName is required.', 'ErrorInvalidRequest');
        }
        const separator = parent ? parent.separator || '/' : '/';
        const path = parent ? parent.path + separator + body.displayName : body.displayName;
        if (this.server.store.folderCache[path]) {
            throw new GraphError(409, 'ErrorFolderExists', 'A folder with the specified name already exists.');
        }
        this.server.control.createMailbox(path, { subscribed: true });
        return { status: 201, body: this.folderResource(this.server.store.folderCache[path]) };
    }

    updateFolder(request: Request, mailbox: Mailbox): Answer {
        this.checkWrite();
        const body = readJson(request);
        if (typeof body.displayName === 'string' && body.displayName !== this.view.displayName(mailbox)) {
            const parent = this.view.parentOf(mailbox);
            const separator = mailbox.separator || '/';
            const target = parent ? parent.path + separator + body.displayName : body.displayName;
            // the folder keeps its id: trackMailboxIds() moves it with the mailbox
            this.server.control.renameMailbox(mailbox.path, target);
            return { status: 200, body: this.folderResource(this.server.store.folderCache[target]) };
        }
        return { status: 200, body: this.folderResource(mailbox) };
    }

    moveFolder(request: Request, mailbox: Mailbox): Answer {
        this.checkWrite();
        const body = readJson(request);
        const destination =
            body.destinationId === 'msgfolderroot' || body.destinationId === ROOT_ID ? null : this.requireFolder(String(body.destinationId || ''));
        const name = this.view.displayName(mailbox);
        const target = destination ? destination.path + (destination.separator || '/') + name : name;
        this.server.control.renameMailbox(mailbox.path, target);
        return { status: 201, body: this.folderResource(this.server.store.folderCache[target]) };
    }

    deleteFolder(mailbox: Mailbox): Answer {
        this.checkWrite();
        if (mailbox.path.toUpperCase() === 'INBOX' || mailbox['special-use']) {
            throw new GraphError(403, 'ErrorDeleteDistinguishedFolder', 'Distinguished folders cannot be deleted.');
        }
        this.server.control.deleteMailbox(mailbox.path);
        return { status: 204 };
    }

    // Messages

    bodyType(request: Request): 'html' | 'text' | undefined {
        const match = /outlook\.body-content-type="?(text|html)"?/i.exec(request.prefer);
        return match ? (match[1].toLowerCase() as 'html' | 'text') : undefined;
    }

    fields(request: Request): string[] | null {
        const value = request.query.get('$select');
        return value
            ? value
                  .split(',')
                  .map(field => field.trim())
                  .filter(Boolean)
            : null;
    }

    wantsAttachments(request: Request): boolean {
        const expand = request.query.get('$expand');
        if (!expand) {
            return false;
        }
        if (this.permissions.basicOnly) {
            throw accessDenied();
        }
        if (!/^attachments(\(.*\))?$/.test(expand.trim())) {
            throw badRequest(`Parsing OData Select and Expand failed: Could not find a property named '${expand}' on type 'microsoft.graph.message'.`);
        }
        return true;
    }

    listMessages(request: Request, folder: Mailbox | null): Answer {
        let filter: ReturnType<typeof parseFilter> | null;
        try {
            filter = request.query.get('$filter') ? parseFilter(request.query.get('$filter') as string) : null;
        } catch (err) {
            throw err instanceof FilterError ? badRequest(err.message, 'BadRequest') : err;
        }
        const search = (request.query.get('$search') || '').replace(/^"|"$/g, '').toLowerCase();
        const orderBy = (request.query.get('$orderby') || request.query.get('$orderBy') || 'receivedDateTime desc').trim();
        const order = /^receivedDateTime( (asc|desc))?$/i.exec(orderBy);
        if (!order) {
            throw badRequest(`The $orderby '${orderBy}' is not supported.`);
        }
        const attachments = this.wantsAttachments(request);
        const bodyType = this.bodyType(request);
        const descending = !order[2] || order[2].toLowerCase() === 'desc';
        const time = (entry: { message: Message }) => new Date(entry.message.internaldate).getTime();
        let entries = this.view
            .messages(folder)
            .map(entry => ({ ...entry, time: time(entry) }))
            .sort((a, b) => (a.time - b.time) * (descending ? -1 : 1));
        const build = (entry: { mailbox: Mailbox; message: Message }) => messageResource(this.view, entry.mailbox, entry.message, { bodyType, attachments });
        // a filter or a search reads every message; a plain listing builds only the page
        if (filter || search) {
            const node = filter;
            entries = entries.filter(entry => {
                // matched against what the token may see, so Mail.ReadBasic can not probe the body
                const resource = this.visible(build(entry));
                return (!node || matches(node, resource)) && (!search || searchable(resource).includes(search));
            });
        }
        const page = this.page(request, entries);
        const fields = this.fields(request);
        return {
            status: 200,
            body: {
                ...(request.query.get('$count') === 'true' ? { '@odata.count': entries.length } : {}),
                value: page.value.map(entry => select(this.visible(build(entry)), fields)),
                ...(page['@odata.nextLink'] ? { '@odata.nextLink': page['@odata.nextLink'] } : {})
            }
        };
    }

    getMessage(request: Request, id: string): Answer {
        const { mailbox, message } = this.requireMessage(id);
        const resource = messageResource(this.view, mailbox, message, { bodyType: this.bodyType(request), attachments: this.wantsAttachments(request) });
        return { status: 200, body: select(this.visible(resource), this.fields(request)) };
    }

    /** What the token may see of a message: Mail.ReadBasic leaves out the body and the preview, as Graph does */
    visible(resource: Record<string, unknown>): Record<string, unknown> {
        if (!this.permissions.basicOnly) {
            return resource;
        }
        const { body, bodyPreview, ...rest } = resource;
        void body;
        void bodyPreview;
        return rest;
    }

    messageValue(id: string): Answer {
        const { message } = this.requireMessage(id);
        return { status: 200, raw: Buffer.from(getMessageData(message).raw, 'binary'), contentType: 'text/plain' };
    }

    updateMessage(request: Request, id: string): Answer {
        this.checkWrite();
        const { mailbox, message } = this.requireMessage(id);
        const body = readJson(request);
        const control = this.server.control;
        const known = ['isRead', 'flag', 'categories'];
        // every check before the first change, so a refused request changes nothing
        for (const key of Object.keys(body)) {
            if (!known.includes(key)) {
                throw badRequest(`The property '${key}' can not be updated by this emulator.`, 'ErrorInvalidProperty');
            }
        }
        if (body.categories !== undefined) {
            if (
                !Array.isArray(body.categories) ||
                body.categories.some((name: unknown) => typeof name !== 'string' || !/^[^\s()\\{%*"\]]+$/.test(name) || name.startsWith('$'))
            ) {
                throw badRequest('A category maps to an IMAP keyword: an atom without spaces, not starting with $.', 'ErrorInvalidProperty');
            }
        }
        if (typeof body.isRead === 'boolean') {
            control.setFlags(mailbox.path, [message.uid], ['\\Seen'], body.isRead ? 'add' : 'remove');
        }
        if (body.flag && typeof body.flag.flagStatus === 'string') {
            control.setFlags(mailbox.path, [message.uid], ['\\Flagged'], body.flag.flagStatus === 'flagged' ? 'add' : 'remove');
        }
        if (Array.isArray(body.categories)) {
            // system flags and $-keywords ($Forwarded, $MDNSent) are not categories and stay
            const kept = message.flags.filter(flag => flag.startsWith('\\') || flag.startsWith('$'));
            control.setFlags(mailbox.path, [message.uid], [...kept, ...body.categories], 'set');
        }
        return { status: 200, body: messageResource(this.view, mailbox, message, {}) };
    }

    transfer(request: Request, id: string, move: boolean): Answer {
        this.checkWrite();
        const { mailbox, message } = this.requireMessage(id);
        const body = readJson(request);
        const target = this.requireFolder(String(body.destinationId || ''));
        const result = move
            ? this.server.control.moveMessages(mailbox.path, [message.uid], target.path)
            : this.server.control.copyMessages(mailbox.path, [message.uid], target.path);
        const copy = target.messages.find(entry => entry.uid === result.uids[0].targetUid) as Message;
        return { status: 201, body: messageResource(this.view, target, copy, {}) };
    }

    /** DELETE: like Outlook, to Deleted Items (a message already there is removed); permanentDelete removes it */
    deleteMessage(id: string, permanent: boolean): Answer {
        this.checkWrite();
        const { mailbox, message } = this.requireMessage(id);
        const trash = this.view.folder('deleteditems');
        if (permanent || !trash || trash === mailbox) {
            this.server.control.expungeMessages(mailbox.path, [message.uid]);
        } else {
            this.server.control.moveMessages(mailbox.path, [message.uid], trash.path);
        }
        return { status: 204 };
    }

    attachment(request: Request, id: string, attachment: string, value: boolean): Answer {
        const { mailbox, message } = this.requireMessage(id);
        const ref = parseAttachmentId(attachment);
        const messageId = this.view.messageId(mailbox, message);
        const part = ref && ref.messageId === messageId ? attachmentParts(getMessageData(message).tree).find(({ path }) => path === ref.path) : null;
        if (!part) {
            throw itemNotFound();
        }
        if (value) {
            return { status: 200, raw: decodedBody(part.node), contentType: 'application/octet-stream' };
        }
        return { status: 200, body: attachmentResource(messageId, part.node, part.path, true) };
    }

    // Sending and composing

    /** A message as the client sent it: raw MIME (base64 in a text/plain body) or a Graph message resource */
    readMessage(request: Request, wrapped: boolean): string {
        if (/^text\/plain\b/i.test(request.contentType)) {
            const raw = Buffer.from(request.body.toString('ascii').replace(/\s+/g, ''), 'base64').toString('binary');
            if (!/\r?\n\r?\n/.test(raw)) {
                throw badRequest('Invalid base64 string for MIME content.', 'ErrorMimeContentInvalidBase64String');
            }
            return raw;
        }
        const body = readJson(request);
        const message = wrapped ? body.message : body;
        if (!message || typeof message !== 'object') {
            throw badRequest('Empty Payload. JSON content expected.', 'ErrorInvalidRequest');
        }
        return composeMessage(message, { from: this.user });
    }

    /** Sends a message: Sent Items in the account, INBOX for every recipient that is a user of the server */
    send(raw: string): void {
        if (!recipientsOf(raw).length) {
            throw badRequest('At least one recipient is not valid., Recipient is missing.', 'ErrorInvalidRecipients');
        }
        const sent = this.view.folder('sentitems');
        if (!sent) {
            throw badRequest('The account has no \\Sent mailbox for Sent Items.', 'ErrorFolderNotFound');
        }
        this.server.appendMessage(sent, ['\\Seen'], new Date(), raw);
        if (recipientsOf(raw).some(address => address.toLowerCase() === this.user.toLowerCase())) {
            this.server.appendMessage('INBOX', [], new Date(), withoutBcc(raw));
        }
        deliverToLocalRecipients(this.server, raw, this.user);
    }

    sendMail(request: Request): Answer {
        this.checkSend();
        const raw = this.readMessage(request, true);
        this.send(raw);
        return { status: 202 };
    }

    sendDraft(id: string): Answer {
        this.checkSend();
        const { mailbox, message } = this.requireMessage(id);
        if (!recipientsOf(message.raw).length) {
            throw badRequest('At least one recipient is not valid., Recipient is missing.', 'ErrorInvalidRecipients');
        }
        const raw = message.raw;
        this.server.control.expungeMessages(mailbox.path, [message.uid]);
        this.send(raw);
        return { status: 202 };
    }

    /**
     * A message posted to a folder (or to messages, a draft in Drafts). The MAPI flags property (0x0E07) a client sets
     * tells read (1) and unsent (8, a draft), the delivery time property (0x0E06) the internal date
     */
    createMessage(request: Request, folder: Mailbox | null): Answer {
        this.checkWrite();
        const target = folder || this.view.folder('drafts');
        if (!target) {
            throw badRequest('The account has no \\Drafts mailbox.', 'ErrorFolderNotFound');
        }
        const body = readJson(request);
        const raw = composeMessage(body, { from: this.user });
        const properties: { id?: string; value?: string }[] = Array.isArray(body.singleValueExtendedProperties) ? body.singleValueExtendedProperties : [];
        const mapiFlags = properties.find(entry => entry && entry.id === 'Integer 0x0E07');
        const deliveryTime = properties.find(entry => entry && entry.id === 'SystemTime 0x0E06');
        const bits = mapiFlags ? Number(mapiFlags.value) || 0 : folder ? 1 : 8;
        const flags = [...(bits & 1 ? ['\\Seen'] : []), ...(bits & 8 ? ['\\Draft'] : [])];
        const date = deliveryTime && !isNaN(Date.parse(String(deliveryTime.value))) ? new Date(String(deliveryTime.value)) : new Date();
        const { message } = this.server.appendMessage(target, flags, date, raw);
        return { status: 201, body: messageResource(this.view, target, message, {}) };
    }

    profile(): Answer {
        return {
            status: 200,
            body: { id: Buffer.from(this.user).toString('hex').slice(0, 32), displayName: this.user, mail: this.user, userPrincipalName: this.user }
        };
    }

    route(request: Request): Answer {
        const { method, segments } = request;
        const [resource, id, sub, subId, rest] = segments;
        const key =
            method +
            ' ' +
            [
                resource,
                id && (['delta'].includes(id) ? id : '*'),
                sub,
                subId && (['$value', 'move', 'copy', 'permanentDelete', 'send'].includes(subId) ? subId : '*'),
                rest
            ]
                .filter(Boolean)
                .join('/');
        switch (key) {
            case 'GET ':
                return this.profile();
            case 'GET mailFolders':
                return this.listFolders(request, null);
            case 'POST mailFolders':
                return this.createFolder(request, null);
            case 'GET mailFolders/delta':
                return this.folderDelta(request);
            case 'GET mailFolders/*':
                return { status: 200, body: this.folderResource(this.requireFolder(id)) };
            case 'PATCH mailFolders/*':
                return this.updateFolder(request, this.requireFolder(id));
            case 'DELETE mailFolders/*':
                return this.deleteFolder(this.requireFolder(id));
            case 'POST mailFolders/*/move':
                return this.moveFolder(request, this.requireFolder(id));
            case 'GET mailFolders/*/childFolders':
                return this.listFolders(request, this.requireFolder(id));
            case 'POST mailFolders/*/childFolders':
                return this.createFolder(request, this.requireFolder(id));
            case 'GET mailFolders/*/messages':
                return this.listMessages(request, this.requireFolder(id));
            case 'GET messages':
                return this.listMessages(request, null);
            case 'POST messages':
                return this.createMessage(request, null);
            case 'POST mailFolders/*/messages':
                return this.createMessage(request, this.requireFolder(id));
            case 'POST sendMail':
                return this.sendMail(request);
            case 'POST messages/*/send':
                return this.sendDraft(id);
            case 'GET messages/*':
                return this.getMessage(request, id);
            case 'GET messages/*/$value':
                return this.messageValue(id);
            case 'PATCH messages/*':
                return this.updateMessage(request, id);
            case 'DELETE messages/*':
                return this.deleteMessage(id, false);
            case 'POST messages/*/permanentDelete':
                return this.deleteMessage(id, true);
            case 'POST messages/*/move':
                return this.transfer(request, id, true);
            case 'POST messages/*/copy':
                return this.transfer(request, id, false);
            case 'GET messages/*/attachments/*':
                return this.attachment(request, id, subId, false);
            case 'GET messages/*/attachments/*/$value':
                return this.attachment(request, id, subId, true);
        }
        throw badRequest(`Resource not found for the segment '${segments.join('/')}'.`, 'BadRequest');
    }
}

/**
 * Runs one request of the signed-in user: `me/...` or `users/{the user}/...`
 */
function dispatch(server: IMAPServer, user: string, permissions: Permissions, request: Omit<Request, 'segments'> & { segments: string[] }): Answer {
    const segments = request.segments;
    // me, or users/{the token's user}: another user's mailbox needs delegation the emulator does not grant
    let rest: string[];
    if (segments[0] === 'me') {
        rest = segments.slice(1);
    } else if (segments[0] === 'users' && segments[1] && segments[1].toLowerCase() === user.toLowerCase()) {
        rest = segments.slice(2);
    } else if (segments[0] === 'users' && segments[1]) {
        throw accessDenied();
    } else {
        throw badRequest(`Resource not found for the segment '${segments[0]}'.`);
    }
    if (!permissions.read && !(request.method === 'POST' && rest.join('/') === 'sendMail')) {
        throw accessDenied();
    }
    // decided on the decoded segments the router uses: on the raw path, %24value would slip past
    if (permissions.basicOnly && rest.some(segment => segment === '$value' || segment === 'attachments')) {
        throw accessDenied();
    }
    return new GraphApi(server, user, permissions).route({ ...request, segments: rest });
}

const answerError = (err: unknown): Answer => {
    if (err instanceof GraphError) {
        return { status: err.status, body: err.body() };
    }
    const code = (err as { code?: string }).code;
    if (code === 'NONEXISTENT' || code === 'INVALID' || code === 'ALREADYEXISTS') {
        return { status: 400, body: badRequest((err as Error).message).body() };
    }
    throw err;
};

const splitPath = (path: string): string[] => {
    try {
        return path
            .replace(/^\/?(v1\.0\/)?/, '')
            .split('/')
            .map(decodeURIComponent);
    } catch {
        throw badRequest('Invalid escape in the path.');
    }
};

/**
 * $batch: up to 20 requests in one, each answered on its own (https://learn.microsoft.com/graph/json-batching).
 * The requests run in order; dependsOn is accepted and holds because of that
 */
function batch(server: IMAPServer, user: string, permissions: Permissions, body: Buffer): Answer {
    let parsed: any;
    try {
        parsed = JSON.parse(body.toString('utf-8'));
    } catch {
        throw badRequest('Unable to read JSON request payload.');
    }
    const requests = parsed && Array.isArray(parsed.requests) ? parsed.requests : null;
    if (!requests || !requests.length || requests.length > BATCH_MAX) {
        throw badRequest(`Number of batch request steps must be between 1 and ${BATCH_MAX}.`, 'BadRequest');
    }
    const responses = requests.map((entry: any) => {
        const id = String(entry && entry.id);
        try {
            if (!entry || typeof entry.url !== 'string' || typeof entry.method !== 'string') {
                throw badRequest('A batch request has an id, a method and a url.');
            }
            const url = new URL(entry.url.replace(/^\/?/, '/'), GRAPH_ORIGIN);
            const headers = Object.fromEntries(Object.entries(entry.headers || {}).map(([name, value]) => [name.toLowerCase(), String(value)]));
            const answer = dispatch(server, user, permissions, {
                method: entry.method.toUpperCase(),
                segments: splitPath(url.pathname),
                query: url.searchParams,
                body: entry.body === undefined ? Buffer.alloc(0) : Buffer.from(typeof entry.body === 'string' ? entry.body : JSON.stringify(entry.body)),
                contentType: headers['content-type'] || 'application/json',
                prefer: headers.prefer || '',
                path: '/v1.0' + url.pathname
            });
            return { id, status: answer.status, headers: { 'Content-Type': 'application/json' }, ...(answer.body !== undefined ? { body: answer.body } : {}) };
        } catch (err) {
            const answer = answerError(err);
            return { id, status: answer.status, body: answer.body };
        }
    });
    return { status: 200, body: { responses } };
}

/** /subscriptions: change notifications of the user's messages (src/graph/subscriptions.ts) */
async function subscriptionRoute(store: MailStore, user: string, method: string, id: string | undefined, body: Buffer): Promise<Answer> {
    const json = (): Record<string, any> => {
        try {
            const parsed = body.length ? JSON.parse(body.toString('utf-8')) : {};
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
        } catch {
            throw badRequest('Unable to read JSON request payload.');
        }
    };
    try {
        switch (method + (id ? ' one' : ' all')) {
            case 'POST all':
                return { status: 201, body: await createSubscription(store, user, json()) };
            case 'GET all':
                return { status: 200, body: listSubscriptions(store) };
            case 'GET one':
                return { status: 200, body: getSubscription(store, id as string) };
            case 'PATCH one':
                return { status: 200, body: updateSubscription(store, id as string, json()) };
            case 'DELETE one':
                deleteSubscription(store, id as string);
                return { status: 204 };
        }
    } catch (err) {
        if (err instanceof SubscriptionError) {
            throw new GraphError(err.status, err.code, err.message);
        }
        throw err;
    }
    throw new GraphError(405, 'MethodNotAllowed', 'The method is not allowed for this resource.');
}

/**
 * Answers a Graph request (its path starts with /v1.0/)
 */
export async function handleGraph(server: IMAPServer, provider: OAuthProvider, req: http.IncomingMessage, url: URL): Promise<Answer> {
    try {
        const segments = splitPath(url.pathname);
        const token = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '')?.[1];
        const record = token ? provider.tokens.get(token) : undefined;
        if (!record || provider.tokenProblem(record) || record.serviceAccount) {
            throw new GraphError(401, 'InvalidAuthenticationToken', 'Access token validation failure. Invalid audience.');
        }
        const scopes = record.scope.map(shortScope);
        const permissions: Permissions = {
            read: scopes.some(scope => READ_SCOPES.includes(scope)),
            write: scopes.some(scope => WRITE_SCOPES.includes(scope)),
            send: scopes.some(scope => SEND_SCOPES.includes(scope)),
            basicOnly: !scopes.some(scope => READ_SCOPES.includes(scope) && scope !== 'Mail.ReadBasic')
        };
        if (!permissions.read && !permissions.send) {
            throw accessDenied();
        }
        provider.emit('access', { via: 'graph', client: record.clientId, user: record.user, result: 'ok', reason: null });

        const body = await readRaw(req, BODY_LIMIT, () => new GraphError(413, 'RequestEntityTooLarge', 'The request is too large.'));
        const method = (req.method || 'GET').toUpperCase();
        if (segments[0] === 'subscriptions') {
            if (!permissions.read) {
                throw accessDenied();
            }
            return await subscriptionRoute(server.getStore(record.user), record.user, method, segments[1], body);
        }
        return server.withStore(server.getStore(record.user), () => {
            if (segments.length === 1 && segments[0] === '$batch' && method === 'POST') {
                return batch(server, record.user, permissions, body);
            }
            return dispatch(server, record.user, permissions, {
                method,
                segments,
                query: url.searchParams,
                body,
                contentType: req.headers['content-type'] || '',
                prefer: String(req.headers.prefer || ''),
                path: url.pathname
            });
        });
    } catch (err) {
        req.resume();
        return answerError(err);
    }
}
