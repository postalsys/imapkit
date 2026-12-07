/**
 * The request journal (README "Request journal", the `journal` option): what clients asked of the server, in order.
 * Every IMAP command the parser accepted, with its parsed arguments and the status of its tagged response, and every
 * SMTP transaction that reached DATA, with its envelope, the recipients a scripted reply refused and the message. A test reads it to check what a client sent (how a search became SEARCH keys,
 * which flags a STORE set, what a client composed and submitted), which the mailboxes alone do not tell.
 *
 * The journal keeps the newest `max` entries (10,000 by default). Credentials are left out: the password of LOGIN
 * and the responses of AUTHENTICATE are replaced with "[redacted]", the user of the session is in `user`. Long
 * strings and literals (an APPEND message, a long search term) are kept up to `maxString` characters and an SMTP
 * message up to `maxMessage` octets (1 MiB), the rest replaced with a note of the length.
 */

/** A string longer than this is cut, by default */
const MAX_STRING = 4096;

/** A message received over SMTP longer than this is cut, by default (1 MiB) */
const MAX_MESSAGE = 1024 * 1024;

export interface JournalOptions {
    /** how many entries to keep, the oldest go first */
    max?: number | undefined;
    /** the longest string kept as it is in the arguments of a command */
    maxString?: number | undefined;
    /** the most octets of a message received over SMTP that are kept */
    maxMessage?: number | undefined;
}

export interface ImapJournalEntry {
    seq: number;
    type: 'imap';
    /** ISO time the command started */
    at: string;
    session: number;
    /** the user the session was logged in as when the command started, null before login */
    user: string | null;
    tag: string;
    command: string;
    /** the parsed arguments, as imap-handler gives them, with credentials and long strings replaced */
    args: unknown[];
    /** the status of the tagged response, null while the command runs */
    status: string | null;
}

export interface SmtpJournalEntry {
    seq: number;
    type: 'smtp';
    at: string;
    /** the user the SMTP client logged in as, null without AUTH */
    user: string | null;
    mailFrom: string | null;
    rcptTo: string[];
    /** size of the message in octets */
    size: number;
    /** the message as received, base64, its first `maxMessage` octets when `truncated` */
    message: string;
    truncated: boolean;
    /** the reply to the message: 250, or the code of a scripted reply that refused it */
    reply: number;
    /** recipients a scripted reply refused at RCPT TO, with its code */
    rejected: { address: string; code: number }[];
}

export type JournalEntry = ImapJournalEntry | SmtpJournalEntry;

export interface JournalQuery {
    type?: string | undefined;
    user?: string | undefined;
    /** only entries after this sequence number */
    since?: number | undefined;
}

// Commands whose arguments carry credentials, and which of them to keep (the user name of LOGIN)
const REDACT: Record<string, (args: unknown[]) => unknown[]> = {
    LOGIN: args => args.map((arg, i) => (i === 0 ? arg : '[redacted]')),
    AUTHENTICATE: args => args.map((arg, i) => (i === 0 ? arg : '[redacted]'))
};

export class Journal {
    entries: JournalEntry[];
    max: number;
    maxString: number;
    maxMessage: number;
    private nextSeq: number;

    constructor(options: JournalOptions = {}) {
        this.max = positive(options.max, 10000, 'journal.max');
        this.maxString = positive(options.maxString, MAX_STRING, 'journal.maxString');
        this.maxMessage = positive(options.maxMessage, MAX_MESSAGE, 'journal.maxMessage');
        this.entries = [];
        this.nextSeq = 1;
    }

    private push<T extends JournalEntry>(entry: Omit<T, 'seq'>): T {
        const full = { seq: this.nextSeq++, ...entry } as T;
        this.entries.push(full);
        if (this.entries.length > this.max) {
            this.entries.splice(0, this.entries.length - this.max);
        }
        return full;
    }

    /**
     * Records a command as it starts; the returned entry gets its status when the tagged response goes out
     *
     * @param {Object} start `{ session, user, tag, command, attributes }`
     */
    recordCommand(start: { session: number; user: string | null; tag: string; command: string; attributes: unknown }): ImapJournalEntry {
        const args = ([] as unknown[]).concat(start.attributes ?? []).map(value => this.compact(value));
        const redact = REDACT[start.command];
        return this.push<ImapJournalEntry>({
            type: 'imap',
            at: new Date().toISOString(),
            session: start.session,
            user: start.user,
            tag: start.tag,
            command: start.command,
            args: redact ? redact(args) : args,
            status: null
        });
    }

    /**
     * Records a message the SMTP listener received, with the reply it got
     *
     * @param {Object} transaction `{ user, mailFrom, rcptTo, message, reply, rejected }`
     */
    recordSmtp(transaction: {
        user: string | null;
        mailFrom: string | null;
        rcptTo: string[];
        message: Buffer;
        reply: number;
        rejected?: { address: string; code: number }[] | undefined;
    }): SmtpJournalEntry {
        return this.push<SmtpJournalEntry>({
            type: 'smtp',
            at: new Date().toISOString(),
            user: transaction.user,
            mailFrom: transaction.mailFrom,
            rcptTo: transaction.rcptTo,
            size: transaction.message.length,
            message: transaction.message.subarray(0, this.maxMessage).toString('base64'),
            truncated: transaction.message.length > this.maxMessage,
            reply: transaction.reply,
            rejected: transaction.rejected || []
        });
    }

    /**
     * The entries that match a query, oldest first
     *
     * @param {Object} [query] `{ type, user, since }`
     */
    list(query: JournalQuery = {}): JournalEntry[] {
        return this.entries.filter(
            entry =>
                (!query.type || entry.type === query.type) &&
                (query.user === undefined || entry.user === query.user) &&
                (query.since === undefined || entry.seq > query.since)
        );
    }

    /** Forgets every entry; sequence numbers go on, so `since` of an earlier read stays meaningful */
    clear(): void {
        this.entries = [];
    }

    // An argument tree with long strings and buffers cut to maxString, so the journal holds what was asked, not
    // every message body a client appended
    private compact(value: unknown): unknown {
        if (typeof value === 'string') {
            return value.length > this.maxString ? `${value.slice(0, this.maxString)}[... ${value.length} characters]` : value;
        }
        if (Buffer.isBuffer(value)) {
            // sliced before it is decoded, so a large literal is not copied whole first
            const text = value.subarray(0, this.maxString).toString('binary');
            return value.length > this.maxString ? `${text}[... ${value.length} characters]` : text;
        }
        if (Array.isArray(value)) {
            return value.map(item => this.compact(item));
        }
        if (value && typeof value === 'object') {
            const result: Record<string, unknown> = {};
            for (const [key, item] of Object.entries(value)) {
                // the type of an argument (ATOM, LITERAL ...) is never cut
                result[key] = key === 'type' ? item : this.compact(item);
            }
            return result;
        }
        return value;
    }
}

function positive(value: number | undefined, fallback: number, name: string): number {
    if (value === undefined) {
        return fallback;
    }
    if (!Number.isInteger(value) || value < 1) {
        throw new Error(name + ' must be a positive integer, got ' + JSON.stringify(value));
    }
    return value;
}

/**
 * The journal of the `journal` option: true or an options object turns it on
 *
 * @param {*} option the `journal` option
 * @return {Journal|null}
 */
export function createJournal(option: boolean | JournalOptions | undefined): Journal | null {
    if (!option) {
        return null;
    }
    return new Journal(option === true ? {} : option);
}
