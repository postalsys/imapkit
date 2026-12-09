/**
 * Google People API v1 contacts (https://developers.google.com/people/api/rest) over the account's contacts
 * (src/pim/store.ts), with the `oauth.google` option, on the paths /v1/people and /v1/contactGroups of the provider's
 * HTTP server (https://people.googleapis.com is moved there). Authorized by the contacts and contacts.readonly scopes.
 *
 * Google labels contacts with groups where Graph files them in one folder: a contact lives in one address book of the
 * store (Google's `myContacts` is the default one), and the groups it carries besides are kept as labels. A group's
 * members are the contacts filed in it and the ones labelled with it. `people/me/connections` lists every contact and
 * gives a sync token cut from the account's change log, a deleted contact as `metadata.deleted`; a photo is served at a
 * URL of its own, on this server, the way Google serves them.
 */

import type http from 'node:http';
import crypto from 'node:crypto';
import type { IMAPServer } from '../server.js';
import type { OAuthProvider } from '../oauth/provider.js';
import {
    GoogleError as GmailError,
    SCOPE,
    checkQuery,
    collectionCall,
    forbidden,
    googleEntry,
    invalid,
    notAllowed,
    notFound,
    pageOf,
    readJson,
    type Answer,
    type Request
} from './common.js';
import { PimStore, type PimCollection, type PimItem } from '../pim/store.js';

const BODY_LIMIT = 4 * 1024 * 1024;
const READ_SCOPES = [SCOPE + 'contacts', SCOPE + 'contacts.readonly'];
const WRITE_SCOPES = [SCOPE + 'contacts'];
const PERSON_FIELDS = [
    'names',
    'nicknames',
    'emailAddresses',
    'phoneNumbers',
    'addresses',
    'organizations',
    'birthdays',
    'biographies',
    'urls',
    'memberships',
    'photos',
    'metadata',
    'clientData'
];
const PHOTO_PATH = '/people-photos/';
const GROUP_ERRORS = { invalid: 'Contact group name is required.', exists: 'Contact group name already exists.' };

const precondition = (message: string) => new GmailError(400, message, 'FAILED_PRECONDITION', 'failedPrecondition');

/** The fields of a person mask (personFields, readMask, updatePersonFields); required, every name known */
function readMask(value: string | null, name: string): string[] {
    if (!value) {
        throw invalid(`${name} mask is required. Please specify one or more valid paths.`);
    }
    const fields = value.split(',').map(field => field.trim());
    for (const field of fields) {
        if (!PERSON_FIELDS.includes(field)) {
            throw invalid(`Invalid ${name} mask path: "${field}".`);
        }
    }
    return fields;
}

const PHONE_SLOTS: Record<string, string> = { work: 'businessPhones', home: 'homePhones' };
const ADDRESS_SLOTS: Record<string, string> = { home: 'homeAddress', work: 'businessAddress', other: 'otherAddress' };

/** The store's birthday (an ISO date or date-time, or --MM-DD) as a Google date */
function googleDate(value: string): Record<string, number> | null {
    const full = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
    if (full) {
        return { year: Number(full[1]), month: Number(full[2]), day: Number(full[3]) };
    }
    const yearless = /^--(\d{2})-(\d{2})$/.exec(value);
    return yearless ? { month: Number(yearless[1]), day: Number(yearless[2]) } : null;
}

class GooglePeople {
    server: IMAPServer;
    provider: OAuthProvider;
    user: string;
    scopes: string[];
    pim: PimStore;

    constructor(server: IMAPServer, provider: OAuthProvider, user: string, scopes: string[]) {
        this.server = server;
        this.provider = provider;
        this.user = user;
        this.scopes = scopes;
        this.pim = new PimStore(server);
    }

    need(scopes: string[]): void {
        if (!this.scopes.some(scope => scopes.includes(scope))) {
            throw forbidden();
        }
    }

