// Google Calendar v3 on the OAuth provider (src/google/calendar.ts over src/pim/store.ts, the `oauth.google` option):
// calendars and events the way Google serves them, authorized by the calendar scopes, with sync tokens cut from the
// account's change log and series stored as iCalendar recurrence lines.

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { setupOAuth, signIn } from './helpers/oauth.js';

const CALENDAR = 'https://www.googleapis.com/auth/calendar';

describe('Google Calendar', () => {
    const ctx = setupOAuth(() => ({
        oauth: { google: true },
        users: { 'alice@example.com': { password: 'pw' }, 'bob@example.com': { password: 'pw' } }
    }));

    const accessToken = async (scope = `openid ${CALENDAR}`, user = 'alice@example.com') =>
        (await signIn(ctx, { scope, login_hint: user })).access_token as string;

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
        const res = await fetch(ctx.issuer + '/calendar/v3' + path, {
            method: init.method || (init.body !== undefined ? 'POST' : 'GET'),
            headers,
            ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {})
        });
        const text = await res.text();
        return { status: res.status, body: text ? JSON.parse(text) : null };
    };
    const event = (summary: string, start: string, end: string, extra: Record<string, unknown> = {}) => ({
        summary,
        start: { dateTime: start, timeZone: 'UTC' },
        end: { dateTime: end, timeZone: 'UTC' },
        ...extra
    });

    it('needs a calendar scope, and the full calendar scope for calendars themselves', async () => {
        cached = null;
        assert.strictEqual((await api('/users/me/calendarList', { token: '' })).status, 401);
        assert.strictEqual((await api('/users/me/calendarList', { token: await accessToken('openid https://mail.google.com/') })).status, 403);
        const readOnly = await accessToken(`openid ${CALENDAR}.readonly`);
        assert.strictEqual((await api('/users/me/calendarList', { token: readOnly })).status, 200);
        assert.strictEqual(
            (await api('/calendars/primary/events', { token: readOnly, body: event('x', '2024-01-01T09:00:00Z', '2024-01-01T10:00:00Z') })).status,
            403
        );
        const eventsOnly = await accessToken(`openid ${CALENDAR}.events`);
        assert.strictEqual(
            (await api('/calendars/primary/events', { token: eventsOnly, body: event('x', '2024-01-01T09:00:00Z', '2024-01-01T10:00:00Z') })).status,
            200
        );
        assert.strictEqual((await api('/calendars', { token: eventsOnly, body: { summary: 'Nope' } })).status, 403);
        assert.strictEqual((await api('/nothing')).status, 404);
    });

    it('lists, creates, changes and deletes calendars, with primary as the account itself', async () => {
        cached = null;
        const list = (await api('/users/me/calendarList')).body;
        assert.strictEqual(list.items.length, 1);
        assert.strictEqual(list.items[0].id, 'alice@example.com');
        assert.strictEqual(list.items[0].primary, true);
        assert.strictEqual((await api('/users/me/calendarList/primary')).body.id, 'alice@example.com');

        const created = (await api('/calendars', { body: { summary: 'Work', timeZone: 'Europe/Tallinn', description: 'Office' } })).body;
        assert.strictEqual(created.summary, 'Work');
        assert.strictEqual(created.timeZone, 'Europe/Tallinn');
        assert.strictEqual((await api('/calendars', { body: { summary: 'X', timeZone: 'Mars/Olympus' } })).status, 400);
        assert.strictEqual((await api('/calendars', { body: {} })).status, 400);
        const changed = (await api('/calendars/' + created.id, { method: 'PATCH', body: { summary: 'Office', description: '' } })).body;
        assert.strictEqual(changed.summary, 'Office');
        assert.strictEqual(changed.description, undefined);
        assert.strictEqual((await api('/calendars/primary', { method: 'DELETE' })).status, 400);
        assert.strictEqual((await api('/calendars/' + created.id, { method: 'DELETE' })).status, 204);
        assert.strictEqual((await api('/calendars/' + created.id)).status, 404);
    });

    it('creates events with a chosen id once, reads them in the zone they were written in, and answers invitations', async () => {
        cached = null;
        const body = {
            ...event('Planning', '2024-03-01T10:00:00', '2024-03-01T11:00:00'),
            id: 'ee0123456789abcdef',
            start: { dateTime: '2024-03-01T10:00:00', timeZone: 'Europe/Tallinn' },
            end: { dateTime: '2024-03-01T11:00:00', timeZone: 'Europe/Tallinn' },
            attendees: [{ email: 'Bob@Example.com', displayName: 'Bob' }],
            extendedProperties: { private: { emailengine: '{"a":1}' } },
            transparency: 'transparent',
            reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 10 }] }
        };
        const created = await api('/calendars/primary/events?sendUpdates=all&conferenceDataVersion=1', { body });
        assert.strictEqual(created.status, 200);
        assert.strictEqual(created.body.id, 'ee0123456789abcdef');
        assert.deepStrictEqual(created.body.start, { dateTime: '2024-03-01T10:00:00+02:00', timeZone: 'Europe/Tallinn' });
        assert.strictEqual(created.body.organizer.self, true);
        assert.strictEqual(created.body.attendees[0].email, 'bob@example.com');
        assert.deepStrictEqual(created.body.extendedProperties, { private: { emailengine: '{"a":1}' } });
        assert.strictEqual(created.body.transparency, 'transparent');
        assert.deepStrictEqual(created.body.reminders, { useDefault: false, overrides: [{ method: 'popup', minutes: 10 }] });
        // a retried create with the same id
        assert.strictEqual((await api('/calendars/primary/events', { body })).status, 409);
        assert.strictEqual((await api('/calendars/primary/events', { body: { ...body, id: 'UPPER-CASE' } })).status, 400);
        assert.strictEqual((await api('/calendars/primary/events', { body: { ...body, id: undefined, colour: 'red' } })).status, 400);
        assert.strictEqual((await api('/calendars/primary/events?nope=1', { body: { ...body, id: undefined } })).status, 400);

        const allDay = (await api('/calendars/primary/events', { body: { summary: 'Holiday', start: { date: '2024-03-08' }, end: { date: '2024-03-09' } } }))
            .body;
        assert.deepStrictEqual(allDay.start, { date: '2024-03-08' });

        const changed = (
            await api('/calendars/primary/events/' + created.body.id, {
                method: 'PATCH',
                body: { summary: 'Planning 2', extendedProperties: { private: { other: 'x' } } }
            })
        ).body;
        assert.strictEqual(changed.summary, 'Planning 2');
        assert.deepStrictEqual(changed.extendedProperties.private, { emailengine: '{"a":1}', other: 'x' });
        assert.notStrictEqual(changed.etag, created.body.etag);

        // an invitation another user organizes: the account answers through its own attendee entry
        const control = ctx.server.control.account('alice@example.com');
        const primary = (control.pimCollections('calendar') as { id: string; primary: boolean }[]).find(calendar => calendar.primary)!.id;
        const invitation = control.pimCreateItem(primary, {
            title: 'Review',
            start: '2024-04-01T09:00:00.000Z',
            end: '2024-04-01T10:00:00.000Z',
            organizer: { address: 'bob@example.com', name: 'Bob' },
            response: 'notResponded',
            attendees: [{ address: 'alice@example.com', role: 'required', response: 'none' }]
        }) as { id: string };
        const read = (await api('/calendars/primary/events/' + invitation.id)).body;
        assert.strictEqual(read.organizer.self, undefined);
        assert.deepStrictEqual(read.attendees[0], { email: 'alice@example.com', self: true, responseStatus: 'needsAction' });
        const answered = (
            await api('/calendars/primary/events/' + invitation.id + '?sendUpdates=all', {
                method: 'PATCH',
                body: { attendees: [{ ...read.attendees[0], responseStatus: 'tentative', comment: 'maybe' }] }
            })
        ).body;
        assert.strictEqual(answered.attendees[0].responseStatus, 'tentative');
        assert.strictEqual(answered.attendees[0].comment, 'maybe');
        assert.strictEqual(
            (await api('/calendars/primary/events/' + invitation.id, { method: 'PATCH', body: { attendees: [{ email: 'a@b.c', responseStatus: 'maybe' }] } }))
                .status,
            400
        );

        // by iCalendar UID
        const found = (await api('/calendars/primary/events?iCalUID=' + encodeURIComponent(read.iCalUID) + '&maxResults=1')).body.items;
        assert.deepStrictEqual(
            found.map((item: any) => item.id),
            [invitation.id]
        );
        assert.strictEqual((await api('/calendars/primary/events/' + created.body.id, { method: 'DELETE' })).status, 204);
        assert.strictEqual((await api('/calendars/primary/events/' + created.body.id)).status, 404);
    });

    it('expands series into instances, and turns a changed instance into an exception and a deleted one into an EXDATE', async () => {
        cached = null;
        const calendar = (await api('/calendars', { body: { summary: 'Series' } })).body.id;
        const series = (
            await api(`/calendars/${calendar}/events`, {
                body: event('Standup', '2024-05-01T08:00:00Z', '2024-05-01T08:15:00Z', { recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=4'] })
            })
        ).body;
        assert.deepStrictEqual(series.recurrence, ['RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=4']);
        assert.strictEqual(
            (
                await api(`/calendars/${calendar}/events`, {
                    body: event('Bad', '2024-05-01T08:00:00Z', '2024-05-01T09:00:00Z', { recurrence: ['RRULE:FREQ=SECONDLY'] })
                })
            ).status,
            400
        );

        const window = 'timeMin=2024-05-01T00:00:00Z&timeMax=2024-06-01T00:00:00Z';
        const instances = (await api(`/calendars/${calendar}/events?${window}&singleEvents=true&orderBy=startTime`)).body.items;
        assert.deepStrictEqual(
            instances.map((item: any) => item.start.dateTime),
            ['2024-05-01T08:00:00Z', '2024-05-06T08:00:00Z', '2024-05-08T08:00:00Z', '2024-05-13T08:00:00Z']
        );
        assert.strictEqual(instances[1].recurringEventId, series.id);
        assert.strictEqual((await api(`/calendars/${calendar}/events?${window}&orderBy=startTime`)).status, 400);
        assert.strictEqual((await api(`/calendars/${calendar}/events?${window}`)).body.items.length, 1);

        const instance = (await api(`/calendars/${calendar}/events/${instances[1].id}`)).body;
        assert.strictEqual(instance.originalStartTime.dateTime, '2024-05-06T08:00:00Z');
        const moved = (
            await api(`/calendars/${calendar}/events/${instances[1].id}`, {
                method: 'PATCH',
                body: { summary: 'Standup, later', start: { dateTime: '2024-05-06T09:00:00Z' }, end: { dateTime: '2024-05-06T09:15:00Z' } }
            })
        ).body;
        assert.strictEqual(moved.recurringEventId, series.id);
        assert.strictEqual(moved.summary, 'Standup, later');
        assert.strictEqual((await api(`/calendars/${calendar}/events/${instances[2].id}`, { method: 'DELETE' })).status, 204);
        assert.strictEqual((await api(`/calendars/${calendar}/events/${instances[2].id}`)).status, 404);

        const after = (await api(`/calendars/${calendar}/events?${window}&singleEvents=true&orderBy=startTime`)).body.items;
        assert.deepStrictEqual(
            after.map((item: any) => `${item.summary} ${item.start.dateTime}`),
            ['Standup 2024-05-01T08:00:00Z', 'Standup, later 2024-05-06T09:00:00Z', 'Standup 2024-05-13T08:00:00Z']
        );
        assert.deepStrictEqual((await api(`/calendars/${calendar}/events/${series.id}`)).body.recurrence, [
            'RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=4',
            'EXDATE:20240506T080000Z',
            'EXDATE:20240508T080000Z'
        ]);
    });

    it('syncs with tokens, pages, reports deletions as cancelled, and refuses an expired token with 410', async () => {
        cached = null;
        const calendar = (await api('/calendars', { body: { summary: 'Sync' } })).body.id;
        for (const day of ['01', '02', '03']) {
            await api(`/calendars/${calendar}/events`, { body: event('Day ' + day, `2024-06-${day}T09:00:00Z`, `2024-06-${day}T10:00:00Z`) });
        }
        let page = (await api(`/calendars/${calendar}/events?timeMin=2024-01-01T00:00:00Z&showDeleted=true&singleEvents=false&maxResults=2`)).body;
        assert.strictEqual(page.items.length, 2);
        assert.ok(page.nextPageToken);
        assert.strictEqual(page.nextSyncToken, undefined);
        page = (
            await api(
                `/calendars/${calendar}/events?timeMin=2024-01-01T00:00:00Z&showDeleted=true&singleEvents=false&maxResults=2&pageToken=${page.nextPageToken}`
            )
        ).body;
        assert.strictEqual(page.items.length, 1);
        const syncToken = page.nextSyncToken;
        assert.ok(syncToken);
        assert.deepStrictEqual((await api(`/calendars/${calendar}/events?syncToken=${syncToken}`)).body.items, []);
        assert.strictEqual((await api(`/calendars/${calendar}/events?syncToken=${syncToken}&timeMin=2024-01-01T00:00:00Z`)).status, 400);

        const events = (await api(`/calendars/${calendar}/events`)).body.items;
        const control = ctx.server.control.account('alice@example.com');
        control.pimUpdateItem(events[0].id, { title: 'Changed by the provider' });
        control.pimDeleteItem(events[1].id);
        const changes = (await api(`/calendars/${calendar}/events?syncToken=${syncToken}&showDeleted=true`)).body;
        const byId = Object.fromEntries(changes.items.map((item: any) => [item.id, item]));
        assert.strictEqual(byId[events[0].id].summary, 'Changed by the provider');
        assert.strictEqual(byId[events[1].id].status, 'cancelled');
        assert.ok(changes.nextSyncToken);

        const expired = await api(`/calendars/${calendar}/events?syncToken=garbage`);
        assert.strictEqual(expired.status, 410);
        assert.strictEqual(expired.body.error.errors[0].reason, 'fullSyncRequired');
        // a token of another calendar
        assert.strictEqual((await api(`/calendars/primary/events?syncToken=${syncToken}`)).status, 410);
    });

    it('answers freeBusy for the users it knows, and records a push channel', async () => {
        cached = null;
        await api('/calendars/primary/events', { body: event('Busy', '2024-07-01T09:00:00Z', '2024-07-01T10:00:00Z') });
        await api('/calendars/primary/events', { body: event('Free', '2024-07-01T10:00:00Z', '2024-07-01T11:00:00Z', { transparency: 'transparent' }) });
        const result = (
            await api('/freeBusy', {
                body: {
                    timeMin: '2024-07-01T00:00:00Z',
                    timeMax: '2024-07-02T00:00:00Z',
                    items: [{ id: 'primary' }, { id: 'bob@example.com' }, { id: 'nobody@example.com' }, { id: 'primary' }, { id: 'BOB@example.com' }]
                }
            })
        ).body;
        assert.deepStrictEqual(result.calendars.primary.busy, [{ start: '2024-07-01T09:00:00.000Z', end: '2024-07-01T10:00:00.000Z' }]);
        assert.deepStrictEqual(result.calendars['bob@example.com'].busy, []);
        // the same owner under another spelling is answered once
        assert.deepStrictEqual(result.calendars['BOB@example.com'], result.calendars['bob@example.com']);
        // a window far off, or empty, is refused before any series is expanded
        await api('/calendars/primary/events', {
            body: { ...event('Daily', '2024-07-01T08:00:00Z', '2024-07-01T08:30:00Z'), recurrence: ['RRULE:FREQ=DAILY'] }
        });
        for (const [min, max] of [
            ['+275760-09-12T00:00:00Z', '+275760-09-13T00:00:00Z'],
            ['2024-07-02T00:00:00Z', '2024-07-01T00:00:00Z']
        ]) {
            assert.strictEqual(
                (await api(`/calendars/primary/events?singleEvents=true&timeMin=${encodeURIComponent(min)}&timeMax=${encodeURIComponent(max)}`)).status,
                400
            );
        }
        assert.strictEqual(
            (await api('/freeBusy', { body: { timeMin: '+275760-09-12T00:00:00Z', timeMax: '+275760-09-13T00:00:00Z', items: [{ id: 'primary' }] } })).status,
            400
        );
        // a zone is checked even when the time carries an offset
        assert.strictEqual(
            (
                await api('/calendars/primary/events', {
                    body: { summary: 'z', start: { dateTime: '2024-07-01T08:00:00Z', timeZone: 'Mars/Olympus' }, end: { dateTime: '2024-07-01T09:00:00Z' } }
                })
            ).status,
            400
        );
        assert.strictEqual(result.calendars['nobody@example.com'].errors[0].reason, 'notFound');
        assert.strictEqual(
            (await api('/freeBusy', { body: { timeMin: '2024-07-01', timeMax: '2024-07-02T00:00:00Z', items: [{ id: 'primary' }] } })).status,
            400
        );

        const channel = (
            await api('/calendars/primary/events/watch', {
                body: { id: 'c1', type: 'web_hook', address: 'https://example.com/hook', token: 's', params: { ttl: '60' } }
            })
        ).body;
        assert.strictEqual(channel.id, 'c1');
        assert.ok(channel.resourceId);
        assert.strictEqual(channel.token, 's');
        assert.strictEqual((await api('/calendars/primary/events/watch', { body: { id: 'c2', type: 'web_hook', address: 'http://example.com' } })).status, 400);
        assert.strictEqual((await api('/channels/stop', { body: { id: 'c1', resourceId: channel.resourceId } })).status, 204);
    });
});
