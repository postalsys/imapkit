/**
 * The Gmail view of an account: the same messages IMAP shows, seen the way the Gmail API describes them. A Gmail
 * message is one EMAILID (the OBJECTID plugin), whatever mailboxes hold it; its labels are those mailboxes and two
 * flags. INBOX is the INBOX label, a special-use mailbox is the system label of its use (\Sent SENT, \Drafts DRAFT,
 * \Trash TRASH, \Junk SPAM, \Important IMPORTANT), \All (All Mail) is no label at all, and any other mailbox is a user
 * label (Label_1, Label_2 ...). UNREAD is a message without \Seen, STARRED one with \Flagged.
 *
 * Gmail ids are hex strings: each EMAILID, THREADID and user label gets one the first time the view meets it, kept
 * for the account, so an id never changes or names something else.
 */

import type { Mailbox, Message } from '../types.js';
import type { MailStore } from '../mail-store.js';

/** The system label of a special-use attribute */
const SPECIAL_USE_LABELS: Record<string, string> = {
    '\\Sent': 'SENT',
    '\\Drafts': 'DRAFT',
    '\\Trash': 'TRASH',
    '\\Junk': 'SPAM',
    '\\Important': 'IMPORTANT'
};

/** System labels Gmail always lists; those without a mailbox hold no messages */
export const SYSTEM_LABELS = [
    'INBOX',
    'SENT',
    'DRAFT',
    'TRASH',
    'SPAM',
    'STARRED',
    'UNREAD',
    'IMPORTANT',
    'CHAT',
    'CATEGORY_PERSONAL',
    'CATEGORY_SOCIAL',
    'CATEGORY_PROMOTIONS',
    'CATEGORY_UPDATES',
    'CATEGORY_FORUMS'
];

/** Labels that are flags, not mailboxes */
export const FLAG_LABELS: Record<string, string> = { UNREAD: '\\Seen', STARRED: '\\Flagged' };

// ids start high, so they look like Gmail's and never collide with a small number a client might guess
const ID_BASE = 0x18c0000000000000n;

interface GmailState {
    messageIds: Map<string, string>;
    emailIds: Map<string, string>;
    threadIds: Map<string, string>;
    labelIds: Map<string, string>;
    labelPaths: Map<string, string>;
    counter: bigint;
    labelCounter: number;
    /**
     * draft ids whose message an update replaced, to the message holding the draft now: a draft keeps its id across
     * drafts.update, as on Gmail, while the message gets a new one; a draft never updated is `r` + its message id
     */
    draftIds?: Map<string, string>;
    /** the users.watch request in force, for the Pub/Sub notifications */
    watch?: { topicName: string; labelIds: string[]; labelFilterBehavior: string } | undefined;
}

/** One Gmail message: an EMAILID and every mailbox that holds it */
export interface GmailMessage {
    id: string;
    threadId: string;
    emailId: string;
    /** the copies, ordered by mailbox; the first one is read for content and dates */
    locations: { path: string; mailbox: Mailbox; message: Message }[];
}

const specialUses = (mailbox: Mailbox): string[] => ([] as string[]).concat(mailbox['special-use'] || []);

export class GmailView {
    store: MailStore;
    state: GmailState;
    /** the messages and mailboxes of the account, read once per request until a change: see invalidate() */
    cache: { messages?: Map<string, GmailMessage>; mailboxes?: Mailbox[] } = {};

    constructor(store: MailStore) {
        this.store = store;
        if (!('gmail' in store.state)) {
            store.state.gmail = {
                messageIds: new Map(),
                emailIds: new Map(),
                threadIds: new Map(),
                labelIds: new Map(),
                labelPaths: new Map(),
                counter: 0n,
                labelCounter: 0
            } satisfies GmailState;
        }
        this.state = store.state.gmail;
    }

    nextId(): string {
        this.state.counter += 1n;
        return (ID_BASE + this.state.counter).toString(16);
    }

