/**
 * The Microsoft Graph message resource (https://learn.microsoft.com/graph/api/resources/message) of an IMAP message,
 * read from the same MIME tree IMAP serves: headers, addresses, the body (HTML or text, as the Prefer header asks),
 * the preview, the flags as isRead, isDraft and flag, the keywords as categories, and the attachment list.
 */

import { getMessageData, partsOf } from '../mimeparser.js';
import type { MimeNode } from '../mimeparser.js';
import { decodeHeader } from '../encoded-words.js';
import { generatePreview } from '../plugins/preview.js';
import { headers, filename, mimeType, partText, decodedBody } from '../gmail/resource.js';
import type { Mailbox, Message } from '../types.js';
import type { GraphView } from './view.js';

/** A time the way Graph writes it: UTC, whole seconds */
export const graphTime = (date: Date): string => date.toISOString().replace(/\.\d{3}Z$/, 'Z');

export interface EmailAddress {
    emailAddress: { name: string; address: string };
}

/** The leaf parts of a message, with a part path ("0", "1.0") each */
export function leaves(root: MimeNode): { node: MimeNode; path: string }[] {
    const out: { node: MimeNode; path: string }[] = [];
    const walk = (node: MimeNode, path: string) => {
        if (node.multipart) {
            (partsOf(node) || []).forEach((child, i) => walk(child, path ? `${path}.${i}` : String(i)));
        } else {
            out.push({ node, path });
        }
    };
    walk(root, '');
    return out;
}

/** The attachments of a message: parts with a file name, or a disposition of attachment */
export function attachmentParts(root: MimeNode): { node: MimeNode; path: string }[] {
    return leaves(root).filter(({ node }) => {
        const disposition = node.parsedHeader['content-disposition'];
        return !!filename(node) || (disposition && disposition.value.toLowerCase() === 'attachment');
    });
}

export const attachmentId = (messageId: string, path: string): string => messageId + '.' + Buffer.from(path || 'root').toString('base64url');

export function parseAttachmentId(id: string): { messageId: string; path: string } | null {
    const dot = id.lastIndexOf('.');
    if (dot < 0) {
        return null;
    }
    const path = Buffer.from(id.slice(dot + 1), 'base64url').toString();
    return { messageId: id.slice(0, dot), path: path === 'root' ? '' : path };
}

function addresses(list: any[] | undefined): EmailAddress[] {
    const out: EmailAddress[] = [];
    for (const address of list || []) {
        for (const entry of address.group || [address]) {
            if (entry.address) {
                out.push({ emailAddress: { name: entry.name ? decodeHeader(entry.name) : '', address: entry.address } });
            }
        }
    }
    return out;
}

const header = (root: MimeNode, name: string): string | undefined => headers(root).find(entry => entry.name.toLowerCase() === name)?.value;

/** The IMAP keywords of a message: its categories. System flags and $-keywords ($Forwarded, $MDNSent) are not */
export const categoriesOf = (message: Message): string[] => message.flags.filter(flag => !flag.startsWith('\\') && !flag.startsWith('$'));

/**
 * A message as Graph describes it
 *
 * @param view Graph view of the account
 * @param mailbox The folder of the message
 * @param message The message
 * @param options `bodyType` from the Prefer header, `attachments` to include the attachment list
 */
export function messageResource(
    view: GraphView,
    mailbox: Mailbox,
    message: Message,
    options: { bodyType?: 'html' | 'text' | undefined; attachments?: boolean | undefined } = {}
): Record<string, unknown> {
    const { tree: root } = getMessageData(message);
    const parsed = root.parsedHeader;
    const id = view.messageId(mailbox, message);
    const texts = leaves(root).filter(({ node }) => !filename(node) && /^text\/(plain|html)$/.test(mimeType(node)));
    const html = texts.find(({ node }) => mimeType(node) === 'text/html');
    const plain = texts.find(({ node }) => mimeType(node) === 'text/plain');
    let body: { contentType: string; content: string };
    if (options.bodyType === 'text') {
        body = { contentType: 'text', content: plain ? partText(plain.node) : html ? partText(html.node).replace(/<[^>]*>/g, '') : '' };
    } else {
        body = html ? { contentType: 'html', content: partText(html.node) } : { contentType: 'text', content: plain ? partText(plain.node) : '' };
    }
    const subject = header(root, 'subject');
    const sentDate = header(root, 'date');
    const received = graphTime(new Date(message.internaldate));
    const attachments = attachmentParts(root);
    const from = addresses(parsed.from)[0];
    const resource: Record<string, unknown> = {
        id,
        createdDateTime: received,
        lastModifiedDateTime: received,
        receivedDateTime: received,
        sentDateTime: sentDate && !isNaN(Date.parse(sentDate)) ? graphTime(new Date(sentDate)) : received,
        // an inline image (a Content-ID, or inline disposition) is not an attachment to Graph
        hasAttachments: attachments.some(
            ({ node }) => node.parsedHeader['content-disposition']?.value.toLowerCase() !== 'inline' && !node.parsedHeader['content-id']
        ),
        internetMessageId: header(root, 'message-id') || null,
        subject: subject ? decodeHeader(subject) : '',
        bodyPreview: generatePreview(root).slice(0, 255),
        importance: 'normal',
        parentFolderId: view.folderId(mailbox),
        conversationId: 'AAQk' + Buffer.from(String(message.THREADID || header(root, 'message-id') || id)).toString('base64url'),
        isRead: message.flags.includes('\\Seen'),
        isDraft: message.flags.includes('\\Draft'),
        body,
        sender: addresses(parsed.sender)[0] || from || null,
        from: from || null,
        toRecipients: addresses(parsed.to),
        ccRecipients: addresses(parsed.cc),
        bccRecipients: addresses(parsed.bcc),
        replyTo: addresses(parsed['reply-to']),
        flag: { flagStatus: message.flags.includes('\\Flagged') ? 'flagged' : 'notFlagged' },
        categories: categoriesOf(message),
        internetMessageHeaders: headers(root)
    };
    if (options.attachments) {
        resource.attachments = attachments.map(({ node, path }) => attachmentResource(id, node, path, false));
    }
    return resource;
}

/** An attachment as Graph describes it, with its content (contentBytes) when asked */
export function attachmentResource(messageId: string, node: MimeNode, path: string, content: boolean): Record<string, unknown> {
    const data = decodedBody(node);
    const contentId = (node.parsedHeader['content-id'] || '').toString().replace(/^<|>$/g, '') || null;
    return {
        '@odata.type': '#microsoft.graph.fileAttachment',
        id: attachmentId(messageId, path),
        name: filename(node) || 'attachment',
        contentType: mimeType(node),
        size: data.length,
        isInline: node.parsedHeader['content-disposition']?.value.toLowerCase() === 'inline',
        contentId,
        ...(content ? { contentBytes: data.toString('base64') } : {})
    };
}

/** Keeps the fields `$select` names (and the id, which Graph always returns) */
export function select(resource: Record<string, unknown>, fields: string[] | null): Record<string, unknown> {
    if (!fields) {
        return resource;
    }
    const out: Record<string, unknown> = { id: resource.id };
    for (const field of fields) {
        if (field in resource) {
            out[field] = resource[field];
        }
    }
    if ('attachments' in resource) {
        out.attachments = resource.attachments;
    }
    return out;
}
