/**
 * The change log of an account (the `changeLog` option): every change to its messages and mailboxes in one ordered
 * sequence, whatever made it (IMAP, SMTP, the control API). It is the protocol-neutral layer the IMAP mailboxes are one
 * view of: a message is known by its EMAILID (the OBJECTID plugin, RFC 8474), which stays the same when the message
 * is copied or moved, and the mailboxes that hold an EMAILID are its labels. An API that reports changes since a
 * point (a Gmail history id, a Graph delta token) reads them from here, so it cannot drift from what IMAP shows.
 *
 * Each account keeps the newest `max` entries (10,000 by default). Asking for the changes after an entry that was
 * dropped answers null, the way Gmail answers 404 for a history id that is too old: the client has to sync in full.
 */

import type { IMAPServer, Mailbox, Message, MailboxChangeEvent, NotifyEvent } from './types.js';
import type { MailStore } from './mail-store.js';

/** How many entries an account keeps, by default */
const MAX_ENTRIES = 10000;

export interface ChangeLogOptions {
    /** how many entries an account keeps, the oldest go first */
    max?: number | undefined;
}

export type ChangeType = 'added' | 'removed' | 'flags' | 'mailboxCreated' | 'mailboxDeleted' | 'mailboxRenamed';

export interface ChangeEntry {
    /** position in the account's sequence, from 1 */
    id: number;
    type: ChangeType;
    /** ISO time of the change */
    at: string;
    /** the mailbox the change is about, its new name for a rename */
    path: string;
    /** the earlier name of a renamed mailbox */
    oldPath?: string | undefined;
    /** the message, for message changes */
    uid?: number | undefined;
    /** the EMAILID and THREADID of the message, null without the OBJECTID plugin */
    emailId?: string | null | undefined;
    threadId?: string | null | undefined;
    /** the flags of the message after the change, for added and flags */
    flags?: string[] | undefined;
}

/** Where a message is: one mailbox and the message in it */
export interface MessageLocation {
    path: string;
    mailbox: Mailbox;
    message: Message;
}

export interface ChangeLog {
    /** the id of the newest entry of the account, 0 before the first change */
    current(store: MailStore): number;
    /** the entries after `since`, oldest first; null when entries after it were dropped (the client has to resync) */
    since(store: MailStore, since: number): ChangeEntry[] | null;
    /** every mailbox that holds the message with this EMAILID, the labels of the message */
    locate(store: MailStore, emailId: string): MessageLocation[];
}

interface AccountLog {
    entries: ChangeEntry[];
    last: number;
}

const STATE_KEY = 'change-log';

/**
 * Starts recording the changes of every account of the server
 *
 * @param server IMAP server
 * @param options `changeLog` option, true for the defaults
 * @return the change log
 */
export function attachChangeLog(server: IMAPServer, options: boolean | ChangeLogOptions): ChangeLog {
    const max = (typeof options === 'object' && options.max && options.max > 0 && Math.floor(options.max)) || MAX_ENTRIES;

    const accountLog = (store: MailStore): AccountLog => {
        if (!(STATE_KEY in store.state)) {
            store.state[STATE_KEY] = { entries: [], last: 0 };
        }
        return store.state[STATE_KEY];
    };

    const record = (store: MailStore, entry: Omit<ChangeEntry, 'id' | 'at'>): void => {
        const log = accountLog(store);
        log.last += 1;
        log.entries.push(Object.assign({ id: log.last, at: new Date().toISOString() }, entry));
        if (log.entries.length > max) {
            log.entries.splice(0, log.entries.length - max);
        }
    };

    const messageEntry = (type: ChangeType, mailbox: Mailbox, message: Message, withFlags: boolean) => ({
        type,
        path: mailbox.path,
        uid: message.uid,
        emailId: message.EMAILID || null,
        threadId: message.THREADID || null,
        ...(withFlags ? { flags: message.flags.slice() } : {})
    });

    server.on('append', (mailbox: Mailbox, messages: Message[]) => {
        for (const message of messages) {
            record(mailbox.store, messageEntry('added', mailbox, message, true));
        }
    });

    server.on('expunge', (mailbox: Mailbox, messages: Message[]) => {
        for (const message of messages) {
            record(mailbox.store, messageEntry('removed', mailbox, message, false));
        }
    });

    server.on('notify', (event: NotifyEvent) => {
        const mailbox = event.mailbox;
        if (event.command.flagUpdate && mailbox && typeof mailbox === 'object') {
            for (const message of event.command.flagUpdate) {
                record(mailbox.store, messageEntry('flags', mailbox, message, true));
            }
        }
    });

    const MAILBOX_TYPES: Record<string, ChangeType> = { create: 'mailboxCreated', delete: 'mailboxDeleted', rename: 'mailboxRenamed' };
    server.on('mailbox', (event: MailboxChangeEvent) => {
        const type = MAILBOX_TYPES[event.type];
        if (type) {
            // the event is raised inside the change, while the account's store is the server's
            record(server.store, { type, path: event.path, ...(event.oldPath ? { oldPath: event.oldPath } : {}) });
        }
    });

    return {
        current: store => accountLog(store).last,

        since(store, since) {
            const log = accountLog(store);
            const first = log.entries.length ? log.entries[0].id : log.last + 1;
            // the entry right after `since` has to be kept, or changes in between are unknown
            if (since < first - 1 || since > log.last) {
                return null;
            }
            return log.entries.filter(entry => entry.id > since);
        },

        locate(store, emailId) {
            const found: MessageLocation[] = [];
            for (const path of Object.keys(store.folderCache).sort()) {
                const mailbox = store.folderCache[path];
                for (const message of mailbox.messages || []) {
                    if (message.EMAILID === emailId && !message.ghost) {
                        found.push({ path, mailbox, message });
                    }
                }
            }
            return found;
        }
    };
}