    messageId(emailId: string): string {
        let id = this.state.messageIds.get(emailId);
        if (!id) {
            id = this.nextId();
            this.state.messageIds.set(emailId, id);
            this.state.emailIds.set(id, emailId);
        }
        return id;
    }

    threadId(threadId: string | undefined, messageId: string): string {
        if (!threadId) {
            return messageId;
        }
        let id = this.state.threadIds.get(threadId);
        if (!id) {
            // like Gmail, a thread is known by the id of its first message
            id = messageId;
            this.state.threadIds.set(threadId, id);
        }
        return id;
    }

    /** The label of a mailbox, null for one that is no label (All Mail, a \Noselect level) */
    labelOf(mailbox: Mailbox): string | null {
        if (mailbox.path.toUpperCase() === 'INBOX') {
            return 'INBOX';
        }
        const uses = specialUses(mailbox);
        if (uses.includes('\\All') || (mailbox.flags || []).includes('\\Noselect')) {
            return null;
        }
        for (const use of uses) {
            if (SPECIAL_USE_LABELS[use]) {
                return SPECIAL_USE_LABELS[use];
            }
        }
        let id = this.state.labelIds.get(mailbox.path);
        if (!id) {
            this.state.labelCounter += 1;
            id = 'Label_' + this.state.labelCounter;
            this.state.labelIds.set(mailbox.path, id);
            this.state.labelPaths.set(id, mailbox.path);
        }
        return id;
    }

    /** The mailbox of a label, null for a flag label or a label without one */
    mailboxOf(labelId: string): Mailbox | null {
        for (const mailbox of this.mailboxes()) {
            if (this.labelOf(mailbox) === labelId) {
                return mailbox;
            }
        }
        return null;
    }

    /** The All Mail mailbox, where a message stays when its last label is removed, null when the account has none */
    allMail(): Mailbox | null {
        return this.mailboxes().find(mailbox => specialUses(mailbox).includes('\\All')) || null;
    }

    /** Forgets what was read, after a change to the mailboxes or messages */
    invalidate(): void {
        this.cache = {};
    }

    mailboxes(): Mailbox[] {
        if (!this.cache.mailboxes) {
            this.cache.mailboxes = Object.keys(this.store.folderCache)
                .sort()
                .map(path => this.store.folderCache[path]);
        }
        return this.cache.mailboxes;
    }

    /** Every message of the account, by Gmail id */
    messages(): Map<string, GmailMessage> {
        if (this.cache.messages) {
            return this.cache.messages;
        }
        const found = new Map<string, GmailMessage>();
        for (const mailbox of this.mailboxes()) {
            for (const message of mailbox.messages || []) {
                if (!message.EMAILID || message.ghost) {
                    continue;
                }
                const id = this.messageId(message.EMAILID);
                let entry = found.get(id);
                if (!entry) {
                    entry = { id, threadId: this.threadId(message.THREADID, id), emailId: message.EMAILID, locations: [] };
                    found.set(id, entry);
                }
                entry.locations.push({ path: mailbox.path, mailbox, message });
            }
        }
        this.cache.messages = found;
        return found;
    }

    message(id: string): GmailMessage | null {
        const emailId = this.state.emailIds.get(id);
        if (!emailId) {
            return null;
        }
        return this.messages().get(id) || null;
    }

    /** The labels of a message: its mailboxes, then UNREAD and STARRED from the flags of its first copy */
    labelIds(entry: GmailMessage): string[] {
        const labels = new Set<string>();
        for (const { mailbox } of entry.locations) {
            const label = this.labelOf(mailbox);
            if (label) {
                labels.add(label);
            }
        }
        const flags = entry.locations[0].message.flags;
        if (!flags.includes('\\Seen')) {
            labels.add('UNREAD');
        }
        if (flags.includes('\\Flagged')) {
            labels.add('STARRED');
        }
        return [...labels];
    }
}
