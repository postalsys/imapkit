/**
 * users.history.list from the change log (src/change-log.ts). Each change of a message becomes one history record
 * with the id of the change:
 *
 * - a message added to its first mailbox: messagesAdded
 * - a copy added to another mailbox: labelsAdded, with the label of that mailbox
 * - a copy removed while others remain: labelsRemoved
 * - the last copy removed: messagesDeleted
 * - a flag change: labelsAdded or labelsRemoved for UNREAD (\Seen) and STARRED (\Flagged)
 *
 * Mailbox changes are not history; Gmail clients read the label list for them.
 */

import type { ChangeEntry } from '../change-log.js';
import type { GmailView } from './view.js';

export const HISTORY_TYPES = ['messageAdded', 'messageDeleted', 'labelAdded', 'labelRemoved'] as const;

type HistoryKey = 'messagesAdded' | 'messagesDeleted' | 'labelsAdded' | 'labelsRemoved';
const TYPE_OF: Record<HistoryKey, (typeof HISTORY_TYPES)[number]> = {
    messagesAdded: 'messageAdded',
    messagesDeleted: 'messageDeleted',
    labelsAdded: 'labelAdded',
    labelsRemoved: 'labelRemoved'
};

export interface HistoryRecord {
    id: string;
    messages: { id: string; threadId: string }[];
    messagesAdded?: { message: Record<string, unknown> }[];
    messagesDeleted?: { message: Record<string, unknown> }[];
    labelsAdded?: { message: Record<string, unknown>; labelIds: string[] }[];
    labelsRemoved?: { message: Record<string, unknown>; labelIds: string[] }[];
}

/** UNREAD and STARRED that a flag change added and removed */
function flagLabels(before: string[], after: string[]): { added: string[]; removed: string[] } {
    const labels = (flags: string[]) => new Set([...(flags.includes('\\Seen') ? [] : ['UNREAD']), ...(flags.includes('\\Flagged') ? ['STARRED'] : [])]);
    const was = labels(before);
    const is = labels(after);
    return { added: [...is].filter(label => !was.has(label)), removed: [...was].filter(label => !is.has(label)) };
}

/**
 * The history records of change log entries
 *
 * @param view Gmail view of the account
 * @param entries Change log entries, oldest first
 * @param options `labelId` keeps the records that involve that label, `historyTypes` the records of those types
 */
export function historyRecords(
    view: GmailView,
    entries: ChangeEntry[],
    options: { labelId?: string | undefined; historyTypes?: string[] | undefined; offset?: number | undefined } = {}
): HistoryRecord[] {
    const current = view.messages();
    const offset = options.offset || 0;
    // the last flag change reported, to report the copies of one change once
    let lastFlagKey = '';
    const records: HistoryRecord[] = [];
    for (const entry of entries) {
        if (!entry.emailId) {
            continue;
        }
        const id = view.messageId(entry.emailId);
        const now = current.get(id);
        const threadId = now ? now.threadId : view.threadId(entry.threadId || undefined, id);
        const labelIds = now ? view.labelIds(now) : [];
        const message = { id, threadId, labelIds };
        const mailbox = view.store.folderCache[entry.path];
        const pathLabel = mailbox ? view.labelOf(mailbox) : null;

        let key: HistoryKey;
        let changed: string[];
        if (entry.type !== 'flags') {
            lastFlagKey = '';
        }
        if (entry.type === 'added') {
            key = (entry.copies || 1) > 1 ? 'labelsAdded' : 'messagesAdded';
            changed = pathLabel ? [pathLabel] : [];
        } else if (entry.type === 'removed') {
            key = entry.copies ? 'labelsRemoved' : 'messagesDeleted';
            changed = pathLabel ? [pathLabel] : [];
        } else if (entry.type === 'flags' && entry.previousFlags) {
            // a flag change of a message in several mailboxes changes every copy: one record for the message
            const { added, removed } = flagLabels(entry.previousFlags, entry.flags || []);
            const flagKey = id + ' ' + added.join(',') + ' ' + removed.join(',');
            if (flagKey === lastFlagKey) {
                continue;
            }
            lastFlagKey = flagKey;
            if (added.length) {
                pushRecord(records, entry.id + offset, message, 'labelsAdded', added, options);
            }
            if (removed.length) {
                pushRecord(records, entry.id + offset, message, 'labelsRemoved', removed, options);
            }
            continue;
        } else {
            continue;
        }
        if ((key === 'labelsAdded' || key === 'labelsRemoved') && !changed.length) {
            // a copy in All Mail is no label
            continue;
        }
        pushRecord(records, entry.id + offset, message, key, changed, options);
    }
    return records;
}

function pushRecord(
    records: HistoryRecord[],
    changeId: number,
    message: { id: string; threadId: string; labelIds: string[] },
    key: HistoryKey,
    changed: string[],
    options: { labelId?: string | undefined; historyTypes?: string[] | undefined }
): void {
    if (options.historyTypes && options.historyTypes.length && !options.historyTypes.includes(TYPE_OF[key])) {
        return;
    }
    if (options.labelId && !changed.includes(options.labelId) && !message.labelIds.includes(options.labelId)) {
        return;
    }
    const record: HistoryRecord = { id: String(changeId), messages: [{ id: message.id, threadId: message.threadId }] };
    if (key === 'labelsAdded' || key === 'labelsRemoved') {
        record[key] = [{ message, labelIds: changed }];
    } else {
        record[key] = [{ message }];
    }
    records.push(record);
}
