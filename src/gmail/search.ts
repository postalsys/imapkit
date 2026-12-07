/**
 * The `q` parameter of users.messages.list and users.drafts.list: the Gmail search operators a mail client sends to
 * narrow a listing (https://support.google.com/mail/answer/7190). Terms are separated by white space, a term can be
 * negated with a leading `-`, and a value with spaces is quoted. Supported:
 *
 * - `from:`, `to:`, `cc:`, `bcc:`, `subject:`: the decoded header contains the value, case ignored
 * - `rfc822msgid:`: the Message-ID, with or without angle brackets
 * - `after:`, `before:`: the internal date, a date (2024/01/31, 2024-01-31) or seconds since the epoch
 * - `larger:`, `smaller:`: the size in octets (a K or M suffix multiplies)
 * - `is:read`, `is:unread`, `is:starred`, `label:`, `in:`: the labels of the message (a label id or name)
 * - a bare word or a quoted phrase: the headers or the text of the message contain it
 *
 * Any other operator is an error, so a client cannot believe a search narrowed the listing when it did not.
 */

import { getMessageData, partsOf } from '../mimeparser.js';
import type { MimeNode } from '../mimeparser.js';
import { decodeHeader } from '../encoded-words.js';
import { decodeBase64, decodeQuotedPrintable } from '../plugins/binary.js';
import type { GmailMessage } from './view.js';

export class SearchError extends Error {}

interface Term {
    negate: boolean;
    key: string | null;
    value: string;
}

const KEYS = new Set(['from', 'to', 'cc', 'bcc', 'subject', 'rfc822msgid', 'after', 'before', 'larger', 'smaller', 'is', 'label', 'in']);

/** Splits a query into terms */
export function parseQuery(q: string): Term[] {
    const terms: Term[] = [];
    const pattern = /(-?)(?:([a-z][a-z0-9_]*):)?(?:"([^"]*)"|(\S+))/gi;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(q))) {
        const key = match[2] ? match[2].toLowerCase() : null;
        if (key && !KEYS.has(key)) {
            throw new SearchError(`Unsupported search operator "${key}:"`);
        }
        const value = match[3] !== undefined ? match[3] : match[4];
        terms.push({ negate: match[1] === '-', key, value });
    }
    return terms;
}

function parseDate(value: string): number {
    if (/^\d+$/.test(value)) {
        return Number(value) * 1000;
    }
    const parts = value.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/);
    if (!parts) {
        throw new SearchError(`Invalid date "${value}"`);
    }
    return Date.UTC(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3]));
}

function parseSize(value: string): number {
    const parts = value.match(/^(\d+)([km]?)$/i);
    if (!parts) {
        throw new SearchError(`Invalid size "${value}"`);
    }
    return Number(parts[1]) * ({ k: 1024, m: 1024 * 1024 }[parts[2].toLowerCase()] || 1);
}

/** What a message offers the matcher, computed once per message */
interface Subject {
    headers: Map<string, string[]>;
    text: string;
    internalDate: number;
    size: number;
    labels: { ids: string[]; names: string[] };
}

function headerMap(root: MimeNode): Map<string, string[]> {
    const map = new Map<string, string[]>();
    for (const line of root.header) {
        const unfolded = line.replace(/\r?\n(?=[ \t])/g, '');
        const colon = unfolded.indexOf(':');
        if (colon > 0) {
            const name = unfolded.slice(0, colon).trim().toLowerCase();
            const value = decodeHeader(unfolded.slice(colon + 1).trim());
            map.set(name, (map.get(name) || []).concat(value.toLowerCase()));
        }
    }
    return map;
}

function textOf(root: MimeNode): string {
    const out: string[] = [];
    const walk = (node: MimeNode) => {
        if (node.multipart) {
            (partsOf(node) || []).forEach(walk);
            return;
        }
        const type = (node.parsedHeader['content-type'].value || '').toLowerCase();
        if (!type.startsWith('text/')) {
            return;
        }
        const encoding = (node.parsedHeader['content-transfer-encoding'] || '').toString().toLowerCase();
        const body = encoding === 'base64' ? decodeBase64(node.body) : encoding === 'quoted-printable' ? decodeQuotedPrintable(node.body) : node.body;
        out.push(Buffer.from(body, 'binary').toString('utf-8'));
    };
    walk(root);
    return out.join('\n').toLowerCase();
}

/**
 * A matcher for a parsed query
 *
 * @param terms From parseQuery()
 * @param labelName The name of a label id, to match `label:` by name
 * @return (message, labelIds) => true when the message matches every term
 */
export function compileQuery(terms: Term[], labelName: (id: string) => string): (entry: GmailMessage, labelIds: string[]) => boolean {
    // the operator values are checked before the first message, so an invalid value is an error even for an empty list
    const checks = terms.map(term => {
        const value = term.value.toLowerCase();
        switch (term.key) {
            case 'after': {
                const date = parseDate(term.value);
                return (s: Subject) => s.internalDate >= date;
            }
            case 'before': {
                const date = parseDate(term.value);
                return (s: Subject) => s.internalDate < date;
            }
            case 'larger': {
                const size = parseSize(term.value);
                return (s: Subject) => s.size > size;
            }
            case 'smaller': {
                const size = parseSize(term.value);
                return (s: Subject) => s.size < size;
            }
            case 'rfc822msgid': {
                const id = value.replace(/^<|>$/g, '');
                return (s: Subject) => (s.headers.get('message-id') || []).some(header => header.replace(/[<>\s]/g, '') === id);
            }
            case 'is': {
                const label = { read: null, unread: 'UNREAD', starred: 'STARRED', important: 'IMPORTANT' }[value];
                if (label === undefined) {
                    throw new SearchError(`Unsupported search term "is:${term.value}"`);
                }
                return label === null ? (s: Subject) => !s.labels.ids.includes('UNREAD') : (s: Subject) => s.labels.ids.includes(label);
            }
            case 'label':
            case 'in': {
                const wanted = value === 'anywhere' ? null : value.replace(/-/g, ' ');
                return (s: Subject) =>
                    wanted === null ||
                    s.labels.ids.some(id => id.toLowerCase() === value) ||
                    s.labels.names.some(name => name.toLowerCase().replace(/[-/]/g, ' ') === wanted);
            }
            case null:
                return (s: Subject) => s.text.includes(value) || [...s.headers.values()].some(list => list.some(header => header.includes(value)));
            default:
                return (s: Subject) => (s.headers.get(term.key as string) || []).some(header => header.includes(value));
        }
    });

    return (entry, labelIds) => {
        if (!terms.length) {
            return true;
        }
        const copy = entry.locations[0].message;
        const { tree: root, raw } = getMessageData(copy);
        const subject: Subject = {
            headers: headerMap(root),
            text: textOf(root),
            internalDate: new Date(copy.internaldate).getTime(),
            size: Buffer.byteLength(raw, 'binary'),
            labels: { ids: labelIds, names: labelIds.map(labelName) }
        };
        return checks.every((check, i) => check(subject) !== terms[i].negate);
    };
}
