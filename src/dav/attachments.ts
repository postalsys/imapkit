/**
 * Managed attachments (RFC 8607) of the CalDAV view (src/dav/routes.ts): a client POSTs a file to an event or task
 * resource (`?action=attachment-add`, `attachment-update`, `attachment-remove` with `managed-id`), the server keeps it
 * and writes an `ATTACH;MANAGED-ID=...` property that names its URL, `/dav/attachments/<user>/<id>`. The files are kept
 * in the owner's store; the URL is readable with any login of the server, so the attendees a meeting is scheduled for
 * can read what its organizer attached (the id is random, 128 bits).
 */

import crypto from 'node:crypto';
import type { IMAPServer } from '../server.js';

export const MAX_ATTACHMENT_SIZE = 8 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_RESOURCE = 20;
/** what the files of one user may add up to */
export const MAX_ATTACHMENT_STORAGE = 64 * 1024 * 1024;

export interface StoredAttachment {
    filename: string;
    contentType: string;
    size: number;
    /** base64, so the store state stays plain data */
    content: string;
    created: string;
}

export interface ManagedReference {
    id: string;
    url: string;
    filename: string;
    contentType: string;
    size: number;
}

/** What the DAV view keeps in a user's store, next to the calendars, contacts and tasks themselves */
export interface DavState {
    /** collection id -> path segment a client chose (MKCALENDAR, MKCOL) */
    collections: Record<string, string>;
    /** item id -> resource name a client chose (PUT); kept after a deletion, so sync-collection can name it */
    names: Record<string, string>;
    /** managed id -> file (RFC 8607) */
    attachments?: Record<string, StoredAttachment>;
    /** resource name -> iTIP message of the scheduling inbox (RFC 6638) */
    inbox?: Record<string, { text: string; at: string }>;
}

/** The DAV state of the store in scope */
export const davState = (server: IMAPServer): DavState => server.storeState<DavState>('dav', () => ({ collections: {}, names: {} }));

/** The attachments a user's store keeps, by managed id */
export function attachmentState(server: IMAPServer, user: string): Record<string, StoredAttachment> {
    return server.withStore(server.getStore(user), () => {
        const dav = davState(server);
        dav.attachments ??= {};
        return dav.attachments;
    });
}

export const newManagedId = () => crypto.randomBytes(16).toString('hex');

export const attachmentPath = (user: string, id: string) => `/dav/attachments/${encodeURIComponent(user).replace(/%40/g, '@')}/${id}`;

/** The owner and id an attachment URL of this server names, null for any other URL */
export function parseAttachmentUrl(value: string): { user: string; id: string } | null {
    let path: string;
    try {
        path = new URL(value, 'http://localhost').pathname;
    } catch {
        return null;
    }
    const match = /^\/dav\/attachments\/([^/]+)\/([0-9a-f]{32})$/.exec(path);
    if (!match) {
        return null;
    }
    try {
        return { user: decodeURIComponent(match[1]), id: match[2] };
    } catch {
        return null;
    }
}

/** A file name as a client gave it in Content-Disposition (filename*=UTF-8''..., filename="...", or percent-encoded) */
export function readFilename(header: string | undefined): string {
    const extended = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(header || '');
    const plain = /filename\s*=\s*(?:"([^"]*)"|([^;]+))/.exec(header || '');
    let name = extended ? extended[1] : plain ? (plain[1] ?? plain[2] ?? '') : '';
    try {
        name = decodeURIComponent(name.trim());
    } catch {
        name = name.trim();
    }
    // a name is one line of printable text, and never a path
    name = [...name]
        .filter(char => char.charCodeAt(0) >= 0x20 && char.charCodeAt(0) !== 0x7f)
        .join('')
        .replace(/[\\/]/g, '_')
        .slice(0, 255);
    return name || 'attachment';
}

/** A Content-Type as it can be stored and served again: type/subtype only */
export function readContentType(header: string | undefined): string {
    const type = (header || '').split(';')[0].trim().toLowerCase();
    return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(type) ? type : 'application/octet-stream';
}

export const storedSize = (files: Record<string, StoredAttachment>) => Object.values(files).reduce((total, file) => total + file.size, 0);