    route(request: Request): Answer {
        this.need(request.method === 'GET' ? READ_SCOPES : WRITE_SCOPES);
        const [root, ...rest] = request.segments;
        if (root === 'contactGroups') {
            return this.groups(request, rest);
        }
        if (root === 'people:batchGet' && !rest.length && request.method === 'GET') {
            return this.batchGet(request);
        }
        if (root === 'people:searchContacts' && !rest.length && request.method === 'GET') {
            return this.search(request);
        }
        if (root === 'people:createContact' && !rest.length && request.method === 'POST') {
            const person = this.createContact(readJson(request));
            return { status: 200, body: this.personResource(person, readMask(request.query.get('personFields') || PERSON_FIELDS.join(','), 'personFields')) };
        }
        if (root === 'people' && rest[0] === 'me' && rest[1] === 'connections' && rest.length === 2 && request.method === 'GET') {
            return this.connections(request);
        }
        if (root === 'people' && rest.length === 1) {
            return this.person(request, rest[0]);
        }
        throw notFound();
    }

    // -- groups

    groupId = (collection: PimCollection) => (collection.primary ? 'myContacts' : collection.id);

    groupOf(id: string): PimCollection {
        if (id === 'myContacts') {
            return this.pim.primary('addressbook');
        }
        try {
            return this.pim.collection(id, 'addressbook');
        } catch {
            throw notFound();
        }
    }

    #contacts: PimItem[] | null = null;

    /** Every contact of the account, read once per request */
    contacts(): PimItem[] {
        this.#contacts ??= Object.values(this.pim.state.items).filter(item => item.kind === 'contact');
        return this.#contacts;
    }

    /** The contacts of a group: filed in it, or labelled with it; every contact for myContacts */
    members(collection: PimCollection): PimItem[] {
        if (collection.primary) {
            return this.contacts();
        }
        return this.contacts().filter(item => item.collection === collection.id || (item.data.groups || []).includes(collection.id));
    }

    groupResource(collection: PimCollection, maxMembers = 0): Record<string, unknown> {
        const id = this.groupId(collection);
        const members = this.members(collection);
        return {
            resourceName: `contactGroups/${id}`,
            etag: `"${collection.version}"`,
            metadata: { updateTime: collection.updated },
            groupType: collection.primary ? 'SYSTEM_CONTACT_GROUP' : 'USER_CONTACT_GROUP',
            name: collection.primary ? 'myContacts' : collection.name,
            formattedName: collection.primary ? 'My Contacts' : collection.name,
            memberCount: members.length,
            ...(maxMembers ? { memberResourceNames: members.slice(0, maxMembers).map(item => `people/${item.id}`) } : {})
        };
    }

    groups(request: Request, rest: string[]): Answer {
        if (!rest.length) {
            if (request.method === 'GET') {
                checkQuery(request.query, ['pageSize', 'pageToken', 'syncToken', 'groupFields']);
                const groups = this.pim.collections('addressbook').map(collection => this.groupResource(collection));
                return {
                    status: 200,
                    body: { ...pageOf(request, groups, { key: 'contactGroups', size: 'pageSize', fallback: 100, max: 1000 }), totalItems: groups.length }
                };
            }
            if (request.method === 'POST') {
                const name = readJson(request).contactGroup?.name;
                return { status: 200, body: this.groupResource(collectionCall(() => this.pim.createCollection('addressbook', name), GROUP_ERRORS)) };
            }
            throw notAllowed();
        }
        const collection = this.groupOf(rest[0]);
        switch (request.method) {
            case 'GET': {
                checkQuery(request.query, ['maxMembers', 'groupFields']);
                const max = Number(request.query.get('maxMembers') || 0);
                return { status: 200, body: this.groupResource(collection, Number.isInteger(max) && max > 0 ? max : 0) };
            }
            case 'PUT': {
                if (collection.primary) {
                    throw invalid('Cannot update a system contact group.');
                }
                const group = readJson(request).contactGroup || {};
                if (group.etag !== `"${collection.version}"`) {
                    throw precondition('Request contact group etag is different than the current contact group etag.');
                }
                return { status: 200, body: this.groupResource(collectionCall(() => this.pim.renameCollection(collection.id, group.name), GROUP_ERRORS)) };
            }
            case 'DELETE': {
                checkQuery(request.query, ['deleteContacts']);
                if (collection.primary) {
                    throw invalid('Cannot delete a system contact group.');
                }
                const primary = this.pim.primary('addressbook').id;
                const remove = request.query.get('deleteContacts') === 'true';
                for (const item of this.members(collection)) {
                    if (remove) {
                        this.pim.deleteItem(item.id);
                    } else if (item.collection === collection.id) {
                        // deleting a label keeps its contacts, in the default address book
                        this.pim.moveItem(item.id, primary);
                    } else {
                        this.pim.updateItem(item.id, { groups: (item.data.groups as string[]).filter(group => group !== collection.id) });
                    }
                }
                this.pim.deleteCollection(collection.id);
                return { status: 200, body: {} };
            }
        }
        throw notAllowed();
    }

