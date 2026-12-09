/**
 * Calendars, contacts and tasks of an account: the data the provider emulators show (src/graph/pim.ts), kept per mail
 * store like the plugins keep theirs (`server.storeState('pim', ...)`). One neutral model, so an item made through one
 * protocol is the same item through another, the way a real account behaves.
 *
 * Collections are calendars, address books and task lists; items are events, contacts and tasks. Every change bumps the
 * item's version (its ETag) and appends to a change log of the account, which is what delta and sync tokens are cut
 * from. The log keeps its newest LOG_LIMIT entries: a token older than that is refused, the way providers expire them.
 */

import type { IMAPServer } from '../server.js';
import { ImapKitError } from '../store-operations.js';

export type CollectionKind = 'calendar' | 'addressbook' | 'tasklist';
export type ItemKind = 'event' | 'contact' | 'task';

const ITEM_KIND: Record<CollectionKind, ItemKind> = { calendar: 'event', addressbook: 'contact', tasklist: 'task' };
const LOG_LIMIT = 10000;

export interface PimCollection {
    id: string;
    kind: CollectionKind;
    name: string;
    /** the account's default calendar, contacts folder or task list, which can not be deleted */
    primary: boolean;
    /** fields a provider view keeps on a collection (a calendar's description and time zone) */
    data?: Record<string, any> | undefined;
    version: number;
    created: string;
    updated: string;
}

export interface PimItem {
    id: string;
    collection: string;
    kind: ItemKind;
    /** the item's fields, as the emulators read and write them (see src/graph/pim.ts) */
    data: Record<string, any>;
    version: number;
    created: string;
    updated: string;
}

interface LogEntry {
    seq: number;
    collection: string;
    kind: ItemKind;
    id: string;
    deleted: boolean;
    /** when the change was made (ISO), for a client that syncs by time (Google Tasks' updatedMin) */
    at: string;
}

export interface PimState {
    seq: number;
    nextId: number;
    collections: Record<string, PimCollection>;
    items: Record<string, PimItem>;
    log: LogEntry[];
}

/** What changed in a collection after a sequence number, or null when the log no longer reaches back that far */
export interface PimChanges {
    changed: PimItem[];
    deleted: string[];
    seq: number;
}

const DEFAULTS: { kind: CollectionKind; name: string }[] = [
    { kind: 'calendar', name: 'Calendar' },
    { kind: 'addressbook', name: 'Contacts' },
    { kind: 'tasklist', name: 'Tasks' }
];

export const notFound = (what: string) => new ImapKitError(what + ' not found', 'NONEXISTENT');

/**
 * The calendars, contacts and tasks of the account in scope
 */
export class PimStore {
    server: IMAPServer;
    state: PimState;

    constructor(server: IMAPServer) {
        this.server = server;
        this.state = server.storeState('pim', () => {
            const state: PimState = { seq: 0, nextId: 0, collections: {}, items: {}, log: [] };
            const now = server.now().toISOString();
            for (const { kind, name } of DEFAULTS) {
                const id = newId(state, kind);
                state.collections[id] = { id, kind, name, primary: true, version: 1, created: now, updated: now };
            }
            return state;
        });
    }

    now(): string {
        return this.server.now().toISOString();
    }

    collections(kind: CollectionKind): PimCollection[] {
        return Object.values(this.state.collections).filter(collection => collection.kind === kind);
    }

    primary(kind: CollectionKind): PimCollection {
        return this.collections(kind).find(collection => collection.primary) as PimCollection;
    }

    collection(id: string, kind?: CollectionKind): PimCollection {
        const collection = this.state.collections[id];
        if (!collection || (kind && collection.kind !== kind)) {
            throw notFound(kind || 'collection');
        }
        return collection;
    }

    createCollection(kind: CollectionKind, name: string): PimCollection {
        checkName(name);
        if (this.collections(kind).some(collection => collection.name === name)) {
            throw new ImapKitError('A ' + kind + ' named ' + name + ' exists already', 'ALREADYEXISTS');
        }
        const id = newId(this.state, kind);
        const now = this.now();
        const collection = { id, kind, name, primary: false, version: 1, created: now, updated: now };
        this.state.collections[id] = collection;
        return collection;
    }

    renameCollection(id: string, name: string): PimCollection {
        checkName(name);
        return this.updateCollection(id, { name });
    }

