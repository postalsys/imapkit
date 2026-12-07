/**
 * What the provider emulators (src/gmail/, src/graph/) do with a message they send, besides keeping the sender's own
 * copy: every recipient that is a user of the server gets it in INBOX, without the Bcc header, like any delivery.
 * Recipients elsewhere get nothing; the emulators never relay.
 */

import { getMessageData } from '../mimeparser.js';
import type { IMAPServer } from '../server.js';
import type { Message } from '../types.js';

/** The addresses of the To, Cc and Bcc headers of a message, as written */
export function recipientsOf(raw: string): string[] {
    const addresses: string[] = [];
    const parsed = getMessageData({ raw } as Message).tree.parsedHeader;
    for (const field of ['to', 'cc', 'bcc']) {
        for (const address of parsed[field] || []) {
            for (const entry of address.group || [address]) {
                if (entry.address) {
                    addresses.push(entry.address);
                }
            }
        }
    }
    return addresses;
}

/** The user of an address: its exact name, or the name that matches it ignoring case, null for none */
export function localUser(server: IMAPServer, address: string): string | null {
    if (server.getUser(address)) {
        return address;
    }
    const lower = address.toLowerCase();
    return server.getUser(lower) ? lower : null;
}

/** The message as recipients get it: without its Bcc header */
export const withoutBcc = (raw: string): string => raw.replace(/^Bcc:[^\r\n]*(\r?\n[ \t][^\r\n]*)*\r?\n/gim, '');

/**
 * Puts a sent message into the INBOX of every recipient that is a user of the server, other than the sender (whose
 * copy the emulator files itself), each user once
 *
 * @param server IMAP server
 * @param raw The message as sent
 * @param sender The user that sent it
 */
export function deliverToLocalRecipients(server: IMAPServer, raw: string, sender: string): void {
    const delivered = withoutBcc(raw);
    const self = sender.toLowerCase();
    const senderStore = server.getStore(sender);
    const done = new Set<string>();
    for (const address of recipientsOf(raw)) {
        const user = localUser(server, address);
        if (!user || user.toLowerCase() === self || done.has(user)) {
            continue;
        }
        done.add(user);
        const store = server.getStore(user);
        if (store !== senderStore) {
            server.withStore(store, () => server.appendMessage('INBOX', [], new Date(), delivered));
        }
    }
}
