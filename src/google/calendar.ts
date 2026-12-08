/**
 * Google Calendar v3 (https://developers.google.com/calendar/api/v3/reference) over the account's calendars
 * (src/pim/store.ts), with the `oauth.google` option, on the paths /calendar/v3/ of the provider's HTTP server (the host
 * https://www.googleapis.com/calendar/v3 is moved there the way the Gmail API is). Authorized by the calendar,
 * calendar.readonly, calendar.events and calendar.events.readonly scopes.
 *
 * `primary` names the account's default calendar. Times are written in the event's zone with its offset; all-day events
 * have dates. A series is its iCalendar recurrence lines as stored, `singleEvents=true` expands it into instances
 * (`<series>_<YYYYMMDDTHHMMSSZ>`), changing an instance makes an exception and deleting one an EXDATE. A sync token
 * lists what changed since it, a deleted event as `status: cancelled`; one the change log no longer reaches is 410.
 */

import type http from 'node:http';
import type { IMAPServer } from '../server.js';
import type { OAuthProvider } from '../oauth/provider.js';
import { readRaw } from '../rest.js';
import { GmailError } from '../gmail/routes.js';
import { PimStore, type PimCollection, type PimItem } from '../pim/store.js';
import { RecurrenceError, expand, parseSeries, seriesLines } from '../pim/recurrence.js';
import { formatInZone, isUtc, wallToInstant } from '../pim/time.js';

const BODY_LIMIT = 1024 * 1024;
const PAGE_DEFAULT = 250;
const PAGE_MAX = 2500;
const SCOPE = 'https://www.googleapis.com/auth/';
const READ_SCOPES = ['calendar', 'calendar.readonly', 'calendar.events', 'calendar.events.readonly'].map(name => SCOPE + name);
const WRITE_SCOPES = ['calendar', 'calendar.events'].map(name => SCOPE + name);
// calendars themselves (create, rename, delete) need the full calendar scope
const CALENDAR_SCOPES = [SCOPE + 'calendar'];

export const CALENDAR_SCOPE_NAMES = ['calendar', 'calendar.readonly', 'calendar.events', 'calendar.events.readonly'];

const invalid = (message: string) => new GmailError(400, message, 'INVALID_ARGUMENT', 'invalid');
const notFound = () => new GmailError(404, 'Not Found', 'NOT_FOUND', 'notFound');
const forbidden = () => new GmailError(403, 'Request had insufficient authentication scopes.', 'PERMISSION_DENIED', 'insufficientPermissions');
const gone = () => new GmailError(410, 'Sync token is no longer valid, a full sync is required.', 'ABORTED', 'fullSyncRequired');

interface Answer {
    status: number;
    body?: unknown;
}

interface Request {
    method: string;
    segments: string[];
    query: URLSearchParams;
    body: Buffer;
}

const RESPONSE_IN: Record<string, string> = { needsAction: 'notResponded', accepted: 'accepted', tentative: 'tentativelyAccepted', declined: 'declined' };
const RESPONSE_OUT: Record<string, string> = {
    none: 'needsAction',
    notResponded: 'needsAction',
    accepted: 'accepted',
    tentativelyAccepted: 'tentative',
    declined: 'declined',
    organizer: 'accepted'
};

/** A Google event id: base32hex (0-9, a-v), 5 to 1024 characters */
const EVENT_ID = /^[0-9a-v]{5,1024}$/;
const INSTANCE = /^(.+)_(\d{8}T\d{6}Z)$/;

const stamp = (instant: number) =>
    new Date(instant)
        .toISOString()
        .replace(/[-:]/g, '')
        .replace(/\.\d{3}/, '');
const readStamp = (value: string) =>
    Date.parse(`${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 11)}:${value.slice(11, 13)}:${value.slice(13, 15)}Z`);

