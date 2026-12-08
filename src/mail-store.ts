/**
 * The mailbox tree of one account: the namespaces and mailboxes of the storage option, the mailbox index, the
 * subscriptions and the counters. Every user has a store of their own unless `users[name].store` puts the user on the
 * store of another user (a shared group, where ACL decides what each member sees). The server builds a store when
 * the account is first used (a login, the control API, SMTP), see IMAPServer#getStore().
 *
 * The server's methods (getMailbox, createMailbox, indexFolders ...) work on `server.store`, the store in scope: the
 * store of the session whose command runs, of a scoped control API call, of an SMTP delivery, see
 * IMAPServer#withStore(). Plugins keep account data in `store.state`, through `server.storeState(key, init)`
 */

import { Stats } from './stats.js';
import type { IMAPConnection, Mailbox, ServerStorage, UserData } from './types.js';

class MailStore {
    /** the user that owns the store, the members of a shared group name this user in `users[name].store` */
    user: string;
    /** the namespaces by prefix, and INBOX, which is a mailbox of its own */
    storage: ServerStorage;
    /** mailbox path to mailbox, rebuilt by IMAPServer#indexFolders() */
    folderCache: Record<string, Mailbox>;
    /**
     * subscribed mailbox names (RFC 3501 section 6.3.6). Names, not mailboxes: a subscription outlives DELETE and stays
     * with the old name on RENAME (RFC 9051 section 6.3.6), see IMAPServer#trackSubscription()
     */
    subscriptions: Set<string>;
    /** highest UIDVALIDITY in use, new mailboxes get a higher one */
    uidvalidityCounter: number;
    /** the personal namespace that an empty LIST reference stands for, set by indexFolders() */
    referenceNamespace: string | false;
    /** data that plugins keep per account, see IMAPServer#storeState() */
    state: Record<string, any>;
    /** the sessions logged in to the store, they get its notifications */
    sessions: Set<IMAPConnection>;
    /** counters of the account, see src/stats.ts */
    stats: Stats;

    constructor(user: string, storage: ServerStorage) {
        this.user = user;
        this.storage = storage;
        this.folderCache = Object.create(null);
        this.subscriptions = new Set();
        this.uidvalidityCounter = 0;
        this.referenceNamespace = false;
        this.state = Object.create(null);
        this.sessions = new Set();
        this.stats = new Stats();
    }

    /**
     * Counts the messages in the mailboxes of the store
     *
     * @return {Number} messages
     */
    messageCount(): number {
        let count = 0;
        for (const path in this.folderCache) {
            const messages = this.folderCache[path].messages;
            count += messages ? messages.length : 0;
        }
        return count;
    }
}

/**
 * Checks the `store` setting of a user, for the options and for the control API
 *
 * @param {Object} users Users by name
 * @param {String} name User the setting is for
 * @param {*} store The setting, undefined or the user's own name for a store of its own
 * @param {Boolean} hasStorage true if the user has a storage of its own
 * @return {String|null} what is wrong, or null
 */
function storeSettingError(users: Record<string, UserData>, name: string, store: unknown, hasStorage: boolean): string | null {
    if (store === undefined || store === name) {
        return null;
    }
    const owner = typeof store === 'string' && Object.hasOwn(users, store) ? users[store] : null;
    if (!owner) {
        return 'store must name another user, ' + JSON.stringify(store) + ' is not one';
    }
    if (owner.store !== undefined && owner.store !== store) {
        return 'store names ' + JSON.stringify(store) + ', which is on the store of another user itself';
    }
    if (hasStorage) {
        return 'a user can not have both store and storage, the store of ' + JSON.stringify(store) + ' has its own storage';
    }
    if (Object.keys(users).some(other => other !== name && users[other].store === name)) {
        return 'the user owns the store of other users';
    }
    return null;
}

export { MailStore, storeSettingError };
