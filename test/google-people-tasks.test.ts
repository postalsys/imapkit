// Google People contacts and Google Tasks on the OAuth provider (src/google/people.ts and src/google/tasks.ts over
// src/pim/store.ts, the `oauth.google` option): contact groups as labels over the store's address books, sync tokens
// and photos the way People serves them, and task lists synced by updatedMin.

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { setupOAuth, signIn } from './helpers/oauth.js';

const SCOPES = ['contacts', 'tasks'].map(name => 'https://www.googleapis.com/auth/' + name).join(' ');
const FIELDS = 'names,emailAddresses,phoneNumbers,addresses,organizations,birthdays,biographies,urls,memberships,photos,metadata,clientData,nicknames';

describe('Google People and Tasks', () => {
    const ctx = setupOAuth(() => ({
        oauth: { google: true },
        users: { 'alice@example.com': { password: 'pw' } }
    }));

    const accessToken = async (scope = `openid ${SCOPES}`) => (await signIn(ctx, { scope, login_hint: 'alice@example.com' })).access_token as string;

    let cached: string | null = null;
    const api = async (path: string, init: { method?: string; body?: unknown; token?: string } = {}) => {
        const headers: Record<string, string> = {};
        const bearer = init.token === undefined ? (cached ??= await accessToken()) : init.token;
        if (bearer) {
            headers.Authorization = 'Bearer ' + bearer;
        }
        if (init.body !== undefined) {
            headers['Content-Type'] = 'application/json';
        }
        const res = await fetch(ctx.issuer + path, {
            method: init.method || (init.body !== undefined ? 'POST' : 'GET'),
            headers,
            ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {})
        });
        const type = res.headers.get('content-type') || '';
        if (type.startsWith('image/')) {
            return { status: res.status, body: Buffer.from(await res.arrayBuffer()), type };
        }
        const text = await res.text();
        return { status: res.status, body: text ? JSON.parse(text) : null, type };
    };

    const person = {
        names: [{ givenName: 'Carol', familyName: 'Smith', unstructuredName: 'Carol Smith' }],
        emailAddresses: [{ value: 'carol@example.com', type: 'work' }],
        phoneNumbers: [
            { value: '+1 555 0100', type: 'work' },
            { value: '+1 555 0101', type: 'mobile' },
            { value: '+1 555 0102', type: 'other' }
        ],
        addresses: [{ type: 'home', streetAddress: '1 Main St', city: 'Springfield', country: 'US' }],
        organizations: [{ name: 'Acme', title: 'Engineer' }],
        birthdays: [{ date: { month: 5, day: 17 } }],
        biographies: [{ value: 'Met at a conference', contentType: 'TEXT_PLAIN' }],
        clientData: [{ key: 'emailengine', value: '{"a":1}' }]
    };

    it('needs a contacts scope, and contacts (not readonly) to write', async () => {
        cached = null;
        assert.strictEqual((await api('/v1/contactGroups', { token: '' })).status, 401);
        assert.strictEqual((await api('/v1/contactGroups', { token: await accessToken('openid https://www.googleapis.com/auth/tasks') })).status, 403);
        const readOnly = await accessToken('openid https://www.googleapis.com/auth/contacts.readonly');
        assert.strictEqual((await api('/v1/contactGroups', { token: readOnly })).status, 200);
        assert.strictEqual((await api(`/v1/people:createContact?personFields=names`, { token: readOnly, body: person })).status, 403);
        assert.strictEqual((await api('/tasks/v1/users/@me/lists', { token: readOnly })).status, 403);
    });

    it('keeps contacts with every field, labels them with groups, and deletes a group with or without its contacts', async () => {
        cached = null;
        const groups = (await api('/v1/contactGroups?pageSize=1000')).body.contactGroups;
        assert.deepStrictEqual(
            groups.map((group: any) => group.resourceName),
            ['contactGroups/myContacts']
        );
        const friends = (await api('/v1/contactGroups', { body: { contactGroup: { name: 'Friends' } } })).body;
        assert.strictEqual(friends.groupType, 'USER_CONTACT_GROUP');
        const friendsId = friends.resourceName.replace('contactGroups/', '');

        const created = (
            await api(`/v1/people:createContact?personFields=${FIELDS}`, {
                body: { ...person, memberships: [{ contactGroupMembership: { contactGroupResourceName: friends.resourceName } }] }
            })
        ).body;
        const id = created.resourceName.replace('people/', '');
        assert.strictEqual(created.names[0].givenName, 'Carol');
        assert.deepStrictEqual(
            created.phoneNumbers.map((entry: any) => `${entry.type} ${entry.value}`),
            ['work +1 555 0100', 'mobile +1 555 0101', 'other +1 555 0102']
        );
        assert.strictEqual(created.addresses[0].city, 'Springfield');
        assert.deepStrictEqual(created.birthdays[0].date, { month: 5, day: 17 });
        assert.deepStrictEqual(created.clientData, [{ key: 'emailengine', value: '{"a":1}' }]);
        assert.deepStrictEqual(
            created.memberships.map((entry: any) => entry.contactGroupMembership.contactGroupId),
            ['myContacts', friendsId]
        );
        assert.strictEqual(created.photos[0].default, true);
        assert.strictEqual((await api('/v1/people/' + id)).status, 400);
        assert.strictEqual((await api('/v1/people/' + id + '?personFields=names,secrets')).status, 400);

        const group = (await api(`/v1/contactGroups/${friendsId}?maxMembers=10`)).body;
        assert.deepStrictEqual(group.memberResourceNames, [created.resourceName]);

        // an update names its fields and carries the current etag
        assert.strictEqual(
            (await api(`/v1/people/${id}:updateContact?updatePersonFields=names`, { method: 'PATCH', body: { names: [{ givenName: 'X' }], etag: '"1"x' } }))
                .status,
            400
        );
        const updated = (
            await api(`/v1/people/${id}:updateContact?updatePersonFields=organizations&personFields=${FIELDS}`, {
                method: 'PATCH',
                body: { etag: created.etag, organizations: [{ name: 'Globex' }], names: [{ givenName: 'Ignored' }] }
            })
        ).body;
        assert.strictEqual(updated.organizations[0].name, 'Globex');
        assert.strictEqual(updated.names[0].givenName, 'Carol');

        const batch = (await api(`/v1/people:batchGet?resourceNames=${created.resourceName}&resourceNames=people/nobody&personFields=names`)).body.responses;
        assert.deepStrictEqual(
            batch.map((entry: any) => entry.httpStatusCode),
            [200, 404]
        );
        assert.deepStrictEqual(
            (await api('/v1/people:searchContacts?query=car&readMask=names&pageSize=30')).body.results.map((entry: any) => entry.person.resourceName),
            [created.resourceName]
        );
        assert.deepStrictEqual((await api('/v1/people:searchContacts?query=zzz&readMask=names')).body.results, []);

        // deleting the group keeps the contact, without the label
        assert.strictEqual((await api(`/v1/contactGroups/${friendsId}`, { method: 'DELETE' })).status, 200);
        const kept = (await api(`/v1/people/${id}?personFields=memberships`)).body;
        assert.deepStrictEqual(
            kept.memberships.map((entry: any) => entry.contactGroupMembership.contactGroupId),
            ['myContacts']
        );
        // a group created elsewhere (a Graph folder) files its contacts: deleting it with deleteContacts removes them
        const control = ctx.server.control.account('alice@example.com');
        const folder = control.pimCreateCollection('addressbook', 'Folder') as { id: string };
        const filed = control.pimCreateItem(folder.id, { displayName: 'Dave' }) as { id: string };
        assert.strictEqual((await api(`/v1/contactGroups/${folder.id}?deleteContacts=true`, { method: 'DELETE' })).status, 200);
        assert.strictEqual((await api(`/v1/people/${filed.id}?personFields=names`)).status, 404);
        assert.strictEqual((await api('/v1/contactGroups/myContacts', { method: 'DELETE' })).status, 400);
        assert.strictEqual((await api(`/v1/people/${id}:deleteContact`, { method: 'DELETE' })).status, 200);
        assert.strictEqual((await api(`/v1/people/${id}?personFields=names`)).status, 404);
    });

    it('lists connections with a sync token, reports a deleted contact, and refuses an expired token', async () => {
        cached = null;
        for (const name of ['Erin', 'Frank']) {
            await api('/v1/people:createContact?personFields=names', { body: { names: [{ givenName: name }] } });
        }
        let page = (await api(`/v1/people/me/connections?personFields=names&pageSize=1&requestSyncToken=true`)).body;
        assert.strictEqual(page.connections.length, 1);
        assert.strictEqual(page.nextSyncToken, undefined);
        page = (await api(`/v1/people/me/connections?personFields=names&pageSize=1&requestSyncToken=true&pageToken=${page.nextPageToken}`)).body;
        const syncToken = page.nextSyncToken;
        assert.ok(syncToken);
        const all = (await api('/v1/people/me/connections?personFields=names&pageSize=1000')).body.connections;
        await api(`/v1/${all[0].resourceName}:deleteContact`, { method: 'DELETE' });
        const changes = (await api(`/v1/people/me/connections?personFields=names&syncToken=${syncToken}`)).body;
        assert.deepStrictEqual(changes.connections, [
            { resourceName: all[0].resourceName, etag: '"0"', metadata: { sources: [{ type: 'CONTACT', id: all[0].resourceName.slice(7) }], deleted: true } }
        ]);
        assert.ok(changes.nextSyncToken);
        const expired = await api(`/v1/people/me/connections?personFields=names&syncToken=garbage`);
        assert.strictEqual(expired.status, 400);
        assert.strictEqual(expired.body.error.status, 'FAILED_PRECONDITION');
    });

    it('stores a photo and serves it at its own URL', async () => {
        cached = null;
        const created = (await api('/v1/people:createContact?personFields=names', { body: { names: [{ givenName: 'Gina' }] } })).body;
        const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
        assert.strictEqual((await api(`/v1/${created.resourceName}:updateContactPhoto`, { method: 'PATCH', body: { photoBytes: 'aGVsbG8=' } })).status, 400);
        const photos = (await api(`/v1/${created.resourceName}:updateContactPhoto`, { method: 'PATCH', body: { photoBytes: jpeg.toString('base64') } })).body
            .person.photos;
        assert.strictEqual(photos[0].default, undefined);
        const photo = await fetch(photos[0].url);
        assert.strictEqual(photo.headers.get('content-type'), 'image/jpeg');
        assert.deepStrictEqual(Buffer.from(await photo.arrayBuffer()), jpeg);
        assert.strictEqual((await fetch(ctx.issuer + '/people-photos/unknown')).status, 404);
        assert.strictEqual((await fetch(ctx.issuer + '/people-photos/default')).headers.get('content-type'), 'image/png');
        assert.strictEqual((await api(`/v1/${created.resourceName}:deleteContactPhoto`, { method: 'DELETE' })).status, 200);
        assert.strictEqual((await api(`/v1/${created.resourceName}?personFields=photos`)).body.photos[0].default, true);
    });

    it('keeps task lists and tasks, and syncs them by updatedMin with deletions', async () => {
        cached = null;
        const lists = (await api('/tasks/v1/users/@me/lists?maxResults=100')).body.items;
        assert.strictEqual(lists.length, 1);
        assert.strictEqual((await api('/tasks/v1/users/@me/lists/@default')).body.id, lists[0].id);
        const list = (await api('/tasks/v1/users/@me/lists', { body: { title: 'Errands' } })).body;
        assert.strictEqual(list.title, 'Errands');
        assert.strictEqual((await api('/tasks/v1/users/@me/lists', { body: {} })).status, 400);

        const task = (await api(`/tasks/v1/lists/${list.id}/tasks`, { body: { title: 'Buy milk', notes: '2 litres', due: '2024-08-01T15:30:00.000Z' } })).body;
        assert.strictEqual(task.status, 'needsAction');
        // Google keeps the date of a due time only
        assert.strictEqual(task.due, '2024-08-01T00:00:00.000Z');
        assert.strictEqual((await api(`/tasks/v1/lists/${list.id}/tasks`, { body: { title: 'x', status: 'cancelled' } })).status, 400);
        assert.strictEqual((await api(`/tasks/v1/lists/${list.id}/tasks`, { body: { title: 'x', priority: 'high' } })).status, 400);

        const since = new Date(Date.now() - 1000).toISOString();
        const done = (await api(`/tasks/v1/lists/${list.id}/tasks/${task.id}`, { method: 'PATCH', body: { status: 'completed' } })).body;
        assert.strictEqual(done.status, 'completed');
        assert.ok(done.completed);
        const other = (await api(`/tasks/v1/lists/${list.id}/tasks`, { body: { title: 'Post a letter' } })).body;
        assert.strictEqual((await api(`/tasks/v1/lists/${list.id}/tasks/${other.id}`, { method: 'DELETE' })).status, 204);
        const changes = (await api(`/tasks/v1/lists/${list.id}/tasks?showCompleted=true&showHidden=true&showDeleted=true&maxResults=100&updatedMin=${since}`))
            .body.items;
        assert.deepStrictEqual(
            changes.map((item: any) => `${item.title || item.id} ${item.deleted ? 'deleted' : item.status}`).sort(),
            [`${other.id} deleted`, 'Buy milk completed'].sort()
        );
        assert.deepStrictEqual((await api(`/tasks/v1/lists/${list.id}/tasks?showCompleted=false`)).body.items, []);
        assert.strictEqual((await api(`/tasks/v1/lists/${lists[0].id}/tasks/${task.id}`)).status, 404);
        assert.strictEqual((await api(`/tasks/v1/users/@me/lists/${list.id}`, { method: 'PATCH', body: { title: 'Shopping' } })).body.title, 'Shopping');
        assert.strictEqual((await api('/tasks/v1/users/@me/lists/@default', { method: 'DELETE' })).status, 400);
        assert.strictEqual((await api(`/tasks/v1/users/@me/lists/${list.id}`, { method: 'DELETE' })).status, 204);
        assert.strictEqual((await api(`/tasks/v1/lists/${list.id}/tasks`)).status, 404);
    });
});