function readJson(request: Request): Record<string, any> {
    if (!request.body.length) {
        return {};
    }
    try {
        const parsed = JSON.parse(request.body.toString('utf-8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed;
        }
    } catch {
        // answered below
    }
    throw invalid('Invalid JSON payload received.');
}

/** A start or end of an event body: { date } or { dateTime, timeZone } */
function readBoundary(value: any, field: string, fallbackZone: string): { iso: string; date: boolean; zone: string } {
    if (value && typeof value.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.date)) {
        return { iso: value.date + 'T00:00:00.000Z', date: true, zone: 'UTC' };
    }
    if (!value || typeof value.dateTime !== 'string') {
        throw invalid(`Missing ${field} time.`);
    }
    const zone = typeof value.timeZone === 'string' && value.timeZone ? value.timeZone : fallbackZone;
    let instant: number | null;
    if (/(Z|[+-]\d{2}:\d{2})$/.test(value.dateTime)) {
        instant = Date.parse(value.dateTime);
    } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(value.dateTime)) {
        instant = wallToInstant(value.dateTime, zone);
    } else {
        instant = NaN;
    }
    if (instant === null) {
        throw invalid(`Invalid time zone definition for ${field} time.`);
    }
    if (Number.isNaN(instant)) {
        throw invalid(`Invalid ${field} time.`);
    }
    return { iso: new Date(instant).toISOString(), date: false, zone: isUtc(zone) ? 'UTC' : zone };
}

const EVENT_FIELDS = [
    'id',
    'summary',
    'description',
    'location',
    'start',
    'end',
    'recurrence',
    'attendees',
    'organizer',
    'transparency',
    'visibility',
    'reminders',
    'extendedProperties',
    'conferenceData',
    'iCalUID',
    'status',
    'colorId',
    'kind',
    'etag',
    'sequence'
];

class GoogleCalendar {
    server: IMAPServer;
    user: string;
    scopes: string[];
    pim: PimStore;

    constructor(server: IMAPServer, user: string, scopes: string[]) {
        this.server = server;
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
        const [root, ...rest] = request.segments;
        const write = request.method !== 'GET' && !(root === 'freeBusy' && request.method === 'POST');
        this.need(write ? WRITE_SCOPES : READ_SCOPES);
        if (root === 'users' && rest[0] === 'me' && rest[1] === 'calendarList') {
            return this.calendarList(request, rest.slice(2));
        }
        if (root === 'calendars') {
            return this.calendars(request, rest);
        }
        if (root === 'freeBusy' && rest.length === 0 && request.method === 'POST') {
            return this.freeBusy(request);
        }
        if (root === 'channels' && rest[0] === 'stop' && request.method === 'POST') {
            return { status: 204 };
        }
        throw notFound();
    }

    // -- calendars

    calendarOf(id: string): PimCollection {
        if (id === 'primary' || id.toLowerCase() === this.user.toLowerCase()) {
            return this.pim.primary('calendar');
        }
        try {
            return this.pim.collection(id, 'calendar');
        } catch {
            throw notFound();
        }
    }

    calendarId = (calendar: PimCollection) => (calendar.primary ? this.user : calendar.id);

    zoneOf = (calendar: PimCollection): string => calendar.data?.timeZone || 'UTC';

    calendarResource(calendar: PimCollection, entry: boolean): Record<string, unknown> {
        return {
            kind: entry ? 'calendar#calendarListEntry' : 'calendar#calendar',
            etag: `"${calendar.version}"`,
            id: this.calendarId(calendar),
            summary: calendar.primary ? this.user : calendar.name,
            ...(calendar.data?.description ? { description: calendar.data.description } : {}),
            timeZone: this.zoneOf(calendar),
            ...(entry
                ? {
                      accessRole: 'owner',
                      backgroundColor: '#9fe1e7',
                      foregroundColor: '#000000',
                      selected: true,
                      ...(calendar.primary ? { primary: true } : {})
                  }
                : {})
        };
    }

    calendarList(request: Request, rest: string[]): Answer {
        if (request.method !== 'GET') {
            throw new GmailError(405, 'Method not allowed');
        }
        if (!rest.length) {
            checkQuery(request.query, ['maxResults', 'pageToken', 'minAccessRole', 'showDeleted', 'showHidden']);
            const entries = this.pim.collections('calendar').map(calendar => this.calendarResource(calendar, true));
            return { status: 200, body: { kind: 'calendar#calendarList', etag: `"${this.pim.latest()}"`, ...pageOf(request, entries, 'items') } };
        }
        return { status: 200, body: this.calendarResource(this.calendarOf(rest[0]), true) };
    }

