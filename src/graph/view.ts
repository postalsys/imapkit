/**
 * The Microsoft Graph view of an account: the mailboxes IMAP shows as mail folders, and every message in them as a
 * Graph message. Graph is folder-based like IMAP: a message is one copy in one folder, and moving it gives it a new
 * id (Graph without immutable ids does the same).
 *
 * Ids are opaque: a folder id stands for its mailbox and stays the same through a rename, a message id for the
 * mailbox and the UID. Well-known folder names (inbox, sentitems, deleteditems, drafts, junkemail, archive) resolve
 * to INBOX and the special-use mailboxes; msgfolderroot is the root above the top level.
 */

import type { Mailbox, Message } from '../types.js';
import type { MailStore } from '../mail-store.js';

/** Well-known folder names and the special-use attribute of their mailbox (INBOX for inbox) */
export const WELL_KNOWN: Record<string, string> = {
    inbox: 'INBOX',
    sentitems: '\\Sent',
    deleteditems: '\\Trash',
    drafts: '\\Drafts',
    junkemail: '\\Junk',
    archive: '\\Archive'
};

export const ROOT_ID = 'AAMkAGRvb3Q-msgfolderroot';

const prefix = 'AAMk';
const encode = (value: string) => prefix + Buffer.from(value, 'utf-8').toString('base64url');
const decode = (id: string): string | null => (id.startsWith(prefix) ? Buffer.from(id.slice(prefix.length), 'base64url').toString('utf-8') : null);

interface GraphState {
    folderIds: Map<string, string>;
    folderPaths: Map<string, string>;
    counter: number;
}

const specialUses = (mailbox: Mailbox): string[] => ([] as string[]).concat(mailbox['special-use'] || []);
const selectable = (mailbox: Mailbox) => !(mailbox.flags || []).includes('\\Noselect');

export class GraphView {
    store: MailStore;
    state: GraphState;

    constructor(store: MailStore) {
        this.store = store;
        if (!('graph' in store.state)) {
            store.state.graph = { folderIds: new Map(), folderPaths: new Map(), counter: 0 } satisfies GraphState;
        }
        this.state = store.state.graph;
    }

    folderId(mailbox: Mailbox): string {
        let id = this.state.folderIds.get(mailbox.path);
        if (!id) {
            this.state.counter += 1;
            id = encode('F' + this.state.counter);
            this.state.folderIds.set(mailbox.path, id);
            this.state.folderPaths.set(id, mailbox.path);
        }
        return id;
    }

    /** A folder by id or well-known name, null when there is none */
    folder(idOrName: string): Mailbox | null {
        const wellKnown = WELL_KNOWN[idOrName.toLowerCase()];
        if (wellKnown) {
            if (wellKnown === 'INBOX') {
                return this.store.folderCache.INBOX || null;
            }
            return this.mailboxes().find(mailbox => specialUses(mailbox).includes(wellKnown)) || null;
        }
        const path = this.state.folderPaths.get(idOrName);
        return (path && this.store.folderCache[path]) || null;
    }

    mailboxes(): Mailbox[] {
        return Object.keys(this.store.folderCache)
            .sort()
            .map(path => this.store.folderCache[path])
            .filter(selectable);
    }

    /** The folders directly below a folder, or the top level for the root */
    children(parent: Mailbox | null): Mailbox[] {
        return this.mailboxes().filter(mailbox => {
            if (!parent) {
                // top level: no selectable mailbox above it
                return !this.parentOf(mailbox);
            }
            return this.parentOf(mailbox) === parent;
        });
    }

    /** The nearest selectable mailbox above a mailbox, null at the top level */
    parentOf(mailbox: Mailbox): Mailbox | null {
        const separator = mailbox.separator || '/';
        const parts = mailbox.path.split(separator);
        for (let length = parts.length - 1; length > 0; length--) {
            const parent = this.store.folderCache[parts.slice(0, length).join(separator)];
            if (parent && selectable(parent)) {
                return parent;
            }
        }
        return null;
    }

    displayName(mailbox: Mailbox): string {
        if (mailbox.path.toUpperCase() === 'INBOX') {
            return 'Inbox';
        }
        const separator = mailbox.separator || '/';
        const parent = this.parentOf(mailbox);
        return parent ? mailbox.path.slice(parent.path.length + separator.length) : mailbox.path.split(separator).pop() || mailbox.path;
    }

    /** The folder, the UIDVALIDITY and the UID: a message of an earlier mailbox of the same name is never found */
    messageId(mailbox: Mailbox, message: Message): string {
        return encode(`M${this.folderId(mailbox)}:${mailbox.uidvalidity}:${message.uid}`);
    }

    /** A message by id, null when it is gone (moved, deleted) */
    message(id: string): { mailbox: Mailbox; message: Message } | null {
        const value = decode(id);
        const match = value && /^M(.+):(\d+):(\d+)$/.exec(value);
        if (!match) {
            return null;
        }
        const mailbox = this.folder(match[1]);
        if (mailbox && mailbox.uidvalidity !== Number(match[2])) {
            return null;
        }
        const uid = Number(match[3]);
        const message = mailbox && mailbox.messages.find(entry => entry.uid === uid && !entry.ghost);
        return mailbox && message ? { mailbox, message } : null;
    }

    /** Every message of a folder, or of every folder */
    messages(folder: Mailbox | null): { mailbox: Mailbox; message: Message }[] {
        const out: { mailbox: Mailbox; message: Message }[] = [];
        for (const mailbox of folder ? [folder] : this.mailboxes()) {
            for (const message of mailbox.messages || []) {
                if (!message.ghost) {
                    out.push({ mailbox, message });
                }
            }
        }
        return out;
    }
}