    /** Sets a collection's name and fields; a field set to undefined is removed */
    updateCollection(id: string, change: { name?: string | undefined; data?: Record<string, any> | undefined }): PimCollection {
        const collection = this.collection(id);
        if (change.name !== undefined) {
            checkName(change.name);
            collection.name = change.name;
        }
        for (const [key, value] of Object.entries(change.data || {})) {
            collection.data = collection.data || {};
            if (value === undefined) {
                delete collection.data[key];
            } else {
                collection.data[key] = value;
            }
        }
        collection.version++;
        collection.updated = this.now();
        return collection;
    }

    deleteCollection(id: string): void {
        const collection = this.collection(id);
        if (collection.primary) {
            throw new ImapKitError('The default ' + collection.kind + ' can not be deleted', 'CANNOT');
        }
        for (const item of this.items(id)) {
            this.deleteItem(item.id);
        }
        delete this.state.collections[id];
    }

    items(collection: string): PimItem[] {
        return Object.values(this.state.items).filter(item => item.collection === collection);
    }

    item(id: string, kind?: ItemKind): PimItem {
        const item = this.state.items[id];
        if (!item || (kind && item.kind !== kind)) {
            throw notFound(kind || 'item');
        }
        return item;
    }

    /** Adds an item; `id` is one the client chose (Google lets it), refused when another item has it */
    createItem(collection: string, data: Record<string, any>, id?: string): PimItem {
        const parent = this.collection(collection);
        const kind = ITEM_KIND[parent.kind];
        if (id !== undefined && this.state.items[id]) {
            throw new ImapKitError('An item with the id ' + id + ' exists already', 'ALREADYEXISTS');
        }
        id = id ?? newId(this.state, kind);
        const now = this.now();
        const item: PimItem = { id, collection, kind, data: { ...data }, version: 1, created: now, updated: now };
        this.state.items[id] = item;
        this.logChange(item, false);
        return item;
    }

    /** Sets the given fields; a field set to undefined is removed */
    updateItem(id: string, data: Record<string, any>): PimItem {
        const item = this.item(id);
        for (const [key, value] of Object.entries(data)) {
            if (value === undefined) {
                delete item.data[key];
            } else {
                item.data[key] = value;
            }
        }
        item.version++;
        item.updated = this.now();
        this.logChange(item, false);
        return item;
    }

    deleteItem(id: string): void {
        const item = this.item(id);
        delete this.state.items[id];
        this.logChange(item, true);
    }

    /** The newest sequence number, what a client stores to ask for later changes */
    latest(): number {
        return this.state.seq;
    }

    /**
     * What changed in a collection after `seq`: the items as they are now and the ids deleted since. Null when the log
     * was trimmed past `seq` or `seq` is ahead of the log, which a provider answers as an expired sync state
     */
    changesSince(collection: string, seq: number): PimChanges | null {
        return this.collectChanges(seq, entry => entry.collection === collection);
    }

    /** What changed in every collection of a kind after `seq` (Google's contacts sync covers all address books) */
    changesSinceKind(kind: ItemKind, seq: number): PimChanges | null {
        return this.collectChanges(seq, entry => entry.kind === kind);
    }

    /** The items of a collection changed at or after a time, and the ids deleted since then */
    changesAfter(collection: string, time: string): { changed: PimItem[]; deleted: string[] } {
        const changed = this.items(collection).filter(item => item.updated >= time);
        const deleted = new Set<string>();
        for (const entry of this.state.log) {
            if (entry.collection === collection && entry.at >= time) {
                if (entry.deleted) {
                    deleted.add(entry.id);
                } else {
                    deleted.delete(entry.id);
                }
            }
        }
        return { changed, deleted: [...deleted].filter(id => !this.state.items[id]) };
    }

    collectChanges(seq: number, match: (entry: LogEntry) => boolean): PimChanges | null {
        const log = this.state.log;
        const oldest = log.length ? log[0].seq : this.state.seq + 1;
        if (!Number.isInteger(seq) || seq < 0 || seq > this.state.seq || (seq < oldest - 1 && log.length >= LOG_LIMIT)) {
            return null;
        }
        const changed = new Map<string, PimItem>();
        const deleted = new Set<string>();
        for (const entry of log) {
            if (entry.seq <= seq || !match(entry)) {
                continue;
            }
            if (entry.deleted) {
                changed.delete(entry.id);
                deleted.add(entry.id);
            } else {
                deleted.delete(entry.id);
                const item = this.state.items[entry.id];
                if (item) {
                    changed.set(entry.id, item);
                }
            }
        }
        return { changed: [...changed.values()], deleted: [...deleted], seq: this.state.seq };
    }