    calendars(request: Request, rest: string[]): Answer {
        if (!rest.length) {
            if (request.method !== 'POST') {
                throw new GmailError(405, 'Method not allowed');
            }
            this.need(CALENDAR_SCOPES);
            const body = readJson(request);
            if (typeof body.summary !== 'string' || !body.summary.trim()) {
                throw invalid('Missing title.');
            }
            const calendar = this.collectionCall(() => this.pim.createCollection('calendar', body.summary));
            this.pim.updateCollection(calendar.id, { data: calendarData(body) });
            return { status: 200, body: this.calendarResource(calendar, false) };
        }
        const calendar = this.calendarOf(rest[0]);
        if (rest.length === 1) {
            switch (request.method) {
                case 'GET':
                    return { status: 200, body: this.calendarResource(calendar, false) };
                case 'PATCH':
                case 'PUT': {
                    this.need(CALENDAR_SCOPES);
                    const body = readJson(request);
                    this.collectionCall(() =>
                        this.pim.updateCollection(calendar.id, {
                            name: typeof body.summary === 'string' && !calendar.primary ? body.summary : undefined,
                            data: calendarData(body)
                        })
                    );
                    return { status: 200, body: this.calendarResource(calendar, false) };
                }
                case 'DELETE':
                    this.need(CALENDAR_SCOPES);
                    if (calendar.primary) {
                        throw invalid('Cannot delete primary calendar.');
                    }
                    this.pim.deleteCollection(calendar.id);
                    return { status: 204 };
            }
            throw new GmailError(405, 'Method not allowed');
        }
        if (rest[1] !== 'events') {
            throw notFound();
        }
        if (rest.length === 2) {
            if (request.method === 'GET') {
                return this.listEvents(request, calendar);
            }
            if (request.method === 'POST') {
                return this.createEvent(request, calendar);
            }
            throw new GmailError(405, 'Method not allowed');
        }
        if (rest[2] === 'watch' && rest.length === 3 && request.method === 'POST') {
            return this.watch(request, calendar);
        }
        if (rest.length === 3) {
            return this.event(request, calendar, rest[2]);
        }
        throw notFound();
    }

    collectionCall<T>(fn: () => T): T {
        try {
            return fn();
        } catch (err) {
            if ((err as { code?: string }).code === 'INVALID') {
                throw invalid((err as Error).message);
            }
            if ((err as { code?: string }).code === 'ALREADYEXISTS') {
                throw new GmailError(409, 'A calendar with that title exists already.', 'ALREADY_EXISTS', 'duplicate');
            }
            throw err;
        }
    }

    // -- events

