/**
 * A MIME message from a Graph message resource, for the requests that take one as JSON: sendMail with `message`, and
 * a message posted to a folder (an upload, a draft). The addresses, the subject, the body (HTML or text), the
 * internetMessageHeaders (Graph allows only X- headers there), the threading properties a client sets as extended
 * MAPI properties (In-Reply-To, References), and the file attachments become the message.
 */

import crypto from 'node:crypto';

/** MAPI properties a client sets for threading, and the header each one is */
const THREADING_PROPERTIES: Record<string, string> = {
    'String 0x1042': 'In-Reply-To',
    'String 0x1039': 'References'
};

interface GraphAddress {
    emailAddress?: { name?: string; address?: string };
}

const encodeWord = (value: string): string => (/^[\x20-\x7e]*$/.test(value) ? value : `=?UTF-8?B?${Buffer.from(value, 'utf-8').toString('base64')}?=`);

function address(entry: GraphAddress): string | null {
    const mail = entry && entry.emailAddress && entry.emailAddress.address;
    if (!mail || /[\r\n<>]/.test(mail)) {
        return null;
    }
    const name = entry.emailAddress && entry.emailAddress.name;
    return name ? `"${encodeWord(name.replace(/["\\\r\n]/g, ''))}" <${mail}>` : mail;
}

const addressList = (list: unknown): string | null => {
    const out = (Array.isArray(list) ? list : []).map(address).filter(Boolean);
    return out.length ? out.join(', ') : null;
};

const wrap64 = (data: Buffer): string => (data.toString('base64').match(/.{1,76}/g) || []).join('\r\n');

/** A header value with line breaks removed, so a value can never start another header */
const clean = (value: unknown): string => String(value).replace(/[\r\n]+/g, ' ');

/**
 * Builds the message
 *
 * @param message Graph message resource
 * @param defaults `from` when the resource names none (the signed-in user)
 * @return the message source as a binary string
 */
export function composeMessage(message: Record<string, any>, defaults: { from: string }): string {
    const headers: string[] = [];
    const from = address(message.from) || defaults.from;
    headers.push(`From: ${from}`);
    for (const [name, field] of [
        ['To', 'toRecipients'],
        ['Cc', 'ccRecipients'],
        ['Bcc', 'bccRecipients'],
        ['Reply-To', 'replyTo']
    ]) {
        const value = addressList(message[field]);
        if (value) {
            headers.push(`${name}: ${value}`);
        }
    }
    headers.push(`Subject: ${encodeWord(clean(message.subject || ''))}`);
    headers.push(`Date: ${new Date().toUTCString().replace(/GMT$/, '+0000')}`);
    headers.push(`Message-ID: ${message.internetMessageId ? clean(message.internetMessageId) : `<${crypto.randomUUID()}@imapkit>`}`);
    for (const property of Array.isArray(message.singleValueExtendedProperties) ? message.singleValueExtendedProperties : []) {
        const name = THREADING_PROPERTIES[property && property.id];
        if (name && property.value) {
            headers.push(`${name}: ${clean(property.value)}`);
        }
    }
    for (const header of Array.isArray(message.internetMessageHeaders) ? message.internetMessageHeaders : []) {
        if (header && /^x-[a-z0-9-]+$/i.test(header.name || '') && header.value !== undefined) {
            headers.push(`${header.name}: ${clean(header.value)}`);
        }
    }
    headers.push('MIME-Version: 1.0');

    const body = message.body || {};
    const html = String(body.contentType || 'text').toLowerCase() === 'html';
    const bodyPart = [
        `Content-Type: text/${html ? 'html' : 'plain'}; charset=utf-8`,
        'Content-Transfer-Encoding: base64',
        '',
        wrap64(Buffer.from(String(body.content || ''), 'utf-8'))
    ].join('\r\n');

    const attachments = (Array.isArray(message.attachments) ? message.attachments : []).filter(
        (entry: Record<string, any>) => entry && entry['@odata.type'] !== '#microsoft.graph.itemAttachment' && typeof entry.contentBytes === 'string'
    );
    if (!attachments.length) {
        return headers.join('\r\n') + '\r\n' + bodyPart + '\r\n';
    }
    const boundary = '----=_imapkit_' + crypto.randomBytes(8).toString('hex');
    const parts = [bodyPart];
    for (const attachment of attachments) {
        const name = clean(attachment.name || 'attachment').replace(/"/g, '');
        parts.push(
            [
                `Content-Type: ${clean(attachment.contentType || 'application/octet-stream')}; name="${encodeWord(name)}"`,
                `Content-Disposition: ${attachment.isInline ? 'inline' : 'attachment'}; filename="${encodeWord(name)}"`,
                ...(attachment.contentId ? [`Content-ID: <${clean(attachment.contentId).replace(/^<|>$/g, '')}>`] : []),
                'Content-Transfer-Encoding: base64',
                '',
                wrap64(Buffer.from(attachment.contentBytes, 'base64'))
            ].join('\r\n')
        );
    }
    headers.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);
    return headers.join('\r\n') + '\r\n\r\n' + parts.map(part => `--${boundary}\r\n${part}\r\n`).join('') + `--${boundary}--\r\n`;
}