    /** Moves an item to another collection of its kind: a deletion from the old one and a change in the new one */
    moveItem(id: string, collection: string): PimItem {
        const item = this.item(id);
        const target = this.collection(collection);
        if (ITEM_KIND[target.kind] !== item.kind) {
            throw new ImapKitError('An item moves only to a collection of its kind', 'INVALID');
        }
        if (item.collection !== collection) {
            this.logChange(item, true);
            item.collection = collection;
            item.version++;
            item.updated = this.now();
            this.logChange(item, false);
        }
        return item;
    }

    logChange(item: PimItem, deleted: boolean): void {
        this.state.seq++;
        this.state.log.push({ seq: this.state.seq, collection: item.collection, kind: item.kind, id: item.id, deleted, at: this.now() });
        if (this.state.log.length > LOG_LIMIT) {
            this.state.log.splice(0, this.state.log.length - LOG_LIMIT);
        }
    }
}

const PREFIX: Record<CollectionKind | ItemKind, string> = {
    calendar: 'AAMkCal',
    addressbook: 'AAMkFld',
    tasklist: 'AAMkLst',
    event: 'AAMkEvt',
    contact: 'AAMkCnt',
    task: 'AAMkTsk'
};

function newId(state: PimState, kind: CollectionKind | ItemKind): string {
    state.nextId++;
    return PREFIX[kind] + state.nextId.toString(16).padStart(8, '0');
}

function checkName(name: unknown): asserts name is string {
    if (typeof name !== 'string' || !name.trim() || name.length > 255) {
        throw new ImapKitError('A name is a non-empty string of at most 255 characters', 'INVALID');
    }
}

/**
 * The control operations and REST routes of the calendars, contacts and tasks of the account in scope: what a test
 * changes as the provider (another device of the user), which a client then has to find through its sync
 */
export function registerPimControl(server: IMAPServer): void {
    const control = server.control;
    const pim = () => new PimStore(server);
    const kindOf = (value: unknown): CollectionKind => {
        if (value !== 'calendar' && value !== 'addressbook' && value !== 'tasklist') {
            throw new ImapKitError('kind is calendar, addressbook or tasklist', 'INVALID');
        }
        return value;
    };
    const dataOf = (value: unknown): Record<string, any> => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
            throw new ImapKitError('data is an object', 'INVALID');
        }
        return value as Record<string, any>;
    };
    control.register('pimCollections', (kind: unknown) => pim().collections(kindOf(kind)), [
        {
            method: 'GET',
            path: '/v1/pim/collections',
            summary: 'Lists the calendars, address books or task lists of the account (?kind=calendar|addressbook|tasklist)',
            handler: ({ query }) => control.pimCollections(query.get('kind'))
        }
    ]);
    control.register('pimCreateCollection', (kind: unknown, name: unknown) => pim().createCollection(kindOf(kind), name as string), [
        {
            method: 'POST',
            path: '/v1/pim/collections',
            summary: 'Creates a calendar, address book or task list ({ kind, name })',
            handler: ({ body }) => ({ status: 201, body: control.pimCreateCollection(body && body.kind, body && body.name) })
        }
    ]);
    control.register('pimItems', (collection: string) => pim().items(pim().collection(collection).id), [
        {
            method: 'GET',
            path: '/v1/pim/collections/{collection}/items',
            summary: 'Lists the events, contacts or tasks of a collection',
            handler: ({ params }) => control.pimItems(params.collection)
        }
    ]);
    control.register('pimCreateItem', (collection: string, data: unknown) => pim().createItem(collection, dataOf(data)), [
        {
            method: 'POST',
            path: '/v1/pim/collections/{collection}/items',
            summary: 'Adds an event, contact or task as the provider (the body is its data)',
            handler: ({ params, body }) => ({ status: 201, body: control.pimCreateItem(params.collection, body) })
        }
    ]);
    control.register('pimUpdateItem', (id: string, data: unknown) => pim().updateItem(id, dataOf(data)), [
        {
            method: 'PUT',
            path: '/v1/pim/items/{id}',
            summary: 'Changes the fields of an event, contact or task as the provider',
            handler: ({ params, body }) => control.pimUpdateItem(params.id, body)
        }
    ]);
    control.register(
        'pimDeleteItem',
        (id: string) => {
            pim().deleteItem(id);
            return { deleted: true };
        },
        [
            {
                method: 'DELETE',
                path: '/v1/pim/items/{id}',
                summary: 'Deletes an event, contact or task as the provider',
                handler: ({ params }) => control.pimDeleteItem(params.id)
            }
        ]
    );
}
