// CalDAV and CardDAV over the account's calendars, contacts and tasks (src/dav/routes.ts, the `dav` option), driven
// with @postalsys/dav-client the way EmailEngine drives a DAV account: a challenge-first login, discovery, listings,
// conditional writes, reports and sync-collection, and the same items through the store the Graph and Google views
// share.

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import { DavClient, DavError, NS_ATTRS, textOf } from '@postalsys/dav-client';
import imapkit from '../src/server.js';
import type { IMAPServer } from '../src/server.js';

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string | Buffer | undefined }) => Promise<Response>;

/** A fetch that sends the login only after a 401 offering Basic, as EmailEngine's does */
function challengeFetch(): Fetch {
    let challenged = false;
    return async (url, init) => {
        const headers = { ...init.headers };
        const authorization = headers.Authorization;
        delete headers.Authorization;
        const send = (extra: Record<string, string>) =>
            fetch(url, { method: init.method, headers: { ...headers, ...extra }, body: init.body ?? null, redirect: 'follow' });
        if (challenged && authorization) {
            return send({ Authorization: authorization });
        }
        const res = await send({});
        if (res.status === 401 && authorization && /basic/i.test(res.headers.get('www-authenticate') || '')) {
            challenged = true;
            return send({ Authorization: authorization });
        }
        return res;
    };
}

const EVENT = (uid: string, summary: string, start: string, end: string, extra: string[] = []) =>
    [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//Test//EN',
        'BEGIN:VEVENT',
        `UID:${uid}`,
        'DTSTAMP:20240101T000000Z',
        `DTSTART:${start}`,
        `DTEND:${end}`,
        `SUMMARY:${summary}`,
        ...extra,
        'END:VEVENT',
        'END:VCALENDAR',
        ''
    ].join('\r\n');

const ICS = 'text/calendar; charset=utf-8';
const VCF = 'text/vcard; charset=utf-8';