    eventResource(item: PimItem, calendar: PimCollection, instant?: { start: number; end: number }): Record<string, unknown> {
        const data = item.data;
        const zone = data.timeZone || this.zoneOf(calendar);
        const start = instant ? instant.start : Date.parse(data.start);
        const end = instant ? instant.end : Date.parse(data.end);
        const boundary = (value: number) =>
            data.allDay ? { date: new Date(value).toISOString().slice(0, 10) } : { dateTime: formatInZone(value, zone), timeZone: zone };
        const organizer = data.organizer || { address: this.user.toLowerCase(), name: null };
        const isOrganizer = organizer.address.toLowerCase() === this.user.toLowerCase();
        const own = isOrganizer ? 'organizer' : data.response || 'notResponded';
        const resource: Record<string, unknown> = {
            kind: 'calendar#event',
            etag: `"${item.version}"`,
            id: instant ? `${item.id}_${stamp(instant.start)}` : item.id,
            status: data.cancelled ? 'cancelled' : 'confirmed',
            htmlLink: `https://www.google.com/calendar/event?eid=${encodeURIComponent(item.id)}`,
            created: item.created,
            updated: item.updated,
            summary: data.title || '',
            ...(data.description ? { description: data.description } : {}),
            ...(data.location ? { location: data.location } : {}),
            creator: { email: organizer.address, ...(isOrganizer ? { self: true } : {}) },
            organizer: { email: organizer.address, ...(organizer.name ? { displayName: organizer.name } : {}), ...(isOrganizer ? { self: true } : {}) },
            start: boundary(start),
            end: boundary(end),
            iCalUID: data.uid || `${item.id}@imapkit`,
            sequence: 0,
            transparency: data.showAs === 'free' ? 'transparent' : 'opaque',
            visibility: data.sensitivity === 'private' || data.sensitivity === 'confidential' ? 'private' : 'default',
            reminders:
                data.reminder === null || data.reminder === undefined
                    ? { useDefault: true }
                    : { useDefault: false, overrides: [{ method: 'popup', minutes: data.reminder }] },
            eventType: 'default'
        };
        if (data.attendees && data.attendees.length) {
            resource.attendees = data.attendees.map((entry: any) => {
                const self = entry.address.toLowerCase() === this.user.toLowerCase();
                return {
                    email: entry.address,
                    ...(entry.name ? { displayName: entry.name } : {}),
                    ...(entry.address.toLowerCase() === organizer.address.toLowerCase() ? { organizer: true } : {}),
                    ...(self ? { self: true } : {}),
                    ...(entry.role === 'optional' ? { optional: true } : {}),
                    ...(entry.role === 'resource' ? { resource: true } : {}),
                    responseStatus: RESPONSE_OUT[self ? own : entry.response || 'none'] || 'needsAction',
                    ...(self && data.responseComment ? { comment: data.responseComment } : {})
                };
            });
        }
        if (data.recurrence && !instant) {
            resource.recurrence = data.recurrence;
        }
        if (instant || data.seriesId) {
            resource.recurringEventId = instant ? item.id : data.seriesId;
            const original = instant ? instant.start : Date.parse(data.originalStart);
            resource.originalStartTime = data.allDay
                ? { date: new Date(original).toISOString().slice(0, 10) }
                : { dateTime: formatInZone(original, zone), timeZone: zone };
        }
        if (data.googleProperties) {
            resource.extendedProperties = { private: data.googleProperties };
        }
        if (data.onlineMeeting) {
            const url = `https://meet.google.com/${item.id.slice(-10).toLowerCase()}`;
            resource.hangoutLink = url;
            resource.conferenceData = {
                entryPoints: [{ entryPointType: 'video', uri: url, label: url.replace('https://', '') }],
                conferenceSolution: { key: { type: 'hangoutsMeet' }, name: 'Google Meet' },
                conferenceId: item.id.slice(-10).toLowerCase()
            };
        }
        return resource;
    }

