/**
 * Keeps the ids the provider emulators give mailboxes (Gmail label ids, Graph folder ids) with their mailboxes: a
 * renamed mailbox, and every mailbox below it, keeps its id, and a deleted one gives its id up, whatever renamed or
 * deleted it (the Gmail or Graph routes, IMAP, the control API). An id is never handed to another mailbox.
 */

import type { IMAPServer } from '../server.js';
import type { MailboxChangeEvent } from '../types.js';

/** Where each emulator keeps its ids in the account's store state: path to id, and id to path */
const ID_MAPS = [
    { state: 'gmail', ids: 'labelIds', paths: 'labelPaths' },
    { state: 'graph', ids: 'folderIds', paths: 'folderPaths' }
];

/** Whether `path` is `from` or a mailbox below it */
const isBelow = (path: string, from: string): boolean => path === from || (path.startsWith(from) && /^[/.]/.test(path.slice(from.length)));

export function trackMailboxIds(server: IMAPServer): void {
    server.on('mailbox', (event: MailboxChangeEvent) => {
        const from = event.type === 'rename' ? event.oldPath : event.type === 'delete' ? event.path : null;
        if (!from || !server.store) {
            return;
        }
        for (const map of ID_MAPS) {
            const state = server.store.state[map.state];
            if (!state) {
                continue;
            }
            const ids: Map<string, string> = state[map.ids];
            const paths: Map<string, string> = state[map.paths];
            for (const [path, id] of [...ids.entries()]) {
                if (!isBelow(path, from)) {
                    continue;
                }
                ids.delete(path);
                if (event.type === 'rename') {
                    const moved = event.path + path.slice(from.length);
                    ids.set(moved, id);
                    paths.set(id, moved);
                } else {
                    paths.delete(id);
                }
            }
        }
    });
}