    // -- people

    personOf(id: string): PimItem {
        try {
            return this.pim.item(id, 'contact');
        } catch {
            throw notFound();
        }
    }

    personResource(item: PimItem, fields: string[]): Record<string, unknown> {
        const data = item.data;
        const source = { type: 'CONTACT', id: item.id, etag: `"${item.version}"`, updateTime: item.updated };
        const meta = (primary: boolean) => ({ primary, source: { type: 'CONTACT', id: item.id } });
        const all: Record<string, unknown> = {
            names: [
                {
                    metadata: meta(true),
                    displayName: data.displayName || [data.givenName, data.surname].filter(Boolean).join(' '),
                    ...(data.givenName ? { givenName: data.givenName } : {}),
                    ...(data.middleName ? { middleName: data.middleName } : {}),
                    ...(data.surname ? { familyName: data.surname } : {}),
                    ...(data.title ? { honorificPrefix: data.title } : {}),
                    ...(data.generation ? { honorificSuffix: data.generation } : {}),
                    ...(data.displayName ? { unstructuredName: data.displayName } : {})
                }
            ],
            nicknames: data.nickName ? [{ metadata: meta(true), value: data.nickName }] : [],
            emailAddresses: (data.emailAddresses || []).map((entry: any, n: number) => ({
                metadata: meta(n === 0),
                value: entry.address,
                ...(entry.type ? { type: entry.type } : {})
            })),
            phoneNumbers: [
                ...(data.businessPhones || []).map((value: string) => ({ value, type: 'work' })),
                ...(data.homePhones || []).map((value: string) => ({ value, type: 'home' })),
                ...(data.mobilePhone ? [{ value: data.mobilePhone, type: 'mobile' }] : []),
                ...(data.otherPhones || []).map((entry: any) => ({ value: entry.number, ...(entry.type ? { type: entry.type } : {}) }))
            ].map((entry, n) => ({ metadata: meta(n === 0), ...entry })),
            addresses: Object.entries(ADDRESS_SLOTS)
                .filter(([, slot]) => data[slot] && Object.values(data[slot]).some(Boolean))
                .map(([type, slot], n) => ({
                    metadata: meta(n === 0),
                    type,
                    ...compact({
                        streetAddress: data[slot].street,
                        city: data[slot].city,
                        region: data[slot].state,
                        postalCode: data[slot].postalCode,
                        country: data[slot].countryOrRegion
                    })
                })),
            organizations:
                data.companyName || data.department || data.jobTitle
                    ? [{ metadata: meta(true), ...compact({ name: data.companyName, department: data.department, title: data.jobTitle }) }]
                    : [],
            birthdays: data.birthday && googleDate(data.birthday) ? [{ metadata: meta(true), date: googleDate(data.birthday) }] : [],
            biographies: data.personalNotes ? [{ metadata: meta(true), value: data.personalNotes, contentType: 'TEXT_PLAIN' }] : [],
            urls: data.businessHomePage ? [{ metadata: meta(true), value: data.businessHomePage, type: 'work' }] : [],
            memberships: [
                { contactGroupMembership: { contactGroupId: 'myContacts', contactGroupResourceName: 'contactGroups/myContacts' } },
                ...[...new Set([item.collection, ...(data.groups || [])])]
                    .filter(id => this.pim.state.collections[id] && !this.pim.state.collections[id].primary)
                    .map(id => ({ contactGroupMembership: { contactGroupId: id, contactGroupResourceName: `contactGroups/${id}` } }))
            ],
            photos: data.photo
                ? [{ metadata: meta(true), url: this.photoUrl(item) }]
                : [{ metadata: meta(true), url: `${this.provider.issuer}${PHOTO_PATH}default`, default: true }],
            metadata: { sources: [source], objectType: 'PERSON' },
            clientData: data.googleClientData || []
        };
        const out: Record<string, unknown> = { resourceName: `people/${item.id}`, etag: `"${item.version}"` };
        for (const field of fields) {
            const value = all[field];
            if (field === 'metadata' || (Array.isArray(value) && value.length)) {
                out[field] = value;
            }
        }
        return out;
    }