    /** Google event fields as the store's fields: only the fields present, so create and patch share it */
    eventData(body: Record<string, any>, calendar: PimCollection, current?: PimItem): Record<string, any> {
        for (const key of Object.keys(body)) {
            if (!EVENT_FIELDS.includes(key)) {
                throw invalid(`Invalid field: ${key}`);
            }
        }
        const data: Record<string, any> = {};
        const fallbackZone = current?.data.timeZone || this.zoneOf(calendar);
        if ('summary' in body) {
            data.title = String(body.summary ?? '');
        }
        if ('description' in body) {
            data.description = String(body.description ?? '');
        }
        if ('location' in body) {
            data.location = String(body.location ?? '');
        }
        if ('start' in body) {
            const start = readBoundary(body.start, 'start', fallbackZone);
            data.start = start.iso;
            data.allDay = start.date;
            data.timeZone = start.zone;
        }
        if ('end' in body) {
            data.end = readBoundary(body.end, 'end', data.timeZone || fallbackZone).iso;
        }
        if ('recurrence' in body) {
            if (body.recurrence === null || (Array.isArray(body.recurrence) && !body.recurrence.length)) {
                data.recurrence = undefined;
            } else {
                try {
                    data.recurrence = seriesLines(parseSeries(body.recurrence));
                } catch (err) {
                    throw invalid(`Invalid recurrence rule: ${(err as Error).message}`);
                }
            }
        }
        if ('attendees' in body) {
            if (!Array.isArray(body.attendees)) {
                throw invalid('Invalid attendees.');
            }
            data.attendees = body.attendees.map((entry: any) => {
                if (!entry || typeof entry.email !== 'string' || !entry.email.includes('@')) {
                    throw invalid('Invalid attendee email.');
                }
                const address = entry.email.toLowerCase();
                const previous = current?.data.attendees?.find((attendee: any) => attendee.address === address);
                const response = entry.responseStatus ? RESPONSE_IN[entry.responseStatus] : previous?.response || 'none';
                if (!response) {
                    throw invalid(`Invalid responseStatus: ${entry.responseStatus}`);
                }
                if (address === this.user.toLowerCase() && entry.responseStatus) {
                    data.response = response;
                    data.responseTime = this.pim.now();
                    if (typeof entry.comment === 'string') {
                        data.responseComment = entry.comment;
                    }
                }
                return {
                    address,
                    name: typeof entry.displayName === 'string' ? entry.displayName : null,
                    role: entry.resource ? 'resource' : entry.optional ? 'optional' : 'required',
                    response
                };
            });
        }
        if ('transparency' in body) {
            data.showAs = body.transparency === 'transparent' ? 'free' : 'busy';
        }
        if ('visibility' in body) {
            data.sensitivity = body.visibility === 'private' || body.visibility === 'confidential' ? 'private' : 'normal';
        }
        if ('reminders' in body) {
            const overrides = body.reminders && !body.reminders.useDefault ? body.reminders.overrides || [] : null;
            data.reminder = overrides && overrides.length ? Number(overrides[0].minutes) || 0 : null;
        }
        if ('extendedProperties' in body) {
            const own = body.extendedProperties && body.extendedProperties.private;
            data.googleProperties = own && typeof own === 'object' ? { ...(current?.data.googleProperties || {}), ...own } : undefined;
        }
        if (body.conferenceData && body.conferenceData.createRequest) {
            data.onlineMeeting = true;
        }
        if ('iCalUID' in body) {
            data.uid = String(body.iCalUID);
        }
        return data;
    }

    createEvent(request: Request, calendar: PimCollection): Answer {
        checkQuery(request.query, ['sendUpdates', 'conferenceDataVersion', 'sendNotifications', 'supportsAttachments', 'maxAttendees']);
        const body = readJson(request);
        const data = this.eventData(body, calendar);
        if (!data.start || !data.end) {
            throw invalid('Missing time.');
        }
        if (Date.parse(data.end) < Date.parse(data.start)) {
            throw invalid('The specified time range is empty.');
        }
        if (body.id !== undefined && (typeof body.id !== 'string' || !EVENT_ID.test(body.id))) {
            throw invalid('Invalid resource id value.');
        }
        if (!data.organizer) {
            data.organizer = { address: this.user.toLowerCase(), name: null };
            data.response = 'organizer';
        }
        let item: PimItem;
        try {
            item = this.pim.createItem(calendar.id, data, body.id);
        } catch (err) {
            if ((err as { code?: string }).code === 'ALREADYEXISTS') {
                throw new GmailError(409, 'The requested identifier already exists.', 'ALREADY_EXISTS', 'duplicate');
            }
            throw err;
        }
        return { status: 200, body: this.eventResource(item, calendar) };
    }

    /** An event of the calendar, or an instance of one of its series */
    eventOf(calendar: PimCollection, id: string): { item: PimItem; instant?: { start: number; end: number } } {
        const own = this.pim.state.items[id];
        if (own && own.collection === calendar.id && own.kind === 'event') {
            return { item: own };
        }
        const instance = INSTANCE.exec(id);
        const master = instance && this.pim.state.items[instance[1]];
        if (master && master.collection === calendar.id && master.data.recurrence) {
            const start = readStamp(instance[2]);
            const match = this.instances(master, start, start + 1).find(entry => entry.start === start);
            if (match) {
                return { item: master, instant: match };
            }
        }
        throw notFound();
    }

    instances(item: PimItem, from: number, to: number): { start: number; end: number }[] {
        try {
            return expand(parseSeries(item.data.recurrence), Date.parse(item.data.start), Date.parse(item.data.end), from, to);
        } catch (err) {
            if (err instanceof RecurrenceError) {
                return [{ start: Date.parse(item.data.start), end: Date.parse(item.data.end) }];
            }
            throw err;
        }
    }