describe('CalDAV and CardDAV', () => {
    let server: IMAPServer;
    let base: string;
    const client = (user = 'alice@example.com', pass = 'pw') => new DavClient({ baseUrl: base + '/dav/', fetch: challengeFetch(), auth: { user, pass } });
    const raw = (path: string, init: RequestInit & { user?: string } = {}) => {
        const headers = new Headers(init.headers);
        if (init.user !== '') {
            headers.set('Authorization', 'Basic ' + Buffer.from(`${init.user || 'alice@example.com'}:pw`).toString('base64'));
        }
        return fetch(base + path, { ...init, headers, redirect: 'manual' });
    };

    beforeEach(async () => {
        server = imapkit({
            dav: {},
            users: { 'alice@example.com': { password: 'pw' }, 'bob@example.com': { password: 'pw' } }
        });
        await server.start(0, '127.0.0.1');
        base = server.davUrl;
    });
    afterEach(() => server.stop());

    it('challenges before a login, refuses a wrong one, redirects .well-known and announces its capabilities', async () => {
        const anonymous = await raw('/dav/', { method: 'PROPFIND', user: '' });
        assert.strictEqual(anonymous.status, 401);
        assert.match(anonymous.headers.get('www-authenticate') || '', /^Basic realm=/);
        const wrong = await fetch(base + '/dav/', {
            method: 'PROPFIND',
            headers: { Authorization: 'Basic ' + Buffer.from('alice@example.com:nope').toString('base64') }
        });
        assert.strictEqual(wrong.status, 401);
        const wellKnown = await raw('/.well-known/caldav', { method: 'PROPFIND', user: '' });
        assert.strictEqual(wellKnown.status, 301);
        assert.strictEqual(wellKnown.headers.get('location'), '/dav/');
        const options = await raw('/dav/', { method: 'OPTIONS', user: '' });
        assert.match(options.headers.get('dav') || '', /calendar-access/);
        assert.match(options.headers.get('dav') || '', /addressbook/);
        const rebound = await new Promise<number>((resolve, reject) => {
            const url = new URL(base);
            http.request({ host: url.hostname, port: url.port, method: 'PROPFIND', path: '/dav/', headers: { Host: 'evil.example' } }, res => {
                res.resume();
                resolve(res.statusCode || 0);
            })
                .on('error', reject)
                .end();
        });
        // a page that rebinds its DNS name to the loopback address sends its own host name
        assert.strictEqual(rebound, 421);
    });

    it('is discovered from .well-known, lists the homes, and keeps every user to its own', async () => {
        const caldav = new DavClient({ baseUrl: base + '/.well-known/caldav', fetch: challengeFetch(), auth: { user: 'alice@example.com', pass: 'pw' } });
        const home = await caldav.discoverHome('caldav');
        assert.strictEqual(new URL(home.homeSet).pathname, '/dav/calendars/alice@example.com/');
        assert.deepStrictEqual(home.addresses.slice(0, 1), ['mailto:alice@example.com']);
        assert.ok((await caldav.options(home.homeSet)).has('calendar-access'));
        const listing = await caldav.propfind(
            home.homeSet,
            ['d:resourcetype', 'd:displayname', 'c:supported-calendar-component-set', 'd:current-user-privilege-set'],
            1
        );
        const comps = listing
            .filter(entry => entry.props.resourcetype && typeof entry.props.resourcetype === 'object' && 'calendar' in (entry.props.resourcetype as object))
            .map(entry => (entry.props['supported-calendar-component-set'] as any).comp[0]['@name']);
        assert.deepStrictEqual(comps.sort(), ['VEVENT', 'VTODO']);
        const carddav = client();
        assert.strictEqual(new URL((await carddav.discoverHome('carddav')).homeSet).pathname, '/dav/addressbooks/alice@example.com/');

        // another user's paths, whether that user exists or not
        for (const path of ['/dav/calendars/bob@example.com/', '/dav/principals/nobody@example.com/']) {
            assert.strictEqual((await raw(path, { method: 'PROPFIND', headers: { Depth: '0' } })).status, 403);
        }
        assert.strictEqual((await raw('/dav/calendars/alice@example.com/', { method: 'PROPFIND', headers: { Depth: 'infinity' } })).status, 403);
        assert.strictEqual((await raw('/elsewhere', { method: 'PROPFIND' })).status, 404);
        assert.strictEqual((await raw('/dav/%E0%A4%A/', { method: 'PROPFIND' })).status, 400);
    });

    it('makes, renames and deletes calendars, and writes events conditionally, served back as written', async () => {
        const dav = client();
        await dav.mkcalendar('/dav/calendars/alice@example.com/work/', 'Work');
        await assert.rejects(dav.mkcalendar('/dav/calendars/alice@example.com/work/', 'Again'), (err: DavError) => err.davStatus === 405);
        await dav.setDisplayName('/dav/calendars/alice@example.com/work/', 'Job');
        const control = server.control.account('alice@example.com');
        const calendars = control.pimCollections('calendar') as { id: string; name: string }[];
        const work = calendars.find(entry => entry.name === 'Job');
        assert.ok(work);

        const href = '/dav/calendars/alice@example.com/work/meeting.ics';
        const text = EVENT('meeting-1@test', 'Planning', '20240701T090000Z', '20240701T100000Z', ['LOCATION:Room 1', 'X-CUSTOM:kept']);
        const created = await dav.put(href, text, ICS, { create: true });
        assert.ok(created.etag);
        await assert.rejects(dav.put(href, text, ICS, { create: true }), (err: DavError) => err.davStatus === 412);
        const read = await dav.get(href);
        assert.strictEqual(read.body, text);
        assert.strictEqual(read.etag, created.etag);

        // the event is the store's event, which the Graph and Google views show
        const [item] = control.pimItems(work.id) as { id: string; data: Record<string, any> }[];
        assert.strictEqual(item.data.title, 'Planning');
        assert.strictEqual(item.data.location, 'Room 1');
        assert.strictEqual(item.data.start, '2024-07-01T09:00:00.000Z');

        await assert.rejects(dav.put(href, text.replace('Planning', 'Stale'), ICS, { etag: '"999"' }), (err: DavError) => err.davStatus === 412);
        const updated = await dav.put(href, text.replace('Planning', 'Review').replace('LOCATION:Room 1\r\n', ''), ICS, { etag: created.etag });
        assert.notStrictEqual(updated.etag, created.etag);
        const changed = (control.pimItems(work.id) as { data: Record<string, any> }[])[0].data;
        assert.strictEqual(changed.title, 'Review');
        assert.strictEqual(changed.location, undefined);

        // a change through another view: the resource is written from the fields
        control.pimUpdateItem(item.id, { title: 'Moved', location: 'Room 2' });
        const regenerated = (await dav.get(href)).body as string;
        assert.match(regenerated, /SUMMARY:Moved/);
        assert.match(regenerated, /LOCATION:Room 2/);
        assert.match(regenerated, /UID:meeting-1@test/);
        assert.doesNotMatch(regenerated, /X-CUSTOM/);

        // the same UID twice in one calendar, and the wrong component
        await assert.rejects(dav.put('/dav/calendars/alice@example.com/work/copy.ics', text, ICS, { create: true }), (err: DavError) => err.davStatus === 403);
        const todo = text.replace(/VEVENT/g, 'VTODO').replace('meeting-1@test', 'todo-1');
        await assert.rejects(dav.put('/dav/calendars/alice@example.com/work/todo.ics', todo, ICS, { create: true }), (err: DavError) => err.davStatus === 403);
        await assert.rejects(
            dav.put('/dav/calendars/alice@example.com/work/bad.ics', 'BEGIN:VCALENDAR\r\nnonsense', ICS, { create: true }),
            (err: DavError) => err.davStatus === 400
        );
        await assert.rejects(dav.put('/dav/calendars/alice@example.com/nowhere/x.ics', text, ICS), (err: DavError) => err.davStatus === 409);

        await assert.rejects(dav.delete(href, { etag: '"1"' }), (err: DavError) => err.davStatus === 412);
        await dav.delete(href);
        assert.deepStrictEqual(control.pimItems(work.id), []);
        await dav.delete('/dav/calendars/alice@example.com/work/');
        assert.strictEqual((control.pimCollections('calendar') as unknown[]).length, 1);
        const primary = (control.pimCollections('calendar') as { id: string }[])[0];
        assert.strictEqual((await raw(`/dav/calendars/alice@example.com/${primary.id}/`, { method: 'DELETE' })).status, 403);
    });

    it('answers calendar-query with time ranges over series and exceptions, UID filters, and multiget', async () => {
        const dav = client();
        const control = server.control.account('alice@example.com');
        const calendar = (control.pimCollections('calendar') as { id: string }[])[0];
        const path = `/dav/calendars/alice@example.com/${calendar.id}/`;
        await dav.put(path + 'daily.ics', EVENT('daily@test', 'Standup', '20240701T080000Z', '20240701T081500Z', ['RRULE:FREQ=DAILY;COUNT=10']), ICS);
        // made through another view, so its resource is written from the fields
        const other = control.pimCreateItem(calendar.id, {
            title: 'Lunch',
            start: '2024-07-20T12:00:00.000Z',
            end: '2024-07-20T13:00:00.000Z',
            allDay: false,
            timeZone: 'UTC'
        }) as {
            id: string;
        };
        const query = (filter: string) =>
            dav.report(
                path,
                `<c:calendar-query ${NS_ATTRS}><d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT">${filter}</c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`
            );
        const names = (entries: { href: string }[]) => entries.map(entry => entry.href.split('/').pop()).sort();
        assert.deepStrictEqual(names(await query('<c:time-range start="20240705T000000Z" end="20240706T000000Z"/>')), ['daily.ics']);
        assert.deepStrictEqual(names(await query('<c:time-range start="20240715T000000Z" end="20240721T000000Z"/>')), [`${other.id}.ics`]);
        assert.deepStrictEqual(names(await query('')), ['daily.ics', `${other.id}.ics`].sort());
        const byUid = await query('<c:prop-filter name="UID"><c:text-match collation="i;octet">daily@test</c:text-match></c:prop-filter>');
        assert.deepStrictEqual(names(byUid), ['daily.ics']);
        assert.match(textOf(byUid[0].props['calendar-data']) || '', /RRULE:FREQ=DAILY;COUNT=10/);
        const generated = await dav.multiget(path, [path + `${other.id}.ics`, path + 'missing.ics', '/dav/calendars/bob@example.com/x/y.ics'], 'calendar');
        assert.match(textOf(generated[0].props['calendar-data']) || '', /SUMMARY:Lunch/);
        assert.deepStrictEqual(
            generated.map(entry => entry.status),
            [null, 404, 404]
        );
        // a window far off, or one that ends before it starts, is refused
        await assert.rejects(query('<c:time-range start="27570101T000000Z" end="27570102T000000Z"/>'), (err: DavError) => err.davStatus === 400);
        await assert.rejects(query('<c:time-range start="20240702T000000Z" end="20240701T000000Z"/>'), (err: DavError) => err.davStatus === 400);

        // an override in the resource is an exception of the series in the store
        const series = EVENT('weekly@test', 'Sync', '20240701T150000Z', '20240701T153000Z', ['RRULE:FREQ=WEEKLY;COUNT=4']).replace(
            'END:VCALENDAR',
            'BEGIN:VEVENT\r\nUID:weekly@test\r\nDTSTAMP:20240101T000000Z\r\nRECURRENCE-ID:20240708T150000Z\r\nDTSTART:20240709T090000Z\r\nDTEND:20240709T093000Z\r\nSUMMARY:Sync moved\r\nEND:VEVENT\r\nEND:VCALENDAR'
        );
        await dav.put(path + 'weekly.ics', series, ICS);
        const items = control.pimItems(calendar.id) as { id: string; data: Record<string, any> }[];
        const master = items.find(entry => entry.data.uid === 'weekly@test' && !entry.data.seriesId)!;
        const exception = items.find(entry => entry.data.seriesId === master.id)!;
        assert.strictEqual(exception.data.title, 'Sync moved');
        assert.ok(master.data.recurrence.includes('EXDATE:20240708T150000Z'));
        assert.deepStrictEqual(names(await query('<c:time-range start="20240709T090000Z" end="20240709T120000Z"/>')), ['weekly.ics']);
        // the exception changed elsewhere: the series is written with the override, and no EXDATE for it
        control.pimUpdateItem(exception.id, { title: 'Sync moved again' });
        const text = (await dav.get(path + 'weekly.ics')).body as string;
        assert.match(text, /RECURRENCE-ID:20240708T150000Z/);
        assert.match(text, /SUMMARY:Sync moved again/);
        assert.doesNotMatch(text, /EXDATE/);
        // calendar-data with expand: each instance in the window a VEVENT of its own, in UTC, without the rule
        const expanded = await dav.report(
            path,
            `<c:calendar-query ${NS_ATTRS}><d:prop><c:calendar-data><c:expand start="20240701T000000Z" end="20240716T000000Z"/></c:calendar-data></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:prop-filter name="UID"><c:text-match collation="i;octet">weekly@test</c:text-match></c:prop-filter></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`
        );
        const instances = (textOf(expanded[0].props['calendar-data']) || '').split('BEGIN:VEVENT').slice(1);
        assert.deepStrictEqual(
            instances.map(entry => [/RECURRENCE-ID:(\S+)/.exec(entry)?.[1], /DTSTART:(\S+)/.exec(entry)?.[1], /SUMMARY:(.+)/.exec(entry)?.[1].trim()]),
            [
                ['20240701T150000Z', '20240701T150000Z', 'Sync'],
                ['20240715T150000Z', '20240715T150000Z', 'Sync'],
                ['20240708T150000Z', '20240709T090000Z', 'Sync moved again']
            ]
        );
        assert.ok(instances.every(entry => !/RRULE|EXDATE/.test(entry)));
        // a single event outside the window expands to nothing, and expand needs both ends
        const lunch = await dav.report(
            path,
            `<c:calendar-multiget ${NS_ATTRS}><d:prop><c:calendar-data><c:expand start="20240701T000000Z" end="20240702T000000Z"/></c:calendar-data></d:prop><d:href>${path}${other.id}.ics</d:href></c:calendar-multiget>`
        );
        assert.doesNotMatch(textOf(lunch[0].props['calendar-data']) || '', /BEGIN:VEVENT/);
        // an href or a property named twice is answered once
        const twice = await dav.report(
            path,
            `<c:calendar-multiget ${NS_ATTRS}><d:prop><d:getetag/><d:getetag/></d:prop><d:href>${path}${other.id}.ics</d:href><d:href>${path}${other.id}.ics</d:href></c:calendar-multiget>`
        );
        assert.strictEqual(twice.length, 1);
        // expanded instances that would not fit a response are refused
        await dav.put(
            path + 'long.ics',
            EVENT('long@test', 'Long', '20240701T080000Z', '20240701T081500Z', ['RRULE:FREQ=DAILY', `DESCRIPTION:${'x'.repeat(20000)}`]),
            ICS
        );
        await assert.rejects(
            dav.report(
                path,
                `<c:calendar-multiget ${NS_ATTRS}><d:prop><c:calendar-data><c:expand start="20240701T000000Z" end="21000101T000000Z"/></c:calendar-data></d:prop><d:href>${path}long.ics</d:href></c:calendar-multiget>`
            ),
            (err: DavError) => err.davStatus === 403
        );
        await dav.delete(path + 'long.ics');
        await assert.rejects(
            dav.report(
                path,
                `<c:calendar-multiget ${NS_ATTRS}><d:prop><c:calendar-data><c:expand start="20240701T000000Z"/></c:calendar-data></d:prop><d:href>${path}${other.id}.ics</d:href></c:calendar-multiget>`
            ),
            (err: DavError) => err.davStatus === 400
        );
        // a write without the override removes the exception
        await dav.put(path + 'weekly.ics', EVENT('weekly@test', 'Sync', '20240701T150000Z', '20240701T153000Z', ['RRULE:FREQ=WEEKLY;COUNT=4']), ICS);
        assert.strictEqual(control.pimItems(calendar.id).filter((entry: any) => entry.data.seriesId).length, 0);
    });

    it('keeps managed attachments (RFC 8607) of events, readable by URL and gone with their last reference', async () => {
        const control = server.control.account('alice@example.com');
        const calendar = (control.pimCollections('calendar') as { id: string }[])[0];
        const path = `/dav/calendars/alice@example.com/${calendar.id}/`;
        const options = await raw(path, { method: 'OPTIONS' });
        assert.match(options.headers.get('dav') || '', /calendar-managed-attachments/);
        let res = await raw(path + 'files.ics', {
            method: 'PUT',
            body: EVENT('files@test', 'Files', '20240701T080000Z', '20240701T090000Z'),
            headers: { 'Content-Type': ICS }
        });
        assert.strictEqual(res.status, 201);
        const etag = res.headers.get('etag') || '';
        const add = (name: string, content: string, extra: Record<string, string> = {}) =>
            raw(path + 'files.ics?action=attachment-add', {
                method: 'POST',
                body: content,
                headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': `attachment;filename=${encodeURIComponent(name)}`, ...extra }
            });
        // a stale ETag is refused, the current one adds the file
        assert.strictEqual((await add('notes.txt', 'hello', { 'If-Match': '"0"' })).status, 412);
        res = await add('agenda ä.txt', 'hello world', { 'If-Match': etag });
        assert.strictEqual(res.status, 201);
        const id = res.headers.get('cal-managed-id') || '';
        assert.match(id, /^[0-9a-f]{32}$/);
        assert.notStrictEqual(res.headers.get('etag'), etag);
        let text = await (await raw(path + 'files.ics')).text();
        const attach = /ATTACH;([^\r\n]+(?:\r\n [^\r\n]+)*)/.exec(text)![1].replace(/\r\n /g, '');
        assert.match(attach, new RegExp(`MANAGED-ID=${id}`));
        assert.match(attach, /FMTTYPE=text\/plain;SIZE=11;FILENAME=agenda ä\.txt/);
        const url = attach.slice(attach.indexOf(':http') + 1);
        assert.strictEqual(new URL(url).pathname, `/dav/attachments/alice@example.com/${id}`);
        // stored with the event, so other views keep it
        const item = (control.pimItems(calendar.id) as { data: Record<string, any> }[]).find(entry => entry.data.uid === 'files@test')!;
        assert.deepStrictEqual(
            item.data.attachments.map((file: any) => [file.id, file.filename, file.size]),
            [[id, 'agenda ä.txt', 11]]
        );
        // any login of the server reads it, none other
        const file = await raw(new URL(url).pathname, { user: 'bob@example.com' });
        assert.strictEqual(file.status, 200);
        assert.strictEqual(await file.text(), 'hello world');
        assert.strictEqual(file.headers.get('content-type'), 'text/plain');
        assert.match(file.headers.get('content-disposition') || '', /^attachment; filename\*=UTF-8''agenda%20%C3%A4\.txt$/);
        assert.strictEqual((await raw(new URL(url).pathname, { user: '' })).status, 401);
        assert.strictEqual((await raw(`/dav/attachments/alice@example.com/${'0'.repeat(32)}`)).status, 404);
        // update replaces the content under the same id
        res = await raw(path + `files.ics?action=attachment-update&managed-id=${id}`, {
            method: 'POST',
            body: 'new',
            headers: { 'Content-Type': 'text/markdown' }
        });
        assert.strictEqual(res.status, 204);
        assert.strictEqual(await (await raw(new URL(url).pathname)).text(), 'new');
        assert.match((await (await raw(path + 'files.ics')).text()).replace(/\r\n /g, ''), /FMTTYPE=text\/markdown;SIZE=3;FILENAME=agenda ä\.txt/);
        // an unknown managed id, a rid, an unknown action and a contact are refused
        assert.strictEqual((await raw(path + 'files.ics?action=attachment-remove&managed-id=nope', { method: 'POST' })).status, 403);
        assert.strictEqual((await raw(path + 'files.ics?action=attachment-add&rid=20240701T080000Z', { method: 'POST', body: 'x' })).status, 403);
        assert.strictEqual((await raw(path + 'files.ics?action=rename', { method: 'POST' })).status, 400);
        // a PUT may keep the ATTACH it was given, but not name a file the server does not keep
        text = await (await raw(path + 'files.ics')).text();
        assert.strictEqual(
            (await raw(path + 'files.ics', { method: 'PUT', body: text.replace('SUMMARY:Files', 'SUMMARY:Files 2'), headers: { 'Content-Type': ICS } })).status,
            204
        );
        const forged = text.replace(new RegExp(id, 'g'), 'f'.repeat(32));
        res = await raw(path + 'other.ics', { method: 'PUT', body: forged.replace(/files@test/g, 'other@test'), headers: { 'Content-Type': ICS } });
        assert.strictEqual(res.status, 403);
        assert.match(await res.text(), /valid-managed-id/);
        // removing the last reference drops the file
        res = await raw(path + `files.ics?action=attachment-remove&managed-id=${id}`, { method: 'POST' });
        assert.strictEqual(res.status, 204);
        assert.doesNotMatch(await (await raw(path + 'files.ics')).text(), /ATTACH/);
        assert.strictEqual((await raw(new URL(url).pathname)).status, 404);
        // and so does deleting the resource
        res = await add('again.txt', 'again');
        const again = res.headers.get('cal-managed-id');
        assert.strictEqual((await raw(path + 'files.ics', { method: 'DELETE' })).status, 204);
        assert.strictEqual((await raw(`/dav/attachments/alice@example.com/${again}`)).status, 404);
        // properties of the limits
        const props = await client().propfind(path, ['c:max-attachment-size', 'c:max-attachments-per-resource'], 0);
        assert.strictEqual(textOf(props[0].props['max-attachment-size']), String(8 * 1024 * 1024));
    });

    it('schedules meetings between its users (RFC 6638): invitations, replies, cancellations and free-busy', async () => {
        const options = await raw('/dav/calendars/alice@example.com/', { method: 'OPTIONS' });
        assert.match(options.headers.get('dav') || '', /calendar-auto-schedule/);
        const principal = await client().propfind(
            '/dav/principals/alice@example.com/',
            ['c:schedule-inbox-URL', 'c:schedule-outbox-URL', 'c:calendar-user-type'],
            0
        );
        assert.match(JSON.stringify(principal[0].props['schedule-inbox-URL']), /\/dav\/calendars\/alice@example\.com\/inbox\//);
        assert.match(JSON.stringify(principal[0].props['schedule-outbox-URL']), /\/dav\/calendars\/alice@example\.com\/outbox\//);
        assert.strictEqual(textOf(principal[0].props['calendar-user-type']), 'INDIVIDUAL');
        const home = await client().propfind('/dav/calendars/alice@example.com/', ['d:resourcetype'], 1);
        assert.ok(home.some(entry => entry.href.endsWith('/inbox/') && 'schedule-inbox' in (entry.props.resourcetype as object)));
        // a client can not make a collection under the name of a box
        assert.strictEqual((await raw('/dav/calendars/alice@example.com/inbox/', { method: 'MKCALENDAR' })).status, 405);

        const aliceCalendar = (server.control.account('alice@example.com').pimCollections('calendar') as { id: string }[])[0];
        const bobCalendar = (server.control.account('bob@example.com').pimCollections('calendar') as { id: string }[])[0];
        const alicePath = `/dav/calendars/alice@example.com/${aliceCalendar.id}/meeting.ics`;
        const meeting = EVENT('meeting@test', 'Planning', '20240702T090000Z', '20240702T100000Z', [
            'ORGANIZER;CN=Alice:mailto:alice@example.com',
            'ATTENDEE;PARTSTAT=ACCEPTED:mailto:alice@example.com',
            'ATTENDEE;CN=Bob;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:BOB@example.com',
            'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:carol@elsewhere.example'
        ]);
        assert.strictEqual((await raw(alicePath, { method: 'PUT', body: meeting, headers: { 'Content-Type': ICS } })).status, 201);
        const bobCopy = () =>
            (server.control.account('bob@example.com').pimItems(bobCalendar.id) as { id: string; data: Record<string, any> }[]).find(
                entry => entry.data.uid === 'meeting@test'
            );
        const aliceCopy = () =>
            (server.control.account('alice@example.com').pimItems(aliceCalendar.id) as { data: Record<string, any> }[]).find(
                entry => entry.data.uid === 'meeting@test'
            )!;
        // the invitation is in Bob's calendar and his inbox
        assert.strictEqual(bobCopy()?.data.title, 'Planning');
        assert.strictEqual(bobCopy()?.data.response, 'notResponded');
        const inbox = async (user: string) => {
            const listing = await client(user).propfind(`/dav/calendars/${user}/inbox/`, ['c:calendar-data'], 1);
            return listing
                .filter(entry => !entry.href.endsWith('/inbox/'))
                .map(entry => ({ href: entry.href, text: textOf(entry.props['calendar-data']) || '' }));
        };
        let bobInbox = await inbox('bob@example.com');
        assert.strictEqual(bobInbox.length, 1);
        assert.match(bobInbox[0].text, /METHOD:REQUEST/);
        assert.match(bobInbox[0].text, /SUMMARY:Planning/);
        assert.strictEqual((await inbox('alice@example.com')).length, 0);

        // Bob accepts: Alice's copy records it and she gets a REPLY with only Bob in it
        const bobPath = `/dav/calendars/bob@example.com/${bobCalendar.id}/${bobCopy()!.id}.ics`;
        let text = await (await raw(bobPath, { user: 'bob@example.com' })).text();
        assert.strictEqual(
            (
                await raw(bobPath, {
                    user: 'bob@example.com',
                    method: 'PUT',
                    body: text.replace('PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:BOB', 'PARTSTAT=ACCEPTED:mailto:BOB'),
                    headers: { 'Content-Type': ICS }
                })
            ).status,
            204
        );
        assert.strictEqual(aliceCopy().data.attendees.find((entry: any) => entry.address === 'bob@example.com').response, 'accepted');
        const aliceInbox = await inbox('alice@example.com');
        assert.strictEqual(aliceInbox.length, 1);
        assert.match(aliceInbox[0].text, /METHOD:REPLY/);
        assert.match(aliceInbox[0].text, /PARTSTAT=ACCEPTED:mailto:BOB@example\.com/);
        assert.doesNotMatch(aliceInbox[0].text, /carol/);
        // an inbox message is read and deleted like any resource
        assert.strictEqual((await raw(new URL(aliceInbox[0].href, base).pathname)).status, 200);
        assert.strictEqual((await raw(new URL(aliceInbox[0].href, base).pathname, { method: 'DELETE' })).status, 204);
        assert.strictEqual((await inbox('alice@example.com')).length, 0);
        assert.strictEqual((await raw('/dav/calendars/alice@example.com/inbox/__proto__')).status, 404);

        // a change Bob keeps quiet (Schedule-Reply: F) reaches nobody
        text = await (await raw(bobPath, { user: 'bob@example.com' })).text();
        await raw(bobPath, {
            user: 'bob@example.com',
            method: 'PUT',
            body: text.replace('PARTSTAT=ACCEPTED:mailto:BOB', 'PARTSTAT=TENTATIVE:mailto:BOB'),
            headers: { 'Content-Type': ICS, 'Schedule-Reply': 'F' }
        });
        assert.strictEqual(aliceCopy().data.attendees.find((entry: any) => entry.address === 'bob@example.com').response, 'accepted');

        // Alice moves the meeting: Bob's copy follows, with the status Alice knows of
        text = await (await raw(alicePath)).text();
        await raw(alicePath, { method: 'PUT', body: text.replace('SUMMARY:Planning', 'SUMMARY:Planning moved'), headers: { 'Content-Type': ICS } });
        assert.strictEqual(bobCopy()?.data.title, 'Planning moved');
        assert.strictEqual(bobCopy()?.data.response, 'accepted');
        bobInbox = await inbox('bob@example.com');
        assert.strictEqual(bobInbox.length, 2);

        // Bob taken out of the meeting: his copy is cancelled and he gets a CANCEL
        text = await (await raw(alicePath)).text();
        const without = text
            .replace(/\r\n /g, '')
            .split('\r\n')
            .filter(line => !/mailto:BOB/i.test(line))
            .join('\r\n');
        await raw(alicePath, { method: 'PUT', body: without, headers: { 'Content-Type': ICS } });
        assert.strictEqual(bobCopy()?.data.cancelled, true);
        bobInbox = await inbox('bob@example.com');
        assert.ok(bobInbox.some(entry => /METHOD:CANCEL/.test(entry.text)));

        // invited again, Bob deletes his copy, which declines it
        await raw(alicePath, { method: 'PUT', body: meeting, headers: { 'Content-Type': ICS } });
        assert.ok(!bobCopy()?.data.cancelled);
        assert.strictEqual((await raw(bobPath, { user: 'bob@example.com', method: 'DELETE' })).status, 204);
        assert.strictEqual(aliceCopy().data.attendees.find((entry: any) => entry.address === 'bob@example.com').response, 'declined');

        // free-busy through the outbox, for Bob and an address that is no user here
        await raw(alicePath, { method: 'PUT', body: meeting, headers: { 'Content-Type': ICS } });
        const freeBusy = (organizer: string) =>
            raw('/dav/calendars/alice@example.com/outbox/', {
                method: 'POST',
                headers: { 'Content-Type': ICS },
                body: [
                    'BEGIN:VCALENDAR',
                    'VERSION:2.0',
                    'PRODID:-//Test//EN',
                    'METHOD:REQUEST',
                    'BEGIN:VFREEBUSY',
                    'UID:fb@test',
                    'DTSTAMP:20240101T000000Z',
                    'DTSTART:20240702T000000Z',
                    'DTEND:20240703T000000Z',
                    `ORGANIZER:mailto:${organizer}`,
                    'ATTENDEE:mailto:bob@example.com',
                    'ATTENDEE:mailto:nobody@elsewhere.example',
                    'END:VFREEBUSY',
                    'END:VCALENDAR',
                    ''
                ].join('\r\n')
            });
        const answer = await freeBusy('alice@example.com');
        assert.strictEqual(answer.status, 200);
        const xml = await answer.text();
        assert.match(xml, /2\.0;Success/);
        assert.match(xml, /FREEBUSY;FBTYPE=BUSY:20240702T090000Z\/20240702T100000Z/);
        assert.match(xml, /3\.7;Invalid calendar user/);
        assert.strictEqual((await freeBusy('bob@example.com')).status, 403);
        assert.strictEqual((await raw('/dav/calendars/alice@example.com/outbox/', { method: 'POST', body: 'nope' })).status, 400);

        // the organizer deletes it: Bob's copy is cancelled
        await raw(alicePath, { method: 'DELETE' });
        assert.strictEqual(bobCopy()?.data.cancelled, true);

        // Bob can not reach an event of Alice's through its UID: not as its organizer, nor as an attendee it does not list
        const ownPath = `/dav/calendars/alice@example.com/${aliceCalendar.id}/own.ics`;
        await raw(ownPath, { method: 'PUT', body: EVENT('own@test', 'Mine', '20240705T090000Z', '20240705T100000Z'), headers: { 'Content-Type': ICS } });
        const bobEvent = (organizer: string, attendee: string) =>
            raw(`/dav/calendars/bob@example.com/${bobCalendar.id}/spoof-${organizer[0]}.ics`, {
                user: 'bob@example.com',
                method: 'PUT',
                body: EVENT('own@test', 'Taken', '20240705T090000Z', '20240705T100000Z', [
                    `ORGANIZER:mailto:${organizer}`,
                    `ATTENDEE;PARTSTAT=ACCEPTED:mailto:${attendee}`,
                    'ATTENDEE;PARTSTAT=ACCEPTED:mailto:bob@example.com'
                ]),
                headers: { 'Content-Type': ICS }
            });
        assert.strictEqual((await bobEvent('bob@example.com', 'alice@example.com')).status, 201);
        assert.match(await (await raw(ownPath)).text(), /SUMMARY:Mine/);
        await raw(`/dav/calendars/bob@example.com/${bobCalendar.id}/spoof-b.ics`, { user: 'bob@example.com', method: 'DELETE' });
        assert.strictEqual((await bobEvent('alice@example.com', 'alice@example.com')).status, 201);
        assert.match(await (await raw(ownPath)).text(), /SUMMARY:Mine/);
        assert.doesNotMatch(await (await raw(ownPath)).text(), /bob/);
    });

    it('keeps task lists made with MKCALENDAR VTODO, and tasks in them', async () => {
        const dav = client();
        const href = '/dav/calendars/alice@example.com/chores/';
        const made = await dav.request('MKCALENDAR', href, {
            body: `<?xml version="1.0" encoding="utf-8"?><c:mkcalendar ${NS_ATTRS}><d:set><d:prop><d:displayname>Chores</d:displayname><c:supported-calendar-component-set><c:comp name="VTODO"/></c:supported-calendar-component-set></d:prop></d:set></c:mkcalendar>`
        });
        assert.strictEqual(made.status, 201);
        const control = server.control.account('alice@example.com');
        const list = (control.pimCollections('tasklist') as { id: string; name: string }[]).find(entry => entry.name === 'Chores')!;
        const task =
            'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VTODO\r\nUID:t1\r\nSUMMARY:Laundry\r\nDUE:20240801T100000Z\r\nPRIORITY:1\r\nSTATUS:NEEDS-ACTION\r\nEND:VTODO\r\nEND:VCALENDAR\r\n';
        await dav.put(href + 't1.ics', task, ICS, { create: true });
        const [stored] = control.pimItems(list.id) as { id: string; data: Record<string, any> }[];
        assert.strictEqual(stored.data.title, 'Laundry');
        assert.strictEqual(stored.data.importance, 'high');
        assert.strictEqual(stored.data.due, '2024-08-01T10:00:00.000Z');
        control.pimUpdateItem(stored.id, { status: 'completed', completed: '2024-08-01T09:00:00.000Z' });
        const todos = await dav.report(
            href,
            `<c:calendar-query ${NS_ATTRS}><d:prop><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VTODO"/></c:comp-filter></c:filter></c:calendar-query>`
        );
        assert.match(textOf(todos[0].props['calendar-data']) || '', /STATUS:COMPLETED/);
        const events = await dav.report(
            href,
            `<c:calendar-query ${NS_ATTRS}><d:prop><d:getetag/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"/></c:comp-filter></c:filter></c:calendar-query>`
        );
        assert.deepStrictEqual(events, Object.assign([], { syncToken: null }));
        await assert.rejects(
            dav.request('MKCALENDAR', '/dav/calendars/alice@example.com/both/', {
                body: `<c:mkcalendar ${NS_ATTRS}><d:set><d:prop><c:supported-calendar-component-set><c:comp name="VTODO"/><c:comp name="VEVENT"/></c:supported-calendar-component-set></d:prop></d:set></c:mkcalendar>`
            }),
            (err: DavError) => err.davStatus === 403
        );
    });

    it('keeps address books and vCards, with queries, multiget and fields shared with the other views', async () => {
        const dav = client();
        await dav.mkAddressBook('/dav/addressbooks/alice@example.com/friends/', 'Friends');
        await assert.rejects(dav.mkcalendar('/dav/addressbooks/alice@example.com/nope/', 'x'), (err: DavError) => err.davStatus === 403);
        const control = server.control.account('alice@example.com');
        const book = (control.pimCollections('addressbook') as { id: string; name: string }[]).find(entry => entry.name === 'Friends')!;
        const card = [
            'BEGIN:VCARD',
            'VERSION:3.0',
            'UID:carol-1',
            'FN:Carol Smith',
            'N:Smith;Carol;;;',
            'EMAIL;TYPE=INTERNET,WORK:carol@example.com',
            'TEL;TYPE=CELL:+1 555 0101',
            'TEL;TYPE=WORK:+1 555 0100',
            'ADR;TYPE=HOME:;;1 Main St;Springfield;;12345;US',
            'ORG:Acme;Research',
            'BDAY:--0517',
            'NOTE:Met at a conference\\, 2023',
            'PHOTO;ENCODING=b;TYPE=JPEG:/9j/4AA=',
            'END:VCARD',
            ''
        ].join('\r\n');
        const path = '/dav/addressbooks/alice@example.com/friends/';
        await dav.put(path + 'carol.vcf', card, VCF, { create: true });
        const [contact] = control.pimItems(book.id) as { id: string; data: Record<string, any> }[];
        assert.strictEqual(contact.data.givenName, 'Carol');
        assert.strictEqual(contact.data.mobilePhone, '+1 555 0101');
        assert.deepStrictEqual(contact.data.businessPhones, ['+1 555 0100']);
        assert.strictEqual(contact.data.homeAddress.city, 'Springfield');
        assert.strictEqual(contact.data.department, 'Research');
        assert.strictEqual(contact.data.birthday, '--05-17');
        assert.strictEqual(contact.data.personalNotes, 'Met at a conference, 2023');
        assert.deepStrictEqual(contact.data.photo, { contentType: 'image/jpeg', content: '/9j/4AA=' });

        const query = (filter: string) =>
            dav.report(path, `<card:addressbook-query ${NS_ATTRS}><d:prop><d:getetag/><card:address-data/></d:prop>${filter}</card:addressbook-query>`);
        assert.strictEqual((await query('')).length, 1);
        assert.strictEqual(
            (
                await query(
                    '<card:filter><card:prop-filter name="EMAIL"><card:text-match match-type="starts-with">CAROL</card:text-match></card:prop-filter></card:filter>'
                )
            ).length,
            1
        );
        assert.strictEqual(
            (
                await query(
                    '<card:filter><card:prop-filter name="FN"><card:text-match match-type="equals">Carol</card:text-match></card:prop-filter></card:filter>'
                )
            ).length,
            0
        );
        assert.strictEqual((await query('<card:filter><card:prop-filter name="NICKNAME"><card:is-not-defined/></card:prop-filter></card:filter>')).length, 1);

        control.pimUpdateItem(contact.id, { jobTitle: 'Engineer' });
        const [fetched] = await dav.multiget(path, [path + 'carol.vcf'], 'addressbook');
        const text = textOf(fetched.props['address-data']) || '';
        assert.match(text, /TITLE:Engineer/);
        assert.match(text, /EMAIL;TYPE=INTERNET,WORK:carol@example.com/);
        assert.match(text, /NOTE:Met at a conference\\, 2023/);
        await assert.rejects(
            dav.put(path + 'event.ics', EVENT('e', 'x', '20240101T000000Z', '20240101T010000Z'), ICS),
            (err: DavError) => err.davStatus === 415
        );
    });

    it('reports changes with sync-collection, deletions by the name the client chose, and refuses a foreign token', async () => {
        const dav = client();
        const control = server.control.account('alice@example.com');
        const calendar = (control.pimCollections('calendar') as { id: string }[])[0];
        const path = `/dav/calendars/alice@example.com/${calendar.id}/`;
        await dav.put(path + 'one.ics', EVENT('one', 'One', '20240701T090000Z', '20240701T100000Z'), ICS);
        const first = await dav.syncCollection(path, null, ['d:getetag']);
        assert.deepStrictEqual(
            first.changed.map(entry => entry.href.split('/').pop()),
            ['one.ics']
        );
        await dav.put(path + 'two.ics', EVENT('two', 'Two', '20240701T110000Z', '20240701T120000Z'), ICS);
        await dav.delete(path + 'one.ics');
        const second = await dav.syncCollection(path, first.syncToken, ['d:getetag']);
        assert.deepStrictEqual(
            second.changed.map(entry => entry.href.split('/').pop()),
            ['two.ics']
        );
        assert.deepStrictEqual(
            second.removed.map(href => href.split('/').pop()),
            ['one.ics']
        );
        assert.deepStrictEqual((await dav.syncCollection(path, second.syncToken, ['d:getetag'])).changed, []);

        // a token of another collection, or none the server gave, starts over
        const tasks = (control.pimCollections('tasklist') as { id: string }[])[0];
        const foreign = await dav.syncCollection(`/dav/calendars/alice@example.com/${tasks.id}/`, second.syncToken, ['d:getetag']);
        assert.strictEqual(foreign.reset, true);
        assert.strictEqual((await dav.syncCollection(path, 'https://imapkit.invalid/ns/sync/x/1', ['d:getetag'])).reset, true);
        const props = await dav.propfind(path, ['cs:getctag', 'd:sync-token', 'd:supported-report-set'], 0);
        assert.ok(textOf(props[0].props.getctag));
        assert.strictEqual(textOf(props[0].props['sync-token']), second.syncToken);
    });

    it('changes collection properties all or nothing, and answers the edges of every method', async () => {
        const dav = client();
        const home = '/dav/calendars/alice@example.com/';
        const made = await dav.request('MKCALENDAR', home + 'team/', {
            body: `<c:mkcalendar ${NS_ATTRS}><d:set><d:prop><c:calendar-description>Shared</c:calendar-description><ical:calendar-color>#ff0000</ical:calendar-color></d:prop></d:set></c:mkcalendar>`
        });
        assert.strictEqual(made.headers.get('location'), home + 'team/');
        const patch = (body: string) =>
            raw(home + 'team/', {
                method: 'PROPPATCH',
                headers: { 'Content-Type': 'application/xml' },
                body: `<d:propertyupdate ${NS_ATTRS}>${body}</d:propertyupdate>`
            });
        const refused = await patch('<d:set><d:prop><d:displayname>New</d:displayname><d:getetag>x</d:getetag></d:prop></d:set>');
        const refusedText = await refused.text();
        assert.match(refusedText, /403 Forbidden/);
        assert.match(refusedText, /424 Failed Dependency/);
        assert.strictEqual((await patch('<d:set><d:prop><d:displayname> </d:displayname></d:prop></d:set>')).status, 409);
        assert.strictEqual(
            (await patch('<d:remove><d:prop><ical:calendar-color/></d:prop></d:remove><d:set><d:prop><d:displayname>Team</d:displayname></d:prop></d:set>'))
                .status,
            207
        );
        const [props] = await dav.propfind(
            home + 'team/',
            ['d:displayname', 'c:calendar-description', 'ical:calendar-color', 'd:getlastmodified', 'd:owner'],
            0
        );
        assert.strictEqual(textOf(props.props.displayname), 'Team');
        assert.strictEqual(textOf(props.props['calendar-description']), 'Shared');
        assert.strictEqual(props.props['calendar-color'], undefined);
        assert.strictEqual((await raw(home, { method: 'PROPPATCH', body: `<d:propertyupdate ${NS_ATTRS}/>` })).status, 403);
        assert.strictEqual((await raw(home + 'team/', { method: 'PROPPATCH', body: `<d:propfind ${NS_ATTRS}/>` })).status, 400);
        assert.strictEqual((await raw(home + 'team/', { method: 'PROPFIND', body: `<d:propertyupdate ${NS_ATTRS}/>` })).status, 400);

        // MKCOL and MKCALENDAR only where collections go
        assert.strictEqual((await raw(home + 'plain/', { method: 'MKCOL' })).status, 403);
        assert.strictEqual((await raw(home, { method: 'MKCALENDAR' })).status, 405);
        assert.strictEqual((await raw('/dav/principals/alice@example.com/', { method: 'MKCALENDAR' })).status, 405);
        assert.strictEqual((await raw(home + 'team/x/', { method: 'MKCALENDAR' })).status, 403);
        assert.strictEqual((await raw(home + 'a'.repeat(300) + '/', { method: 'MKCALENDAR' })).status, 400);
        assert.strictEqual(
            (
                await raw(home + 'Team-copy/', {
                    method: 'MKCALENDAR',
                    body: `<c:mkcalendar ${NS_ATTRS}><d:set><d:prop><d:displayname>Team</d:displayname></d:prop></d:set></c:mkcalendar>`
                })
            ).status,
            409
        );
        assert.strictEqual(
            (
                await raw(home + 'odd/', {
                    method: 'MKCALENDAR',
                    body: `<c:mkcalendar ${NS_ATTRS}><d:set><d:prop><c:supported-calendar-component-set><c:comp name="VJOURNAL"/></c:supported-calendar-component-set></d:prop></d:set></c:mkcalendar>`
                })
            ).status,
            403
        );

        // PUT and GET edges
        const event = EVENT('edge@test', 'Edge', '20240701T090000Z', '20240701T100000Z');
        assert.strictEqual((await raw(home, { method: 'PUT', body: event })).status, 405);
        assert.strictEqual((await raw(home + 'team/' + 'b'.repeat(300), { method: 'PUT', body: event })).status, 400);
        // (a dot segment, even an encoded one, is resolved by URL parsing before it names anything)
        for (const name of ['a%2Fb', 'tab%09', 'back%5Cslash']) {
            assert.strictEqual((await raw(home + 'team/' + name, { method: 'PUT', body: event })).status, 400, name);
            assert.strictEqual((await raw(home + name + '/', { method: 'MKCALENDAR' })).status, 400, name);
        }
        assert.strictEqual((await raw(home + 'team/new.ics', { method: 'PUT', headers: { 'If-Match': '"1"' }, body: event })).status, 412);
        const withZone = event.replace('BEGIN:VEVENT', 'BEGIN:VTIMEZONE\r\nTZID:X\r\nEND:VTIMEZONE\r\nBEGIN:VEVENT');
        const put = await raw(home + 'team/edge.ics', { method: 'PUT', headers: { 'If-Match': '*', 'Content-Type': ICS }, body: withZone });
        assert.strictEqual(put.status, 412);
        assert.strictEqual((await raw(home + 'team/edge.ics', { method: 'PUT', body: withZone })).status, 201);
        const head = await raw(home + 'team/edge.ics', { method: 'HEAD' });
        assert.strictEqual(head.headers.get('content-length'), String(Buffer.byteLength(withZone)));
        assert.strictEqual(
            (await raw(home + 'team/edge.ics', { method: 'PUT', headers: { 'If-None-Match': head.headers.get('etag')! }, body: withZone })).status,
            412
        );
        assert.strictEqual((await raw(home + 'team/', { method: 'GET' })).status, 405);
        // a POST without an attachment action, and one to a collection
        assert.strictEqual((await raw(home + 'team/edge.ics', { method: 'POST' })).status, 400);
        assert.strictEqual((await raw(home + 'team/', { method: 'POST' })).status, 405);
        assert.strictEqual((await raw(home, { method: 'DELETE' })).status, 403);
        assert.strictEqual((await raw(home + 'team/missing.ics', { method: 'GET' })).status, 404);
        const invalid = [
            event.replace('UID:edge@test\r\n', ''),
            event.replace('END:VCALENDAR', 'BEGIN:VEVENT\r\nUID:other\r\nDTSTART:20240701T090000Z\r\nEND:VEVENT\r\nEND:VCALENDAR'),
            event.replace('END:VCALENDAR', 'BEGIN:VEVENT\r\nUID:edge@test\r\nDTSTART:20240702T090000Z\r\nEND:VEVENT\r\nEND:VCALENDAR'),
            event.replace(
                'END:VCALENDAR',
                'BEGIN:VEVENT\r\nUID:edge@test\r\nRECURRENCE-ID:20240702T090000Z\r\nDTSTART:20240702T090000Z\r\nEND:VEVENT\r\nEND:VCALENDAR'
            ),
            event.replace('DTSTART:20240701T090000Z', 'DTSTART:soon'),
            'BEGIN:VCARD\r\nFN:x\r\nEND:VCARD\r\n'
        ];
        for (const body of invalid) {
            assert.ok([403, 415].includes((await raw(home + 'team/invalid.ics', { method: 'PUT', body })).status), body);
        }
        const tasks = (server.control.account('alice@example.com').pimCollections('tasklist') as { id: string }[])[0];
        const twoTodos = 'BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nUID:a\r\nEND:VTODO\r\nBEGIN:VTODO\r\nUID:a\r\nEND:VTODO\r\nEND:VCALENDAR\r\n';
        assert.strictEqual((await raw(`${home}${tasks.id}/two.ics`, { method: 'PUT', body: twoTodos })).status, 403);

        // reports where they do not belong, and their limits
        const report = (path: string, body: string) => raw(path, { method: 'REPORT', headers: { Depth: '1' }, body });
        assert.strictEqual((await report(home, `<c:calendar-query ${NS_ATTRS}/>`)).status, 403);
        assert.strictEqual((await report(home + 'team/', `<card:addressbook-query ${NS_ATTRS}/>`)).status, 403);
        assert.strictEqual((await report(home + 'team/', `<card:addressbook-multiget ${NS_ATTRS}/>`)).status, 403);
        assert.strictEqual((await report(home + 'team/', `<d:expand-property ${NS_ATTRS}/>`)).status, 403);
        assert.strictEqual((await report(home + 'team/', '')).status, 400);
        assert.strictEqual(
            (await report(home + 'team/', `<c:calendar-query ${NS_ATTRS}><c:filter><c:comp-filter name="VTODO"/></c:filter></c:calendar-query>`)).status,
            400
        );
        assert.strictEqual(
            (await report(home + 'team/', `<d:sync-collection ${NS_ATTRS}><d:sync-token/><d:sync-level>infinite</d:sync-level></d:sync-collection>`)).status,
            403
        );
        const many = `<c:calendar-multiget ${NS_ATTRS}><d:prop><d:getetag/></d:prop>${'<d:href>/x</d:href>'.repeat(1001)}</c:calendar-multiget>`;
        assert.strictEqual((await report(home + 'team/', many)).status, 403);
        const odd = await report(
            home + 'team/',
            `<c:calendar-multiget ${NS_ATTRS}><d:href>http://[bad</d:href><d:href>${home}team/a/b</d:href></c:calendar-multiget>`
        );
        assert.strictEqual((await odd.text()).match(/404 Not Found/g)?.length, 2);
        const books = '/dav/addressbooks/alice@example.com/';
        assert.strictEqual((await report(books, `<card:addressbook-query ${NS_ATTRS}/>`)).status, 403);
        const listing = await raw(home + 'team/', { method: 'PROPFIND', headers: { Depth: '1' } });
        assert.match(await listing.text(), /<d:getcontenttype>text\/calendar; charset=utf-8<\/d:getcontenttype>/);
        const named = await raw(home + 'team/', { method: 'PROPFIND', headers: { Depth: '1' }, body: '<propfind xmlns="DAV:"><propname/></propfind>' });
        assert.match(await named.text(), /<cs:getctag\/>/);
        assert.strictEqual((await raw('/dav/principals/alice@example.com/extra/', { method: 'PROPFIND' })).status, 404);
        assert.strictEqual((await raw('/dav/other/', { method: 'PROPFIND' })).status, 404);
        assert.strictEqual((await raw('/dav/calendars/', { method: 'PROPFIND', headers: { Depth: '0' } })).status, 207);
        assert.strictEqual((await raw('/', { method: 'PROPFIND', headers: { Depth: '0' } })).status, 207);
    });

    it('reads only the XML subset, and never a document type declaration', async () => {
        const send = (body: string) => raw('/dav/', { method: 'PROPFIND', headers: { Depth: '0', 'Content-Type': 'application/xml' }, body });
        assert.strictEqual(
            (
                await send(
                    '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><d:propfind xmlns:d="DAV:"><d:prop>&e;</d:prop></d:propfind>'
                )
            ).status,
            400
        );
        assert.strictEqual((await send('<d:propfind xmlns:d="DAV:"><d:prop>')).status, 400);
        assert.strictEqual((await send('<x:propfind xmlns:d="DAV:"/>')).status, 400);
        assert.strictEqual((await send('<d:propfind xmlns:d="DAV:"><d:prop><d:displayname/></d:prop></d:propfind><extra/>')).status, 400);
        const ok = await send('<!-- a comment --><propfind xmlns="DAV:"><prop><current-user-principal/><x:unknown xmlns:x="urn:x"/></prop></propfind>');
        assert.strictEqual(ok.status, 207);
        const body = await ok.text();
        assert.match(body, /<d:href>\/dav\/principals\/alice@example.com\/<\/d:href>/);
        assert.match(body, /404 Not Found/);
        const names = await send('<propfind xmlns="DAV:"><propname/></propfind>');
        assert.match(await names.text(), /<d:current-user-principal\/>/);
        const all = await raw('/dav/principals/alice@example.com/', { method: 'PROPFIND', headers: { Depth: '0' } });
        assert.match(await all.text(), /<d:principal\/>/);
    });
});
