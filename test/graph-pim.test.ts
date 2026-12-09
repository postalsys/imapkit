// Microsoft Graph calendars, contacts and To Do on the OAuth provider (src/graph/pim.ts over src/pim/store.ts, the
// `oauth.microsoft` option): read and changed the way Graph does it, authorized by the Calendars, Contacts and Tasks
// scopes, with changes made as the provider through the control API showing up in delta.

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { setupOAuth, signIn } from './helpers/oauth.js';

const ALL = ['Calendars.ReadWrite', 'Contacts.ReadWrite', 'Tasks.ReadWrite'].map(scope => 'https://graph.microsoft.com/' + scope).join(' ');
const PREFER = 'outlook.timezone="UTC", outlook.body-content-type="text"';

describe('Microsoft Graph calendars, contacts and To Do', () => {
    const ctx = setupOAuth(() => ({
        oauth: { microsoft: true },
        users: { 'alice@example.com': { password: 'pw' }, 'bob@example.com': { password: 'pw' } }
    }));

    const accessToken = async (scope = `openid offline_access ${ALL}`, user = 'alice@example.com') =>
        (await signIn(ctx, { scope, login_hint: user })).access_token as string;

    let cached: string | null = null;
    const graph = async (path: string, init: { method?: string; body?: unknown; token?: string; prefer?: string; raw?: Buffer; type?: string } = {}) => {
        const headers: Record<string, string> = { Prefer: init.prefer || PREFER };
        const bearer = init.token === undefined ? (cached ??= await accessToken()) : init.token;
        if (bearer) {
            headers.Authorization = 'Bearer ' + bearer;
        }
        if (init.body !== undefined || init.raw) {
            headers['Content-Type'] = init.type || 'application/json';
        }
        const res = await fetch(ctx.issuer + path, {
            method: init.method || (init.body !== undefined || init.raw ? 'POST' : 'GET'),
            headers,
            ...(init.raw ? { body: new Uint8Array(init.raw) } : init.body !== undefined ? { body: JSON.stringify(init.body) } : {})
        });
        const type = res.headers.get('content-type') || '';
        if (type.startsWith('image/')) {
            return { status: res.status, body: Buffer.from(await res.arrayBuffer()), type };
        }
        const text = await res.text();
        return { status: res.status, body: text && type.includes('json') ? JSON.parse(text) : text, type };
    };
    const relative = (link: string) => link.replace('https://graph.microsoft.com', '');

    const event = (subject: string, start: string, end: string, extra: Record<string, unknown> = {}) => ({
        subject,
        body: { contentType: 'text', content: subject + ' notes' },
        start: { dateTime: start, timeZone: 'UTC' },
        end: { dateTime: end, timeZone: 'UTC' },
        ...extra
    });

    it('needs a Calendars, Contacts or Tasks scope for the user itself, and refuses writes on a read scope', async () => {
        cached = null;
        assert.strictEqual((await graph('/v1.0/me/calendars', { token: '' })).status, 401);
        const mailOnly = await accessToken('openid https://graph.microsoft.com/Mail.Read');
        assert.strictEqual((await graph('/v1.0/me/calendars', { token: mailOnly })).status, 403);
        assert.strictEqual((await graph('/v1.0/users/bob@example.com/calendars')).status, 403);
        assert.strictEqual((await graph('/v1.0/users/alice@example.com/calendars')).status, 200);

        const readOnly = await accessToken('openid https://graph.microsoft.com/Calendars.Read');
        assert.strictEqual((await graph('/v1.0/me/calendars', { token: readOnly })).status, 200);
        assert.strictEqual((await graph('/v1.0/me/calendars', { token: readOnly, body: { name: 'Nope' } })).status, 403);
        // a calendar scope reaches no contacts
        assert.strictEqual((await graph('/v1.0/me/contactFolders', { token: readOnly })).status, 403);
        assert.strictEqual((await graph('/v1.0/me/todo/lists', { token: readOnly })).status, 403);
    });

    it('lists, creates, renames and deletes calendars, and keeps the default one', async () => {
        cached = null;
        const list = (await graph('/v1.0/me/calendars?$top=100')).body.value;
        assert.strictEqual(list.length, 1);
        assert.strictEqual(list[0].isDefaultCalendar, true);
        assert.strictEqual(list[0].name, 'Calendar');

        const created = await graph('/v1.0/me/calendars', { body: { name: 'Work' } });
        assert.strictEqual(created.status, 201);
        assert.strictEqual((await graph('/v1.0/me/calendars', { body: { name: 'Work' } })).status, 409);
        assert.strictEqual((await graph('/v1.0/me/calendars', { body: { name: 'X', nope: 1 } })).status, 400);
        const renamed = await graph('/v1.0/me/calendars/' + created.body.id, { method: 'PATCH', body: { name: 'Office' } });
        assert.strictEqual(renamed.body.name, 'Office');
        assert.notStrictEqual(renamed.body.changeKey, created.body.changeKey);
        assert.strictEqual((await graph('/v1.0/me/calendars/' + list[0].id, { method: 'DELETE' })).status, 400);
        assert.strictEqual((await graph('/v1.0/me/calendars/' + created.body.id, { method: 'DELETE' })).status, 204);
        assert.strictEqual((await graph('/v1.0/me/calendars/' + created.body.id)).status, 404);
        assert.strictEqual((await graph('/v1.0/me/calendar')).body.isDefaultCalendar, true);
    });

    it('creates, reads, changes and deletes events, in UTC from any zone, with metadata properties', async () => {
        cached = null;
        const calendar = (await graph('/v1.0/me/calendar')).body.id;
        const property = 'String {00020329-0000-0000-C000-000000000046} Name EmailEngineMetadata';
        const created = await graph(`/v1.0/me/calendars/${calendar}/events`, {
            body: {
                ...event('Planning', '2024-03-01T10:00:00', '2024-03-01T11:00:00'),
                start: { dateTime: '2024-03-01T10:00:00', timeZone: 'Europe/Tallinn' },
                end: { dateTime: '2024-03-01T11:00:00', timeZone: 'Europe/Tallinn' },
                attendees: [{ emailAddress: { address: 'Bob@Example.com', name: 'Bob' }, type: 'required' }],
                singleValueExtendedProperties: [{ id: property, value: '{"a":1}' }],
                transactionId: 'tx-1'
            }
        });
        assert.strictEqual(created.status, 201);
        const id = created.body.id;
        // Tallinn is UTC+2 in March
        assert.deepStrictEqual(created.body.start, { dateTime: '2024-03-01T08:00:00.0000000', timeZone: 'UTC' });
        assert.strictEqual(created.body.originalStartTimeZone, 'Europe/Tallinn');
        assert.strictEqual(created.body.isOrganizer, true);
        assert.strictEqual(created.body.responseStatus.response, 'organizer');
        assert.strictEqual(created.body.attendees[0].emailAddress.address, 'bob@example.com');
        assert.strictEqual(created.body.type, 'singleInstance');
        assert.ok(created.body.iCalUId);

        // a retried create answers the event the first one made
        const retried = await graph(`/v1.0/me/calendars/${calendar}/events`, {
            body: { ...event('Planning', '2024-03-01T10:00:00', '2024-03-01T11:00:00'), transactionId: 'tx-1' }
        });
        assert.strictEqual(retried.body.id, id);

        const expanded = await graph(`/v1.0/me/events/${id}?$expand=${encodeURIComponent(`singleValueExtendedProperties($filter=id eq '${property}')`)}`);
        assert.deepStrictEqual(expanded.body.singleValueExtendedProperties, [{ id: property, value: '{"a":1}' }]);
        assert.strictEqual((await graph(`/v1.0/me/events/${id}?$expand=attachments`)).status, 400);
        assert.strictEqual((await graph(`/v1.0/me/events/${id}?$nope=1`)).status, 400);

        const changed = await graph('/v1.0/me/events/' + id, { method: 'PATCH', body: { subject: 'Planning 2', showAs: 'tentative', isReminderOn: true } });
        assert.strictEqual(changed.body.subject, 'Planning 2');
        assert.strictEqual(changed.body.showAs, 'tentative');
        assert.strictEqual(changed.body.isReminderOn, true);
        assert.notStrictEqual(changed.body.changeKey, created.body.changeKey);
        assert.strictEqual((await graph('/v1.0/me/events/' + id, { method: 'PATCH', body: { colour: 'red' } })).status, 400);
        assert.strictEqual((await graph('/v1.0/me/events/' + id, { method: 'PATCH', body: { showAs: 'maybe' } })).status, 400);
        assert.strictEqual(
            (await graph('/v1.0/me/events/' + id, { method: 'PATCH', body: { end: { dateTime: '2024-01-01T00:00:00', timeZone: 'UTC' } } })).status,
            400
        );
        assert.strictEqual(
            (
                await graph(`/v1.0/me/calendars/${calendar}/events`, {
                    body: {
                        ...event('Bad zone', '2024-03-01T10:00:00', '2024-03-01T11:00:00'),
                        start: { dateTime: '2024-03-01T10:00:00', timeZone: 'Mars/Olympus' }
                    }
                })
            ).status,
            400
        );

        // the event of an iCalendar UID, with its calendar
        const uid = created.body.iCalUId;
        const found = await graph(`/v1.0/me/events?$filter=${encodeURIComponent(`iCalUId eq '${uid}'`)}&$select=id&$expand=calendar($select=id)&$top=1`);
        assert.deepStrictEqual(found.body.value, [{ id, calendar: { id: calendar } }]);
        assert.strictEqual((await graph(`/v1.0/me/events?$filter=${encodeURIComponent("subject eq 'x'")}`)).status, 400);

        assert.strictEqual((await graph('/v1.0/me/events/' + id, { method: 'DELETE' })).status, 204);
        assert.strictEqual((await graph('/v1.0/me/events/' + id)).status, 404);
    });

    it('answers invitations it does not organize, and cancels the ones it does', async () => {
        cached = null;
        const calendar = (await graph('/v1.0/me/calendar')).body.id;
        // an invitation another user sent, as the provider puts it in the calendar
        const invitation = ctx.server.control.account('alice@example.com').pimCreateItem(calendar, {
            title: 'Review',
            start: '2024-04-01T09:00:00.000Z',
            end: '2024-04-01T10:00:00.000Z',
            organizer: { address: 'bob@example.com', name: 'Bob' },
            response: 'notResponded',
            attendees: [{ address: 'alice@example.com', role: 'required', response: 'none' }]
        }) as { id: string };
        const read = (await graph('/v1.0/me/events/' + invitation.id)).body;
        assert.strictEqual(read.isOrganizer, false);
        assert.strictEqual(read.responseStatus.response, 'notResponded');
        assert.strictEqual((await graph(`/v1.0/me/events/${invitation.id}/tentativelyAccept`, { body: { comment: '', sendResponse: true } })).status, 202);
        assert.strictEqual((await graph('/v1.0/me/events/' + invitation.id)).body.responseStatus.response, 'tentativelyAccepted');
        assert.strictEqual((await graph(`/v1.0/me/events/${invitation.id}/cancel`, { body: { comment: 'no' } })).status, 400);

        const own = (await graph(`/v1.0/me/calendars/${calendar}/events`, { body: event('Mine', '2024-04-02T09:00:00', '2024-04-02T10:00:00') })).body;
        assert.strictEqual((await graph(`/v1.0/me/events/${own.id}/accept`, { body: { sendResponse: false } })).status, 400);
        assert.strictEqual((await graph(`/v1.0/me/events/${own.id}/cancel`, { body: { comment: 'Called off' } })).status, 202);
        assert.strictEqual((await graph('/v1.0/me/events/' + own.id)).status, 404);
        assert.strictEqual((await graph(`/v1.0/me/events/${invitation.id}/snooze`, { body: {} })).status, 400);
    });

    it('shows a calendar window with series expanded, paged', async () => {
        cached = null;
        const calendar = (await graph('/v1.0/me/calendars', { body: { name: 'View' } })).body.id;
        await graph(`/v1.0/me/calendars/${calendar}/events`, { body: event('Before', '2024-04-30T09:00:00', '2024-04-30T10:00:00') });
        await graph(`/v1.0/me/calendars/${calendar}/events`, { body: event('Inside', '2024-05-02T09:00:00', '2024-05-02T10:00:00') });
        await graph(`/v1.0/me/calendars/${calendar}/events`, {
            body: event('Standup', '2024-05-01T08:00:00', '2024-05-01T08:15:00', {
                recurrence: {
                    pattern: { type: 'weekly', interval: 1, daysOfWeek: ['monday', 'wednesday'] },
                    range: { type: 'numbered', startDate: '2024-05-01', numberOfOccurrences: 4 }
                }
            })
        });
        await graph(`/v1.0/me/calendars/${calendar}/events`, {
            body: event('Daily', '2024-05-01T12:00:00', '2024-05-01T12:30:00', {
                recurrence: { pattern: { type: 'daily', interval: 2 }, range: { type: 'endDate', startDate: '2024-05-01', endDate: '2024-05-05' } }
            })
        });
        await graph(`/v1.0/me/calendars/${calendar}/events`, {
            body: event('Rent', '2024-01-31T10:00:00', '2024-01-31T10:30:00', {
                recurrence: { pattern: { type: 'absoluteMonthly', interval: 1, dayOfMonth: 31 }, range: { type: 'noEnd', startDate: '2024-01-31' } }
            })
        });
        // the second Tuesday of every month
        await graph(`/v1.0/me/calendars/${calendar}/events`, {
            body: event('Board', '2024-04-09T15:00:00', '2024-04-09T16:00:00', {
                recurrence: {
                    pattern: { type: 'relativeMonthly', interval: 1, daysOfWeek: ['tuesday'], index: 'second' },
                    range: { type: 'noEnd', startDate: '2024-04-09' }
                }
            })
        });
        assert.strictEqual(
            (
                await graph(`/v1.0/me/calendars/${calendar}/events`, {
                    body: event('Odd', '2024-05-01T12:00:00', '2024-05-01T12:30:00', {
                        recurrence: { pattern: { type: 'hourly' }, range: { type: 'noEnd' } }
                    })
                })
            ).status,
            400
        );

        const window = 'startDateTime=2024-05-01T00:00:00Z&endDateTime=2024-06-01T00:00:00Z';
        const all: any[] = [];
        let next: string | null = `/v1.0/me/calendars/${calendar}/calendarView?${window}&$top=3`;
        while (next) {
            const result: any = (await graph(next)).body;
            all.push(...result.value);
            next = result['@odata.nextLink'] ? relative(result['@odata.nextLink']) : null;
        }
        const subjects = all.map(item => `${item.subject} ${item.start.dateTime.slice(0, 10)}`);
        assert.deepStrictEqual(subjects, [
            'Standup 2024-05-01',
            'Daily 2024-05-01',
            'Inside 2024-05-02',
            'Daily 2024-05-03',
            'Daily 2024-05-05',
            'Standup 2024-05-06',
            'Standup 2024-05-08',
            'Standup 2024-05-13',
            'Board 2024-05-14',
            'Rent 2024-05-31'
        ]);
        const occurrence = all.find(item => item.subject === 'Standup');
        assert.strictEqual(occurrence.type, 'occurrence');
        assert.ok(occurrence.seriesMasterId);
        const master = (await graph('/v1.0/me/events/' + occurrence.seriesMasterId)).body;
        assert.strictEqual(master.type, 'seriesMaster');
        // stored as RRULE lines, read back as the pattern it was written with
        assert.deepStrictEqual(master.recurrence.pattern.daysOfWeek, ['monday', 'wednesday']);
        assert.strictEqual(master.recurrence.pattern.type, 'weekly');
        assert.deepStrictEqual(
            { type: master.recurrence.range.type, numberOfOccurrences: master.recurrence.range.numberOfOccurrences },
            { type: 'numbered', numberOfOccurrences: 4 }
        );
        const board = all.find(item => item.subject === 'Board');
        const boardMaster = (await graph('/v1.0/me/events/' + board.seriesMasterId)).body.recurrence.pattern;
        assert.deepStrictEqual(
            { type: boardMaster.type, index: boardMaster.index, daysOfWeek: boardMaster.daysOfWeek },
            { type: 'relativeMonthly', index: 'second', daysOfWeek: ['tuesday'] }
        );
        const stored = ctx.server.control.account('alice@example.com').pimItems(calendar) as { id: string; data: { recurrence: string[] } }[];
        assert.deepStrictEqual(stored.find(item => item.id === board.seriesMasterId)?.data.recurrence, ['RRULE:FREQ=MONTHLY;BYDAY=2TU']);
        assert.strictEqual((await graph(`/v1.0/me/calendars/${calendar}/calendarView`)).status, 400);
        assert.strictEqual((await graph(`/v1.0/me/calendars/${calendar}/calendarView?${window}&$top=0`)).status, 400);
        // a series repeats on the wall clock of its zone: 09:00 in Tallinn, across the change to summer time
        const zoned = (
            await graph(`/v1.0/me/calendars/${calendar}/events`, {
                body: {
                    subject: 'Zoned',
                    start: { dateTime: '2024-03-24T09:00:00', timeZone: 'Europe/Tallinn' },
                    end: { dateTime: '2024-03-24T09:30:00', timeZone: 'Europe/Tallinn' },
                    recurrence: {
                        pattern: { type: 'weekly', interval: 1, daysOfWeek: ['sunday'] },
                        range: { type: 'endDate', startDate: '2024-03-24', endDate: '2024-04-07' }
                    }
                }
            })
        ).body;
        assert.strictEqual(zoned.recurrence.range.recurrenceTimeZone, 'Europe/Tallinn');
        assert.strictEqual(zoned.recurrence.range.startDate, '2024-03-24');
        assert.strictEqual(zoned.recurrence.range.endDate, '2024-04-07');
        const spring = (
            await graph(`/v1.0/me/calendars/${calendar}/calendarView?startDateTime=2024-03-20T00:00:00Z&endDateTime=2024-04-10T00:00:00Z`)
        ).body.value.filter((item: any) => item.subject === 'Zoned');
        assert.deepStrictEqual(
            spring.map((item: any) => item.start.dateTime.slice(0, 16)),
            ['2024-03-24T07:00', '2024-03-31T06:00', '2024-04-07T06:00']
        );
        // a window far off, or one ending before it starts, is refused
        assert.strictEqual(
            (await graph(`/v1.0/me/calendars/${calendar}/calendarView?startDateTime=%2B275760-09-12T00:00:00Z&endDateTime=%2B275760-09-13T00:00:00Z`)).status,
            400
        );
        assert.strictEqual(
            (await graph(`/v1.0/me/calendars/${calendar}/calendarView?startDateTime=2024-07-02T00:00:00Z&endDateTime=2024-07-01T00:00:00Z`)).status,
            400
        );
        assert.strictEqual((await graph(`/v1.0/me/calendars/${calendar}/events?$top=2`)).body.value.length, 2);
    });

    it('follows a calendarView delta through pages, changes, deletions and an expired token', async () => {
        cached = null;
        const calendar = (await graph('/v1.0/me/calendars', { body: { name: 'Delta' } })).body.id;
        for (const day of ['01', '02', '03']) {
            await graph(`/v1.0/me/calendars/${calendar}/events`, { body: event('Day ' + day, `2024-06-${day}T09:00:00`, `2024-06-${day}T10:00:00`) });
        }
        const prefer = PREFER + ', odata.maxpagesize=2';
        let result = (
            await graph(`/v1.0/me/calendars/${calendar}/calendarView/delta?startDateTime=2024-06-01T00:00:00Z&endDateTime=2024-07-01T00:00:00Z`, { prefer })
        ).body;
        assert.strictEqual(result.value.length, 2);
        result = (await graph(relative(result['@odata.nextLink']), { prefer })).body;
        assert.strictEqual(result.value.length, 1);
        const deltaLink = relative(result['@odata.deltaLink']);
        assert.deepStrictEqual((await graph(deltaLink)).body.value, []);

        const events = (await graph(`/v1.0/me/calendars/${calendar}/events`)).body.value;
        const control = ctx.server.control.account('alice@example.com');
        control.pimUpdateItem(events[0].id, { title: 'Moved by the provider' });
        control.pimDeleteItem(events[1].id);
        // moved out of the window: reported as removed
        control.pimUpdateItem(events[2].id, { start: '2025-01-01T09:00:00.000Z', end: '2025-01-01T10:00:00.000Z' });
        const changes = (await graph(deltaLink)).body;
        const byId = Object.fromEntries(changes.value.map((item: any) => [item.id, item]));
        assert.strictEqual(byId[events[0].id].subject, 'Moved by the provider');
        assert.deepStrictEqual(byId[events[1].id]['@removed'], { reason: 'deleted' });
        assert.deepStrictEqual(byId[events[2].id]['@removed'], { reason: 'deleted' });
        assert.ok(changes['@odata.deltaLink']);

        assert.strictEqual((await graph(`/v1.0/me/calendars/${calendar}/calendarView/delta?$deltatoken=garbage`)).status, 400);
        const ahead = Buffer.from(
            JSON.stringify({ kind: 'delta', state: { collection: calendar, seq: 999999, from: '2024-06-01T00:00:00.000Z', to: '2024-07-01T00:00:00.000Z' } })
        ).toString('base64url');
        const expired = await graph(`/v1.0/me/calendars/${calendar}/calendarView/delta?$deltatoken=${ahead}`);
        assert.strictEqual(expired.status, 410);
        assert.strictEqual(expired.body.error.code, 'SyncStateNotFound');
    });

    it('reports free and busy time of the users it knows', async () => {
        cached = null;
        const calendar = (await graph('/v1.0/me/calendar')).body.id;
        await graph(`/v1.0/me/calendars/${calendar}/events`, { body: event('Busy', '2024-07-01T09:00:00', '2024-07-01T10:00:00') });
        await graph(`/v1.0/me/calendars/${calendar}/events`, { body: event('Free', '2024-07-01T10:00:00', '2024-07-01T11:00:00', { showAs: 'free' }) });
        await graph(`/v1.0/me/calendars/${calendar}/events`, { body: event('Maybe', '2024-07-01T11:00:00', '2024-07-01T11:30:00', { showAs: 'tentative' }) });
        const result = await graph('/v1.0/me/calendar/getSchedule', {
            body: {
                schedules: ['alice@example.com', 'bob@example.com', 'nobody@example.com'],
                startTime: { dateTime: '2024-07-01T09:00:00', timeZone: 'UTC' },
                endTime: { dateTime: '2024-07-01T12:00:00', timeZone: 'UTC' },
                availabilityViewInterval: 30
            }
        });
        assert.strictEqual(result.status, 200);
        const [alice, bob, nobody] = result.body.value;
        assert.strictEqual(alice.availabilityView, '220010');
        assert.deepStrictEqual(
            alice.scheduleItems.map((item: any) => item.status),
            ['busy', 'tentative']
        );
        assert.strictEqual(bob.availabilityView, '000000');
        assert.strictEqual(nobody.error.responseCode, 'ErrorMailRecipientNotFound');
        assert.strictEqual((await graph('/v1.0/me/calendar/getSchedule', { body: { schedules: [] } })).status, 400);
        assert.strictEqual(
            (
                await graph('/v1.0/me/calendar/getSchedule', {
                    body: {
                        schedules: ['alice@example.com'],
                        startTime: { dateTime: '2024-07-01T09:00:00', timeZone: 'UTC' },
                        endTime: { dateTime: '2024-07-01T12:00:00', timeZone: 'UTC' },
                        availabilityViewInterval: 1
                    }
                })
            ).status,
            400
        );
    });

    it('keeps contacts in folders, with the root folder by name, search, photos and delta', async () => {
        cached = null;
        const root = (await graph('/v1.0/me/contactFolders/contacts')).body;
        assert.strictEqual(root.displayName, 'Contacts');
        assert.strictEqual(root.parentFolderId, null);
        assert.deepStrictEqual((await graph('/v1.0/me/contactFolders')).body.value, []);
        const folder = (await graph('/v1.0/me/contactFolders', { body: { displayName: 'Friends' } })).body;
        assert.strictEqual(folder.parentFolderId, root.id);
        assert.strictEqual((await graph('/v1.0/me/contactFolders')).body.value.length, 1);

        const deltaStart = (await graph(`/v1.0/me/contactFolders/${folder.id}/contacts/delta`)).body;
        assert.deepStrictEqual(deltaStart.value, []);
        const deltaLink = relative(deltaStart['@odata.deltaLink']);

        const created = await graph(`/v1.0/me/contactFolders/${folder.id}/contacts`, {
            body: {
                givenName: 'Carol',
                surname: 'Smith',
                displayName: 'Carol Smith',
                emailAddresses: [{ address: 'carol@example.com', name: 'Carol' }],
                businessPhones: ['+1 555 0100'],
                mobilePhone: '+1 555 0101',
                homeAddress: { street: '1 Main St', city: 'Springfield' },
                birthday: '1990-05-17T00:00:00Z'
            }
        });
        assert.strictEqual(created.status, 201);
        assert.strictEqual(created.body.parentFolderId, folder.id);
        assert.strictEqual(created.body.homeAddress.city, 'Springfield');
        assert.strictEqual((await graph(`/v1.0/me/contactFolders/${folder.id}/contacts`, { body: { nickname: 'x' } })).status, 400);
        assert.strictEqual(
            (
                await graph(`/v1.0/me/contactFolders/${folder.id}/contacts`, {
                    body: { emailAddresses: [1, 2, 3, 4].map(n => ({ address: `a${n}@example.com` })) }
                })
            ).status,
            400
        );

        const search = await graph(`/v1.0/me/contacts?$filter=${encodeURIComponent("startswith(displayName,'car') or startswith(surname,'zzz')")}`);
        assert.deepStrictEqual(
            search.body.value.map((item: any) => item.id),
            [created.body.id]
        );
        assert.strictEqual((await graph(`/v1.0/me/contacts?$filter=${encodeURIComponent("contains(displayName,'a')")}`)).status, 400);

        const changed = await graph('/v1.0/me/contacts/' + created.body.id, { method: 'PATCH', body: { jobTitle: 'Engineer', mobilePhone: null } });
        assert.strictEqual(changed.body.jobTitle, 'Engineer');
        assert.strictEqual(changed.body.mobilePhone, null);

        const photo = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
        assert.strictEqual((await graph(`/v1.0/me/contacts/${created.body.id}/photo/$value`)).status, 404);
        assert.strictEqual((await graph(`/v1.0/me/contacts/${created.body.id}/photo/$value`, { method: 'PUT', raw: photo, type: 'image/jpeg' })).status, 200);
        const read = await graph(`/v1.0/me/contacts/${created.body.id}/photo/$value`);
        assert.deepStrictEqual(read.body, photo);
        assert.strictEqual(read.type, 'image/jpeg');
        assert.strictEqual((await graph(`/v1.0/me/contacts/${created.body.id}/photo/$value`, { method: 'PUT', raw: photo, type: 'text/plain' })).status, 400);

        const other = (await graph(`/v1.0/me/contactFolders/${folder.id}/contacts`, { body: { displayName: 'Dave' } })).body;
        assert.strictEqual((await graph('/v1.0/me/contacts/' + other.id, { method: 'DELETE' })).status, 204);
        const changes = (await graph(deltaLink)).body.value;
        assert.deepStrictEqual(
            changes.map((item: any) => (item['@removed'] ? 'removed ' : 'changed ') + item.id).sort(),
            [`changed ${created.body.id}`, `removed ${other.id}`].sort()
        );

        assert.strictEqual(
            (await graph('/v1.0/me/contactFolders/' + folder.id, { method: 'PATCH', body: { displayName: 'Family' } })).body.displayName,
            'Family'
        );
        assert.strictEqual((await graph('/v1.0/me/contactFolders/' + root.id, { method: 'DELETE' })).status, 400);
        assert.strictEqual((await graph('/v1.0/me/contactFolders/' + folder.id, { method: 'DELETE' })).status, 204);
        assert.strictEqual((await graph('/v1.0/me/contacts/' + created.body.id)).status, 404);
        // a contact without a folder goes to the root
        assert.strictEqual((await graph('/v1.0/me/contacts', { body: { displayName: 'Erin' } })).body.parentFolderId, root.id);
    });

    it('keeps To Do lists and tasks, with completion times and delta', async () => {
        cached = null;
        const lists = (await graph('/v1.0/me/todo/lists')).body.value;
        assert.strictEqual(lists.length, 1);
        assert.strictEqual(lists[0].wellknownListName, 'defaultList');
        const list = (await graph('/v1.0/me/todo/lists', { body: { displayName: 'Errands' } })).body;
        assert.strictEqual(list.wellknownListName, 'none');

        const deltaLink = relative((await graph(`/v1.0/me/todo/lists/${list.id}/tasks/delta`)).body['@odata.deltaLink']);
        const task = await graph(`/v1.0/me/todo/lists/${list.id}/tasks`, {
            body: {
                title: 'Buy milk',
                body: { content: '2 litres', contentType: 'text' },
                importance: 'high',
                dueDateTime: { dateTime: '2024-08-01T00:00:00', timeZone: 'UTC' }
            }
        });
        assert.strictEqual(task.status, 201);
        assert.strictEqual(task.body.status, 'notStarted');
        assert.strictEqual(task.body.dueDateTime.dateTime, '2024-08-01T00:00:00.0000000');
        assert.strictEqual((await graph(`/v1.0/me/todo/lists/${list.id}/tasks`, { body: { body: { content: 'no title' } } })).status, 400);
        assert.strictEqual((await graph(`/v1.0/me/todo/lists/${list.id}/tasks`, { body: { title: 'x', status: 'cancelled' } })).status, 400);

        const done = await graph(`/v1.0/me/todo/lists/${list.id}/tasks/${task.body.id}`, { method: 'PATCH', body: { status: 'completed' } });
        assert.strictEqual(done.body.status, 'completed');
        assert.ok(done.body.completedDateTime);
        const changes = (await graph(deltaLink)).body.value;
        assert.deepStrictEqual(
            changes.map((item: any) => item.status),
            ['completed']
        );
        // a task is reached through its own list only
        assert.strictEqual((await graph(`/v1.0/me/todo/lists/${lists[0].id}/tasks/${task.body.id}`)).status, 404);
        assert.strictEqual((await graph(`/v1.0/me/todo/lists/${list.id}/tasks/${task.body.id}`, { method: 'DELETE' })).status, 204);
        assert.strictEqual(
            (await graph(`/v1.0/me/todo/lists/${list.id}`, { method: 'PATCH', body: { displayName: 'Shopping' } })).body.displayName,
            'Shopping'
        );
        assert.strictEqual((await graph(`/v1.0/me/todo/lists/${list.id}`, { method: 'DELETE' })).status, 204);
        assert.strictEqual((await graph(`/v1.0/me/todo/lists/${lists[0].id}`, { method: 'DELETE' })).status, 400);
        assert.strictEqual((await graph('/v1.0/me/todo/folders')).status, 400);
    });

    it('keeps a crafted skip token inside the collection and scope of its route', async () => {
        cached = null;
        const calendar = (await graph('/v1.0/me/calendar')).body.id;
        const secret = (await graph(`/v1.0/me/calendars/${calendar}/events`, { body: event('Secret', '2024-10-01T09:00:00', '2024-10-01T10:00:00') })).body;
        const contactsOnly = await accessToken('openid https://graph.microsoft.com/Contacts.Read');
        const root = (await graph('/v1.0/me/contactFolders/contacts', { token: contactsOnly })).body.id;
        const craft = (collection: string) =>
            Buffer.from(JSON.stringify({ kind: 'skip', items: [secret.id], offset: 0, state: { collection, seq: 0 } })).toString('base64url');
        // a token naming another collection than the path is refused
        assert.strictEqual((await graph(`/v1.0/me/contactFolders/${root}/contacts/delta?$skiptoken=${craft(calendar)}`, { token: contactsOnly })).status, 400);
        // naming the path's collection, the event it lists is not shown
        const leaked = await graph(`/v1.0/me/contactFolders/${root}/contacts/delta?$skiptoken=${craft(root)}`, { token: contactsOnly });
        assert.deepStrictEqual(leaked.body.value, [{ id: secret.id, '@removed': { reason: 'deleted' } }]);
        const bad = Buffer.from(JSON.stringify({ kind: 'skip', items: [{}], offset: 0, state: { collection: root, seq: 0 } })).toString('base64url');
        assert.strictEqual((await graph(`/v1.0/me/contactFolders/${root}/contacts/delta?$skiptoken=${bad}`, { token: contactsOnly })).status, 400);
    });

    it('answers an address asked for twice in getSchedule once, and serves calendars inside $batch', async () => {
        cached = null;
        const schedule = await graph('/v1.0/me/calendar/getSchedule', {
            body: {
                schedules: Array.from({ length: 100 }, () => 'alice@example.com'),
                startTime: { dateTime: '2024-07-01T00:00:00', timeZone: 'UTC' },
                endTime: { dateTime: '2024-08-31T00:00:00', timeZone: 'UTC' },
                availabilityViewInterval: 5
            }
        });
        assert.strictEqual(schedule.status, 200);
        assert.strictEqual(schedule.body.value.length, 100);
        assert.strictEqual(schedule.body.value[99].availabilityView, schedule.body.value[0].availabilityView);

        const batch = await graph('/v1.0/$batch', {
            body: {
                requests: [
                    { id: '1', method: 'GET', url: '/me/calendars' },
                    { id: '2', method: 'GET', url: '/me/todo/lists' }
                ]
            }
        });
        assert.deepStrictEqual(
            batch.body.responses.map((entry: any) => entry.status),
            [200, 200]
        );
        assert.ok(batch.body.responses[0].body.value.length >= 1);
    });

    it('lets a test change data as the provider through the control API and REST', async () => {
        cached = null;
        const control = ctx.server.control.account('alice@example.com');
        const calendars = control.pimCollections('calendar') as { id: string }[];
        assert.strictEqual(calendars.length, 1);
        const work = control.pimCreateCollection('calendar', 'Provider made') as { id: string };
        const item = control.pimCreateItem(work.id, { title: 'Seeded', start: '2024-09-01T09:00:00.000Z', end: '2024-09-01T10:00:00.000Z' }) as { id: string };
        assert.strictEqual((await graph('/v1.0/me/events/' + item.id)).body.subject, 'Seeded');
        assert.strictEqual((control.pimItems(work.id) as unknown[]).length, 1);
        assert.throws(() => control.pimCollections('notes'), /kind is/);
        assert.throws(() => control.pimCreateItem(work.id, 'text'), /data is an object/);
        assert.throws(() => control.pimCreateCollection('calendar', ''), /non-empty/);
        assert.strictEqual((control.pimDeleteItem(item.id) as { deleted: boolean }).deleted, true);
        assert.throws(() => control.pimDeleteItem(item.id), /not found/);
    });
});