    event(request: Request, calendar: PimCollection, id: string): Answer {
        const { item, instant } = this.eventOf(calendar, id);
        switch (request.method) {
            case 'GET':
                return { status: 200, body: this.eventResource(item, calendar, instant) };
            case 'PATCH':
            case 'PUT': {
                const body = readJson(request);
                delete body.id;
                if (instant) {
                    return this.changeInstance(calendar, item, instant, body);
                }
                const data = this.eventData(body, calendar, item);
                if (Date.parse(data.end ?? item.data.end) < Date.parse(data.start ?? item.data.start)) {
                    throw invalid('The specified time range is empty.');
                }
                return { status: 200, body: this.eventResource(this.pim.updateItem(item.id, data), calendar) };
            }
            case 'DELETE':
                if (instant) {
                    // one instance of a series: an EXDATE on the series
                    const series = parseSeries(item.data.recurrence);
                    series.exdates.push(instant.start);
                    this.pim.updateItem(item.id, { recurrence: seriesLines(series) });
                } else {
                    this.pim.deleteItem(item.id);
                }
                return { status: 204 };
        }
        throw new GmailError(405, 'Method not allowed');
    }

    /** A change to one instance: the instance leaves the series (EXDATE) and stays as an exception of it */
    changeInstance(calendar: PimCollection, master: PimItem, instant: { start: number; end: number }, body: Record<string, any>): Answer {
        const series = parseSeries(master.data.recurrence);
        series.exdates.push(instant.start);
        this.pim.updateItem(master.id, { recurrence: seriesLines(series) });
        const base: Record<string, any> = { ...master.data };
        delete base.recurrence;
        const data: Record<string, any> = {
            ...base,
            start: new Date(instant.start).toISOString(),
            end: new Date(instant.end).toISOString(),
            ...this.eventData(body, calendar, master),
            seriesId: master.id,
            originalStart: new Date(instant.start).toISOString()
        };
        delete data.recurrence;
        const exception = this.pim.createItem(calendar.id, data, `${master.id}_${stamp(instant.start)}`);
        return { status: 200, body: this.eventResource(exception, calendar) };
    }

    listEvents(request: Request, calendar: PimCollection): Answer {
        checkQuery(request.query, [
            'timeMin',
            'timeMax',
            'singleEvents',
            'orderBy',
            'maxResults',
            'pageToken',
            'syncToken',
            'showDeleted',
            'iCalUID',
            'timeZone',
            'showHiddenInvitations'
        ]);
        const query = request.query;
        const token = query.get('syncToken');
        if (token !== null) {
            for (const name of ['timeMin', 'timeMax', 'orderBy', 'iCalUID', 'q']) {
                if (query.has(name)) {
                    throw invalid(`The ${name} parameter can not be used together with syncToken.`);
                }
            }
            return this.syncChanges(request, calendar, token);
        }
        const single = query.get('singleEvents') === 'true';
        if (query.get('orderBy') === 'startTime' && !single) {
            throw invalid('The requested ordering is not available for the particular query.');
        }
        if (query.has('orderBy') && !['startTime', 'updated'].includes(query.get('orderBy') as string)) {
            throw invalid('Invalid value for orderBy.');
        }
        const from = instantParam(query.get('timeMin'), 'timeMin', -Infinity);
        const to = instantParam(query.get('timeMax'), 'timeMax', Infinity);
        const uid = query.get('iCalUID');
        const entries: { start: number; resource: Record<string, unknown> }[] = [];
        for (const item of this.pim.items(calendar.id)) {
            if (uid !== null && (item.data.uid || `${item.id}@imapkit`) !== uid) {
                continue;
            }
            if (item.data.recurrence) {
                const instances = this.instances(item, from === -Infinity ? 0 : from, to === Infinity ? Date.parse('2100-01-01T00:00:00Z') : to);
                if (single) {
                    entries.push(...instances.map(instant => ({ start: instant.start, resource: this.eventResource(item, calendar, instant) })));
                } else if (instances.length) {
                    entries.push({ start: Date.parse(item.data.start), resource: this.eventResource(item, calendar) });
                }
                continue;
            }
            const start = Date.parse(item.data.start);
            if (start < to && Math.max(Date.parse(item.data.end), start + 1) > from) {
                entries.push({ start, resource: this.eventResource(item, calendar) });
            }
        }
        entries.sort((a, b) => a.start - b.start);
        const page = pageOf(
            request,
            entries.map(entry => entry.resource),
            'items'
        );
        return {
            status: 200,
            body: { ...listHeader(calendar, this), ...page, ...(page.nextPageToken ? {} : { nextSyncToken: syncToken(calendar.id, this.pim.latest()) }) }
        };
    }

