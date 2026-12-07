/**
 * The Gmail message resource (users.messages, https://developers.google.com/gmail/api/reference/rest/v1/users.messages)
 * in the four formats of users.messages.get: minimal, metadata, full and raw. The payload is the MIME tree of the
 * message as ImapKit parses it for IMAP, so the two views of a message never disagree.
 */

import { getMessageData, partsOf } from '../mimeparser.js';
import { generatePreview } from '../plugins/preview.js';
import type { Message } from '../types.js';
import type { MimeNode } from '../mimeparser.js';
import { decodeBase64, decodeQuotedPrintable } from '../plugins/binary.js';
import type { GmailMessage, GmailView } from './view.js';

export type MessageFormat = 'minimal' | 'metadata' | 'full' | 'raw';
export const MESSAGE_FORMATS: MessageFormat[] = ['minimal', 'metadata', 'full', 'raw'];

export interface MessagePart {
    partId: string;
    mimeType: string;
    filename: string;
    headers: { name: string; value: string }[];
    body: { size: number; data?: string | undefined; attachmentId?: string | undefined };
    parts?: MessagePart[] | undefined;
}

export const base64url = (data: Buffer | string): string => Buffer.from(data as string, typeof data === 'string' ? 'binary' : undefined).toString('base64url');

/** The header lines of a node as name and value, folding removed, values as they are in the message */
export function headers(node: MimeNode): { name: string; value: string }[] {
    return node.header
        .map(line => line.replace(/\r?\n(?=[ \t])/g, ''))
        .map(line => {
            const colon = line.indexOf(':');
            return colon < 0
                ? null
                : {
                      name: line.slice(0, colon).trim(),
                      value: line
                          .slice(colon + 1)
                          .replace(/^[ \t]+/, '')
                          .replace(/\r?\n$/, '')
                  };
        })
        .filter((header): header is { name: string; value: string } => !!header && !!header.name);
}

export const mimeType = (node: MimeNode): string => (node.parsedHeader['content-type'].value || 'text/plain').toLowerCase();

export function filename(node: MimeNode): string {
    const disposition = node.parsedHeader['content-disposition'];
    const name = (disposition && disposition.params && disposition.params.filename) || node.parsedHeader['content-type'].params?.name;
    return typeof name === 'string' ? name : '';
}

/** The body of a leaf part with its transfer encoding removed, as octets */
export function decodedBody(node: MimeNode): Buffer {
    const encoding = (node.parsedHeader['content-transfer-encoding'] || '').toString().trim().toLowerCase();
    let data = node.body;
    if (encoding === 'base64') {
        data = decodeBase64(data);
    } else if (encoding === 'quoted-printable') {
        data = decodeQuotedPrintable(data);
    }
    return Buffer.from(data, 'binary');
}

/** The text of a leaf part: its transfer encoding removed and its charset decoded (latin1 for an unknown one) */
export function partText(node: MimeNode): string {
    const charset = node.parsedHeader['content-type'].params?.charset || 'utf-8';
    try {
        return new TextDecoder(charset).decode(decodedBody(node));
    } catch {
        return decodedBody(node).toString('latin1');
    }
}

/** The opaque id users.messages.attachments.get takes: the message and the part */
export const attachmentId = (messageId: string, partId: string): string => base64url(`${messageId}:${partId}`);

export function parseAttachmentId(id: string): { messageId: string; partId: string } | null {
    const [messageId, partId] = Buffer.from(id, 'base64url').toString('utf-8').split(':');
    return messageId && partId !== undefined ? { messageId, partId } : null;
}

function part(node: MimeNode, partId: string, messageId: string): MessagePart {
    const children = node.multipart ? partsOf(node) || [] : [];
    const result: MessagePart = {
        partId,
        mimeType: mimeType(node),
        filename: filename(node),
        headers: headers(node),
        body: { size: 0 }
    };
    if (node.multipart) {
        result.parts = children.map((child, i) => part(child, partId ? `${partId}.${i}` : String(i), messageId));
        return result;
    }
    const body = decodedBody(node);
    result.body = result.filename ? { attachmentId: attachmentId(messageId, partId), size: body.length } : { size: body.length, data: base64url(body) };
    return result;
}

/** The leaf part with this Gmail part id, null when there is none */
export function findPart(message: Message, partId: string): MimeNode | null {
    let node: MimeNode | undefined = getMessageData(message).tree;
    for (const index of partId === '' ? [] : partId.split('.')) {
        const children: MimeNode[] = node && node.multipart ? partsOf(node) || [] : [];
        node = children[Number(index)];
        if (!node) {
            return null;
        }
    }
    return node || null;
}

export const attachmentData = (node: MimeNode): { size: number; data: string } => {
    const body = decodedBody(node);
    return { size: body.length, data: base64url(body) };
};

/** Gmail's snippet: the preview text IMAP gives (RFC 8970), with HTML special characters escaped as Gmail does */
function snippet(root: MimeNode): string {
    return generatePreview(root).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/**
 * A message in one of the formats of users.messages.get
 *
 * @param view Gmail view of the account
 * @param entry The message
 * @param format minimal, metadata, full or raw
 * @param historyId The current history id of the account
 * @param metadataHeaders Header names the metadata format keeps, every header if empty
 */
export function messageResource(
    view: GmailView,
    entry: GmailMessage,
    format: MessageFormat,
    historyId: number,
    metadataHeaders: string[] = []
): Record<string, unknown> {
    const copy = entry.locations[0].message;
    const { tree: root, raw } = getMessageData(copy);
    const resource: Record<string, unknown> = {
        id: entry.id,
        threadId: entry.threadId,
        labelIds: view.labelIds(entry),
        snippet: snippet(root),
        sizeEstimate: Buffer.byteLength(raw, 'binary'),
        historyId: String(historyId),
        internalDate: String(new Date(copy.internaldate).getTime())
    };
    if (format === 'raw') {
        resource.raw = base64url(raw);
    } else if (format === 'full') {
        resource.payload = part(root, '', entry.id);
    } else if (format === 'metadata') {
        const wanted = metadataHeaders.map(name => name.toLowerCase());
        resource.payload = {
            partId: '',
            mimeType: mimeType(root),
            filename: '',
            headers: headers(root).filter(header => !wanted.length || wanted.includes(header.name.toLowerCase())),
            body: { size: 0 }
        };
    }
    return resource;
}