    photoUrl(item: PimItem): string {
        return `${this.provider.issuer}${PHOTO_PATH}${Buffer.from(this.user).toString('base64url')}/${item.data.photo.key}`;
    }

    /** People fields as the store's fields: only the fields named (updatePersonFields), or every field given */
    personData(body: Record<string, any>, fields: string[] | null, current?: PimItem): Record<string, any> {
        const data: Record<string, any> = {};
        const has = (field: string) => (fields ? fields.includes(field) : field in body);
        const list = (field: string): any[] => {
            const value = body[field];
            if (value === undefined || value === null) {
                return [];
            }
            if (!Array.isArray(value)) {
                throw invalid(`Invalid value at 'person.${field}'.`);
            }
            return value;
        };
        if (has('names')) {
            const name = list('names')[0] || {};
            Object.assign(data, {
                givenName: name.givenName || undefined,
                middleName: name.middleName || undefined,
                surname: name.familyName || undefined,
                title: name.honorificPrefix || undefined,
                generation: name.honorificSuffix || undefined,
                displayName: name.unstructuredName || [name.givenName, name.familyName].filter(Boolean).join(' ') || undefined
            });
        }
        if (has('nicknames')) {
            data.nickName = list('nicknames')[0]?.value || undefined;
        }
        if (has('emailAddresses')) {
            data.emailAddresses = list('emailAddresses')
                .filter(entry => entry && typeof entry.value === 'string')
                .map(entry => ({ address: entry.value, name: entry.value, ...(entry.type ? { type: entry.type } : {}) }));
        }
        if (has('phoneNumbers')) {
            const phones = list('phoneNumbers').filter(entry => entry && typeof entry.value === 'string');
            data.businessPhones = phones.filter(entry => PHONE_SLOTS[entry.type] === 'businessPhones').map(entry => entry.value);
            data.homePhones = phones.filter(entry => PHONE_SLOTS[entry.type] === 'homePhones').map(entry => entry.value);
            const mobile = phones.find(entry => entry.type === 'mobile');
            data.mobilePhone = mobile ? mobile.value : undefined;
            const others = phones
                .filter(entry => !PHONE_SLOTS[entry.type] && entry !== mobile)
                .map(entry => ({ number: entry.value, type: entry.type || null }));
            data.otherPhones = others.length ? others : undefined;
        }
        if (has('addresses')) {
            const addresses = list('addresses');
            for (const [type, slot] of Object.entries(ADDRESS_SLOTS)) {
                const entry =
                    addresses.find(address => (address && address.type) === type) ||
                    (type === 'other' ? addresses.find(address => address && !ADDRESS_SLOTS[address.type]) : null);
                data[slot] = entry
                    ? compact({
                          street: entry.streetAddress,
                          city: entry.city,
                          state: entry.region,
                          postalCode: entry.postalCode,
                          countryOrRegion: entry.country
                      })
                    : undefined;
            }
        }
        if (has('organizations')) {
            const organization = list('organizations')[0] || {};
            Object.assign(data, {
                companyName: organization.name || undefined,
                department: organization.department || undefined,
                jobTitle: organization.title || undefined
            });
        }
        if (has('birthdays')) {
            const date = list('birthdays')[0]?.date;
            data.birthday =
                date && date.month && date.day
                    ? date.year
                        ? `${String(date.year).padStart(4, '0')}-${String(date.month).padStart(2, '0')}-${String(date.day).padStart(2, '0')}T00:00:00Z`
                        : `--${String(date.month).padStart(2, '0')}-${String(date.day).padStart(2, '0')}`
                    : undefined;
        }
        if (has('biographies')) {
            data.personalNotes = list('biographies')[0]?.value || undefined;
        }
        if (has('urls')) {
            data.businessHomePage = list('urls')[0]?.value || undefined;
        }
        if (has('clientData')) {
            const entries = list('clientData').filter(entry => entry && typeof entry.key === 'string' && typeof entry.value === 'string');
            data.googleClientData = entries.length ? entries.map(entry => ({ key: entry.key, value: entry.value })) : undefined;
        }
        if (has('memberships')) {
            const groups = list('memberships')
                .map(
                    entry =>
                        entry &&
                        entry.contactGroupMembership &&
                        (entry.contactGroupMembership.contactGroupId ||
                            String(entry.contactGroupMembership.contactGroupResourceName || '').replace(/^contactGroups\//, ''))
                )
                .filter(id => id && id !== 'myContacts');
            for (const id of groups) {
                this.groupOf(id);
            }
            data.groups = [...new Set(groups.filter(id => id !== current?.collection))];
        }
        return data;
    }

    createContact(body: Record<string, any>): PimItem {
        const data = this.personData(body, null);
        return this.pim.createItem(this.pim.primary('addressbook').id, data);
    }

    person(request: Request, name: string): Answer {
        const action = /^([^:]+)(?::(updateContact|deleteContact|updateContactPhoto|deleteContactPhoto))?$/.exec(name);
        if (!action) {
            throw notFound();
        }
        const item = this.personOf(action[1]);
        switch (`${request.method} ${action[2] || ''}`) {
            case 'GET ': {
                checkQuery(request.query, ['personFields', 'requestMask.includeField', 'sources']);
                return { status: 200, body: this.personResource(item, readMask(request.query.get('personFields'), 'personFields')) };
            }
            case 'PATCH updateContact': {
                checkQuery(request.query, ['updatePersonFields', 'personFields', 'sources']);
                const fields = readMask(request.query.get('updatePersonFields'), 'updatePersonFields');
                const body = readJson(request);
                if (body.etag !== `"${item.version}"`) {
                    throw precondition('Request person.etag is different than the current person.etag. Clear local cache and get the latest person.');
                }
                const updated = this.pim.updateItem(item.id, this.personData(body, fields, item));
                return {
                    status: 200,
                    body: this.personResource(updated, readMask(request.query.get('personFields') || PERSON_FIELDS.join(','), 'personFields'))
                };
            }
            case 'DELETE deleteContact':
                this.pim.deleteItem(item.id);
                return { status: 200, body: {} };
            case 'PATCH updateContactPhoto': {
                const photo = Buffer.from(String(readJson(request).photoBytes || ''), 'base64');
                const type = photo[0] === 0xff && photo[1] === 0xd8 ? 'image/jpeg' : photo.subarray(1, 4).toString() === 'PNG' ? 'image/png' : null;
                if (!type) {
                    throw invalid('photoBytes is a JPEG or PNG image.');
                }
                const updated = this.pim.updateItem(item.id, {
                    photo: { contentType: type, content: photo.toString('base64'), key: crypto.randomBytes(18).toString('base64url') }
                });
                return { status: 200, body: { person: this.personResource(updated, ['photos', 'metadata']) } };
            }
            case 'DELETE deleteContactPhoto':
                this.pim.updateItem(item.id, { photo: undefined });
                return { status: 200, body: {} };
        }
        throw notAllowed();
    }

    batchGet(request: Request): Answer {
        checkQuery(request.query, ['resourceNames', 'personFields', 'sources']);
        const fields = readMask(request.query.get('personFields'), 'personFields');
        const names = request.query.getAll('resourceNames');
        if (!names.length || names.length > 200) {
            throw invalid('resourceNames lists 1 to 200 people.');
        }
        const responses = names.map(name => {
            const item = this.pim.state.items[name.replace(/^people\//, '')];
            return item && item.kind === 'contact'
                ? { httpStatusCode: 200, requestedResourceName: name, person: this.personResource(item, fields), status: {} }
                : { httpStatusCode: 404, requestedResourceName: name, status: { code: 5, message: 'Requested entity was not found.' } };
        });
        return { status: 200, body: { responses } };
    }

    search(request: Request): Answer {
        checkQuery(request.query, ['query', 'readMask', 'pageSize', 'sources']);
        const fields = readMask(request.query.get('readMask'), 'readMask');
        const query = (request.query.get('query') || '').toLowerCase();
        const size = Math.min(Number(request.query.get('pageSize') || 10), 30);
        if (!Number.isInteger(size) || size < 1) {
            throw invalid('Invalid pageSize.');
        }
        // Google matches the start of a name, nickname, email address or phone number
        const results = this.contacts()
            .filter(item => {
                const data = item.data;
                const words = [data.displayName, data.givenName, data.surname, data.nickName, ...(data.emailAddresses || []).map((entry: any) => entry.address)]
                    .filter(Boolean)
                    .flatMap((value: string) => [value, ...value.split(/\s+/)]);
                return query && words.some(word => word.toLowerCase().startsWith(query));
            })
            .slice(0, size)
            .map(item => ({ person: this.personResource(item, fields) }));
        return { status: 200, body: { results } };
    }

    connections(request: Request): Answer {
        checkQuery(request.query, ['personFields', 'pageSize', 'pageToken', 'requestSyncToken', 'syncToken', 'sortOrder', 'sources']);
        const fields = readMask(request.query.get('personFields'), 'personFields');
        const token = request.query.get('syncToken');
        let resources: Record<string, unknown>[];
        let seq: number;
        if (token !== null) {
            const from = readSyncToken(token);
            const changes = from === null ? null : this.pim.changesSinceKind('contact', from);
            if (!changes) {
                throw precondition('Sync token is expired. Clear local cache and retry call without the sync token.');
            }
            seq = changes.seq;
            resources = [
                ...changes.changed.map(item => this.personResource(item, fields)),
                ...changes.deleted.map(id => ({ resourceName: `people/${id}`, etag: '"0"', metadata: { sources: [{ type: 'CONTACT', id }], deleted: true } }))
            ];
        } else {
            seq = this.pim.latest();
            resources = this.contacts().map(item => this.personResource(item, fields));
        }
        const page = pageOf(request, resources, { key: 'connections', size: 'pageSize', fallback: 100, max: 1000 });
        const last = !page.nextPageToken;
        return {
            status: 200,
            body: {
                ...page,
                totalPeople: resources.length,
                totalItems: resources.length,
                ...(last && (token !== null || request.query.get('requestSyncToken') === 'true')
                    ? { nextSyncToken: Buffer.from(String(seq)).toString('base64url') }
                    : {})
            }
        };
    }
}

function compact(object: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined && value !== null && value !== ''));
}

function readSyncToken(token: string): number | null {
    const seq = Number(Buffer.from(token, 'base64url').toString('utf-8'));
    return Number.isInteger(seq) && seq >= 0 ? seq : null;
}

/** A contact photo by its key, without a token, the way Google serves photo URLs; `default` is the placeholder */
export function contactPhoto(server: IMAPServer, path: string): Answer {
    const key = path.slice(PHOTO_PATH.length);
    if (key === 'default') {
        // a 1x1 grey PNG
        return {
            status: 200,
            raw: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGO4AQAA9wD3tgm7mAAAAABJRU5ErkJggg==', 'base64'),
            contentType: 'image/png'
        };
    }
    // the URL names the owner, so only that account is searched
    const [owner, photo] = key.split('/');
    const user = Object.keys(server.users || {}).find(name => name === Buffer.from(owner || '', 'base64url').toString('utf-8'));
    const found =
        user && photo
            ? server.withStore(server.getStore(user), () =>
                  Object.values(new PimStore(server).state.items).find(item => item.kind === 'contact' && item.data.photo && item.data.photo.key === photo)
              )
            : undefined;
    return found
        ? { status: 200, raw: Buffer.from(found.data.photo.content, 'base64'), contentType: found.data.photo.contentType }
        : { status: 404, body: notFound().body() };
}

export const isPhotoPath = (path: string) => path.startsWith(PHOTO_PATH);

/**
 * Answers a People API request (its path starts with /v1/people or /v1/contactGroups)
 */
export function handleGooglePeople(server: IMAPServer, provider: OAuthProvider, req: http.IncomingMessage, url: URL): Promise<Answer> {
    return googleEntry(server, provider, req, url, {
        prefix: /^\/v1\//,
        scopes: READ_SCOPES,
        via: 'google-people',
        bodyLimit: BODY_LIMIT,
        view: (user, scopes) => new GooglePeople(server, provider, user, scopes)
    });
}