    syncChanges(request: Request, calendar: PimCollection, token: string): Answer {
        const state = readSyncToken(token);
        const changes = state && state.c === calendar.id ? this.pim.changesSince(calendar.id, state.s) : null;
        if (!changes) {
            throw gone();
        }
        const resources = [
            ...changes.changed.map(item => this.eventResource(item, calendar)),
            ...changes.deleted.map(id => ({ kind: 'calendar#event', etag: `"0"`, id, status: 'cancelled' }))
        ];
        const page = pageOf(request, resources, 'items');
        return {
            status: 200,
            body: { ...listHeader(calendar, this), ...page, ...(page.nextPageToken ? {} : { nextSyncToken: syncToken(calendar.id, changes.seq) }) }
        };
    }

    watch(request: Request, calendar: PimCollection): Answer {
        const body = readJson(request);
        if (typeof body.id !== 'string' || body.type !== 'web_hook' || typeof body.address !== 'string' || !body.address.startsWith('https://')) {
            throw invalid('A channel needs an id, type web_hook and an https address.');
        }
        const ttl = Math.min(Number(body.params && body.params.ttl) || 604800, 2592000);
        return {
            status: 200,
            body: {
                kind: 'api#channel',
                id: body.id,
                resourceId: `${calendar.id}-events`,
                resourceUri: `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(this.calendarId(calendar))}/events?alt=json`,
                ...(body.token ? { token: body.token } : {}),
                expiration: String(this.server.now().getTime() + ttl * 1000)
            }
        };
    }

    freeBusy(request: Request): Answer {
        const body = readJson(request);
        const from = instantParam(body.timeMin, 'timeMin', NaN);
        const to = instantParam(body.timeMax, 'timeMax', NaN);
        if (Number.isNaN(from) || Number.isNaN(to) || to <= from || !Array.isArray(body.items) || !body.items.length || body.items.length > 50) {
            throw invalid('freeBusy needs timeMin, timeMax and 1 to 50 items.');
        }
        const calendars: Record<string, unknown> = {};
        for (const entry of body.items) {
            const id = String(entry && entry.id);
            if (id in calendars) {
                continue;
            }
            const owner = id === 'primary' ? this.user : Object.keys(this.server.users || {}).find(name => name.toLowerCase() === id.toLowerCase());
            if (!owner) {
                calendars[id] = { busy: [], errors: [{ domain: 'global', reason: 'notFound' }] };
                continue;
            }
            const busy = this.server.withStore(this.server.getStore(owner), () => {
                const view = new GoogleCalendar(this.server, owner, this.scopes);
                const primary = view.pim.primary('calendar');
                const slots: { start: number; end: number }[] = [];
                for (const item of view.pim.items(primary.id)) {
                    if (item.data.showAs === 'free' || item.data.cancelled) {
                        continue;
                    }
                    const spans = item.data.recurrence
                        ? view.instances(item, from, to)
                        : [{ start: Date.parse(item.data.start), end: Date.parse(item.data.end) }];
                    slots.push(...spans.filter(span => span.start < to && span.end > from));
                }
                return slots.sort((a, b) => a.start - b.start);
            });
            calendars[id] = { busy: busy.map(span => ({ start: new Date(span.start).toISOString(), end: new Date(span.end).toISOString() })) };
        }
        return { status: 200, body: { kind: 'calendar#freeBusy', timeMin: new Date(from).toISOString(), timeMax: new Date(to).toISOString(), calendars } };
    }
}

function calendarData(body: Record<string, any>): Record<string, any> {
    const data: Record<string, any> = {};
    if ('description' in body) {
        data.description = body.description ? String(body.description) : undefined;
    }
    if ('timeZone' in body) {
        if (body.timeZone && wallToInstant('2024-01-01T00:00:00', String(body.timeZone)) === null) {
            throw invalid('Invalid time zone.');
        }
        data.timeZone = body.timeZone ? String(body.timeZone) : undefined;
    }
    return data;
}

const listHeader = (calendar: PimCollection, view: GoogleCalendar) => ({
    kind: 'calendar#events',
    etag: `"${view.pim.latest()}"`,
    summary: calendar.primary ? view.user : calendar.name,
    updated: calendar.updated,
    timeZone: view.zoneOf(calendar),
    accessRole: 'owner',
    defaultReminders: []
});

function checkQuery(query: URLSearchParams, allowed: string[]): void {
    for (const name of query.keys()) {
        if (!allowed.includes(name)) {
            throw invalid(`Invalid parameter: ${name}`);
        }
    }
}

function instantParam(value: unknown, name: string, fallback: number): number {
    if (value === null || value === undefined) {
        return fallback;
    }
    const parsed = typeof value === 'string' && /(Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) : NaN;
    if (Number.isNaN(parsed)) {
        throw invalid(`Invalid ${name}: an RFC 3339 time with an offset is required.`);
    }
    return parsed;
}

/** One page of a list (maxResults, pageToken) */
function pageOf(request: Request, items: unknown[], key: string): Record<string, unknown> {
    const size = request.query.has('maxResults') ? Number(request.query.get('maxResults')) : PAGE_DEFAULT;
    if (!Number.isInteger(size) || size < 1) {
        throw invalid('Invalid value for maxResults.');
    }
    const token = request.query.get('pageToken');
    const offset = token === null ? 0 : Number(Buffer.from(token, 'base64url').toString('utf-8'));
    if (!Number.isInteger(offset) || offset < 0) {
        throw invalid('Invalid page token.');
    }
    const end = offset + Math.min(size, PAGE_MAX);
    return { [key]: items.slice(offset, end), ...(end < items.length ? { nextPageToken: Buffer.from(String(end)).toString('base64url') } : {}) };
}

const syncToken = (calendar: string, seq: number) => Buffer.from(JSON.stringify({ c: calendar, s: seq })).toString('base64url');

function readSyncToken(token: string): { c: string; s: number } | null {
    try {
        const state = JSON.parse(Buffer.from(token, 'base64url').toString('utf-8'));
        return state && typeof state.c === 'string' && Number.isInteger(state.s) ? state : null;
    } catch {
        return null;
    }
}

/**
 * Answers a Google Calendar request (its path starts with /calendar/v3/)
 */
export async function handleGoogleCalendar(server: IMAPServer, provider: OAuthProvider, req: http.IncomingMessage, url: URL): Promise<Answer> {
    try {
        let segments: string[];
        try {
            segments = url.pathname
                .replace(/^\/calendar\/v3\//, '')
                .split('/')
                .map(decodeURIComponent);
        } catch {
            throw invalid('Invalid escape in the path');
        }
        const token = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '')?.[1];
        const record = token ? provider.tokens.get(token) : undefined;
        if (!record || provider.tokenProblem(record) || record.serviceAccount) {
            throw new GmailError(401, 'Request had invalid authentication credentials.', 'UNAUTHENTICATED', 'authError');
        }
        const scopes = record.scope.filter(scope => READ_SCOPES.includes(scope));
        if (!scopes.length) {
            throw forbidden();
        }
        provider.emit('access', { via: 'google-calendar', client: record.clientId, user: record.user, result: 'ok', reason: null });
        const body = await readRaw(req, BODY_LIMIT, () => new GmailError(413, 'Request payload size exceeds the limit', 'INVALID_ARGUMENT', 'uploadTooLarge'));
        return server.withStore(server.getStore(record.user), () =>
            new GoogleCalendar(server, record.user, scopes).route({ method: (req.method || 'GET').toUpperCase(), segments, query: url.searchParams, body })
        );
    } catch (err) {
        req.resume();
        if (err instanceof GmailError) {
            return { status: err.code, body: err.body() };
        }
        throw err;
    }
}
