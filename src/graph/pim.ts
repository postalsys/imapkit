/**
 * Microsoft Graph calendars, contacts and To Do (https://learn.microsoft.com/graph/api/resources/calendar,
 * .../resources/contact, .../resources/todo) over the account's calendars, contacts and tasks (src/pim/store.ts), with
 * the `oauth.microsoft` option. Authorized by the Calendars.*, Contacts.* and Tasks.* scopes, apart from Mail.*.
 *
 * Times are UTC on the wire (what `Prefer: outlook.timezone="UTC"` asks for, and Graph's own default), written the way
 * Graph writes them: a wall time with seven fraction digits and the zone beside it. An event keeps the zone it was
 * written in as originalStartTimeZone. Recurring events are expanded in calendarView (daily, weekly, absolute monthly
 * and yearly patterns); calendarView delta, contact folder delta and task delta are cut from the account's change log.
 * Strict like the rest of the emulator: an unknown property, query option or filter is an error.
 */

import { PimStore, type PimItem } from '../pim/store.js';
import { inRange, isUtc, seriesZone, wallInstant, wallToInstant, zoneOffset } from '../pim/time.js';
import { RecurrenceError, expand, parseSeries, seriesLines, type Occurrence, type Rule } from '../pim/recurrence.js';
import type { IMAPServer } from '../server.js';
import { select } from './resource.js';
import { GRAPH_ORIGIN, PAGE_DEFAULT, PAGE_MAX, GraphError, accessDenied, badRequest, itemNotFound, readJson, type Answer, type Request } from './http.js';
const PHOTO_LIMIT = 4 * 1024 * 1024;

export interface PimPermissions {
    calendarsRead: boolean;
    calendarsWrite: boolean;
    contactsRead: boolean;
    contactsWrite: boolean;
    tasksRead: boolean;
    tasksWrite: boolean;
}

export const PIM_ROOTS = ['calendars', 'calendar', 'calendarView', 'events', 'contactFolders', 'contacts', 'todo'];

/** The permissions the scopes of a token give (scope names without the resource prefix) */
export function pimPermissions(scopes: string[]): PimPermissions {
    const has = (...names: string[]) => scopes.some(scope => names.includes(scope));
    return {
        calendarsRead: has('Calendars.Read', 'Calendars.ReadWrite', '.default'),
        calendarsWrite: has('Calendars.ReadWrite', '.default'),
        contactsRead: has('Contacts.Read', 'Contacts.ReadWrite', '.default'),
        contactsWrite: has('Contacts.ReadWrite', '.default'),
        tasksRead: has('Tasks.Read', 'Tasks.ReadWrite', '.default'),
        tasksWrite: has('Tasks.ReadWrite', '.default')
    };
}

const notAllowed = () => new GraphError(405, 'ErrorInvalidRequest', 'The OData request is not supported.');
const syncStateNotFound = () => new GraphError(410, 'SyncStateNotFound', 'The sync state generation is not found. Please restart sync.');

type PimRequest = Request;
type PimAnswer = Answer;

// -- times

/** A Graph dateTimeTimeZone, written in UTC */
const graphTime = (iso: string) => ({ dateTime: iso.replace(/\.\d{3}Z$/, '').replace(/Z$/, '') + '.0000000', timeZone: 'UTC' });

/** A Graph dateTimeTimeZone as an ISO instant: a wall time in the named zone (IANA names and UTC) */
function readTime(value: unknown, field: string): { iso: string; zone: string } {
    const entry = value as { dateTime?: unknown; timeZone?: unknown } | null;
    if (!entry || typeof entry.dateTime !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(entry.dateTime)) {
        throw badRequest(`${field} needs a dateTime like 2024-01-01T09:00:00 and a timeZone.`, 'ErrorInvalidRequest');
    }
    const zone = typeof entry.timeZone === 'string' && entry.timeZone ? entry.timeZone : 'UTC';
    const instant = wallToInstant(entry.dateTime, zone);
    if (instant === null) {
        throw badRequest(
            `A valid TimeZone value must be specified. The following TimeZone value is not supported: '${zone}'.`,
            'TimeZoneNotSupportedException'
        );
    }
    return { iso: new Date(instant).toISOString(), zone: isUtc(zone) ? 'UTC' : zone };
}

/** startDateTime and endDateTime, the second after the first */
function readWindow(request: PimRequest): [number, number] {
    const from = readInstant(request.query.get('startDateTime'), 'startDateTime');
    const to = readInstant(request.query.get('endDateTime'), 'endDateTime');
    if (to <= from) {
        throw badRequest('The end of the time window must be after its start.', 'ErrorInvalidParameter');
    }
    return [from, to];
}

/** A query parameter instant (startDateTime, endDateTime): ISO with an offset or Z, or a wall time read as UTC */
function readInstant(value: string | null, name: string): number {
    const parsed = value ? Date.parse(/(Z|[+-]\d{2}:\d{2})$/.test(value) ? value : value + 'Z') : NaN;
    if (Number.isNaN(parsed) || !inRange(parsed)) {
        throw badRequest(
            `This request requires a time window specified by the query string parameters StartDateTime and EndDateTime.`,
            'ErrorInvalidParameter'
        );
    }
    return parsed;
}

// -- query options

const OPTIONS: Record<string, string[]> = {
    list: ['$top', '$skip', '$select', '$expand', '$filter', '$count', '$orderby'],
    view: ['startDateTime', 'endDateTime', '$top', '$skip', '$select', '$expand'],
    delta: ['startDateTime', 'endDateTime', '$deltatoken', '$skiptoken', '$select', '$expand'],
    one: ['$select', '$expand']
};

function checkQuery(query: URLSearchParams, allowed: string[]): void {
    for (const name of query.keys()) {
        if (!allowed.includes(name)) {
            throw badRequest(`Query option '${name}' is not allowed.`, 'BadRequest');
        }
    }
}

const selectedFields = (query: URLSearchParams): string[] | null => {
    const value = query.get('$select');
    return value ? value.split(',').map(field => field.trim()) : null;
};

/** The extended properties $expand asks for: singleValueExtendedProperties($filter=id eq '<id>') */
function expandedProperties(query: URLSearchParams, extra: string[] = []): { property: string | null; extra: string[] } {
    const value = query.get('$expand');
    if (!value) {
        return { property: null, extra: [] };
    }
    const property = /^singleValueExtendedProperties\(\$filter=id eq '((?:[^']|'')+)'\)$/.exec(value.trim());
    if (property) {
        return { property: property[1].replace(/''/g, "'"), extra: [] };
    }
    if (extra.includes(value.trim())) {
        return { property: null, extra: [value.trim()] };
    }
    throw badRequest(`Parsing OData Select and Expand failed: Could not find a property named '${value.split('(')[0]}'.`, 'BadRequest');
}

const pageSize = (request: PimRequest, fallback = PAGE_DEFAULT): number => {
    const top = request.query.get('$top');
    const preferred = /odata\.maxpagesize=(\d+)/.exec(request.prefer)?.[1];
    const size = top !== null ? Number(top) : preferred ? Number(preferred) : fallback;
    if (!Number.isInteger(size) || size < 1) {
        throw badRequest(`Invalid value '${top}' for query option $top.`);
    }
    return Math.min(size, PAGE_MAX);
};

/** One page of a listing, with @odata.nextLink to the next one ($skip) */
function page(request: PimRequest, items: Record<string, unknown>[], fallback = PAGE_DEFAULT): Record<string, unknown> {
    const size = pageSize(request, fallback);
    const skip = Number(request.query.get('$skip') || 0);
    if (!Number.isInteger(skip) || skip < 0) {
        throw badRequest(`Invalid value for query option $skip.`);
    }
    const body: Record<string, unknown> = { value: items.slice(skip, skip + size) };
    if (skip + size < items.length) {
        const next = new URLSearchParams(request.query);
        next.set('$skip', String(skip + size));
        body['@odata.nextLink'] = `${GRAPH_ORIGIN}${request.path}?${next}`;
    }
    return body;
}

const changeKey = (item: { id: string; version: number }) => Buffer.from(`${item.id}:${item.version}`).toString('base64');

function writableOnly(body: Record<string, unknown>, writable: string[], type: string): void {
    for (const key of Object.keys(body)) {
        if (!writable.includes(key) && !key.startsWith('@odata.')) {
            throw badRequest(`Property '${key}' does not exist on type 'microsoft.graph.${type}'.`, 'RequestBodyRead');
        }
    }
}

// -- events

const EVENT_FIELDS = [
    'subject',
    'body',
    'start',
    'end',
    'isAllDay',
    'location',
    'attendees',
    'showAs',
    'sensitivity',
    'isReminderOn',
    'reminderMinutesBeforeStart',
    'categories',
    'recurrence',
    'isOnlineMeeting',
    'onlineMeetingProvider',
    'singleValueExtendedProperties',
    'transactionId',
    'importance',
    'organizer',
    'iCalUId'
];

const RESPONSE = ['none', 'organizer', 'tentativelyAccepted', 'accepted', 'declined', 'notResponded'];

/** Graph event fields as the store's fields: only the fields present, so create and update share it */
function eventData(body: Record<string, any>, account: string): Record<string, any> {
    writableOnly(body, EVENT_FIELDS, 'event');
    const data: Record<string, any> = {};
    if ('subject' in body) {
        data.title = String(body.subject ?? '');
    }
    if ('body' in body) {
        data.description = body.body && typeof body.body.content === 'string' ? body.body.content : '';
    }
    if ('location' in body) {
        data.location = body.location && typeof body.location.displayName === 'string' ? body.location.displayName : '';
    }
    if ('start' in body) {
        const start = readTime(body.start, 'start');
        data.start = start.iso;
        data.timeZone = start.zone;
    }
    if ('end' in body) {
        data.end = readTime(body.end, 'end').iso;
    }
    if ('isAllDay' in body) {
        data.allDay = !!body.isAllDay;
    }
    if ('attendees' in body) {
        if (!Array.isArray(body.attendees)) {
            throw badRequest('attendees is a collection.', 'RequestBodyRead');
        }
        data.attendees = body.attendees.map((entry: any) => {
            const email = entry && entry.emailAddress;
            if (!email || typeof email.address !== 'string' || !email.address.includes('@')) {
                throw badRequest('An attendee needs an emailAddress with an address.', 'ErrorInvalidRecipients');
            }
            return {
                address: email.address.toLowerCase(),
                name: typeof email.name === 'string' ? email.name : null,
                role: ['optional', 'resource'].includes(entry.type) ? entry.type : 'required',
                response: entry.status && RESPONSE.includes(entry.status.response) ? entry.status.response : 'none'
            };
        });
    }
    if ('organizer' in body) {
        const email = body.organizer && body.organizer.emailAddress;
        if (!email || typeof email.address !== 'string') {
            throw badRequest('organizer needs an emailAddress.', 'RequestBodyRead');
        }
        data.organizer = { address: email.address.toLowerCase(), name: typeof email.name === 'string' ? email.name : null };
        data.response = data.organizer.address === account.toLowerCase() ? 'organizer' : 'notResponded';
    }
    for (const [field, values] of [
        ['showAs', ['free', 'tentative', 'busy', 'oof', 'workingElsewhere', 'unknown']],
        ['sensitivity', ['normal', 'personal', 'private', 'confidential']],
        ['importance', ['low', 'normal', 'high']]
    ] as const) {
        if (field in body) {
            if (!(values as readonly string[]).includes(body[field])) {
                throw badRequest(`Cannot convert the literal '${body[field]}' to the expected type 'microsoft.graph.${field}'.`, 'RequestBodyRead');
            }
            data[field] = body[field];
        }
    }
    if ('isReminderOn' in body) {
        data.reminder = body.isReminderOn ? (data.reminder ?? 15) : null;
    }
    if ('reminderMinutesBeforeStart' in body) {
        data.reminder = Number(body.reminderMinutesBeforeStart) || 0;
    }
    if ('categories' in body) {
        data.categories = Array.isArray(body.categories) ? body.categories.map(String) : [];
    }
    if ('recurrence' in body) {
        data.recurrence = body.recurrence ? graphToLines(body.recurrence, data.timeZone || 'UTC') : null;
    }
    if ('isOnlineMeeting' in body) {
        data.onlineMeeting = !!body.isOnlineMeeting;
    }
    if ('onlineMeetingProvider' in body) {
        data.onlineMeetingProvider = String(body.onlineMeetingProvider);
    }
    if ('singleValueExtendedProperties' in body) {
        data.properties = extendedProperties(body.singleValueExtendedProperties);
    }
    if ('transactionId' in body) {
        data.transactionId = String(body.transactionId);
    }
    if ('iCalUId' in body) {
        data.uid = String(body.iCalUId);
    }
    return data;
}

function extendedProperties(value: unknown): Record<string, string> {
    if (!Array.isArray(value)) {
        throw badRequest('singleValueExtendedProperties is a collection.', 'RequestBodyRead');
    }
    const out: Record<string, string> = {};
    for (const entry of value) {
        if (!entry || typeof entry.id !== 'string' || typeof entry.value !== 'string') {
            throw badRequest('An extended property has an id and a string value.', 'RequestBodyRead');
        }
        out[entry.id] = entry.value;
    }
    return out;
}

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const INDEX: Record<string, number> = { first: 1, second: 2, third: 3, fourth: 4, last: -1 };
const invalidRecurrence = (message: string) => badRequest(message, 'ErrorInvalidRecurrence');

/** A Graph patternedRecurrence as the store's recurrence lines (RRULE); an endDate is the end of that day in `zone` */
function graphToLines(value: any, zone: string): string[] {
    const pattern = value && value.pattern;
    const range = value && value.range;
    if (!pattern || !range) {
        throw invalidRecurrence('A recurrence has a pattern and a range.');
    }
    const interval = pattern.interval === undefined ? 1 : Number(pattern.interval);
    if (!Number.isInteger(interval) || interval < 1) {
        throw invalidRecurrence('The recurrence interval is a positive number.');
    }
    const weekdays = (): number[] => {
        if (!Array.isArray(pattern.daysOfWeek) || !pattern.daysOfWeek.length || !pattern.daysOfWeek.every((day: string) => WEEKDAYS.includes(day))) {
            throw invalidRecurrence('The pattern lists daysOfWeek.');
        }
        return pattern.daysOfWeek.map((day: string) => WEEKDAYS.indexOf(day));
    };
    const ordinal = (): number => {
        const index = INDEX[pattern.index || 'first'];
        if (!index) {
            throw invalidRecurrence(`Invalid recurrence index '${pattern.index}'.`);
        }
        return index;
    };
    const number = (field: string, max: number): number => {
        const result = Number(pattern[field]);
        if (!Number.isInteger(result) || result < 1 || result > max) {
            throw invalidRecurrence(`The pattern needs ${field}.`);
        }
        return result;
    };
    let rule: Rule;
    switch (pattern.type) {
        case 'daily':
            rule = { freq: 'DAILY', interval };
            break;
        case 'weekly':
            rule = { freq: 'WEEKLY', interval, byDay: weekdays().map(day => ({ day })) };
            break;
        case 'absoluteMonthly':
            rule = { freq: 'MONTHLY', interval, byMonthDay: [number('dayOfMonth', 31)] };
            break;
        case 'relativeMonthly': {
            const index = ordinal();
            rule = { freq: 'MONTHLY', interval, byDay: weekdays().map(day => ({ day, ordinal: index })) };
            break;
        }
        case 'absoluteYearly':
            rule = { freq: 'YEARLY', interval, byMonth: [number('month', 12)], byMonthDay: [number('dayOfMonth', 31)] };
            break;
        case 'relativeYearly': {
            const index = ordinal();
            rule = { freq: 'YEARLY', interval, byMonth: [number('month', 12)], byDay: weekdays().map(day => ({ day, ordinal: index })) };
            break;
        }
        default:
            throw invalidRecurrence(`Unsupported recurrence pattern '${pattern.type}'.`);
    }
    switch (range.type) {
        case 'endDate':
            if (typeof range.endDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(range.endDate)) {
                throw invalidRecurrence('An endDate range needs an endDate.');
            }
            rule.until = lastInstantOf(
                range.endDate,
                typeof range.recurrenceTimeZone === 'string' && range.recurrenceTimeZone ? range.recurrenceTimeZone : zone
            );
            break;
        case 'numbered':
            rule.count = Number(range.numberOfOccurrences);
            if (!Number.isInteger(rule.count) || rule.count < 1) {
                throw invalidRecurrence('A numbered range needs numberOfOccurrences.');
            }
            break;
        case 'noEnd':
            break;
        default:
            throw invalidRecurrence('A recurrence range is endDate, noEnd or numbered.');
    }
    return seriesLines({ rule, exdates: [] });
}

/** The last second of a date (2024-05-31) in a zone; in UTC for a zone Intl does not know */
function lastInstantOf(date: string, zone: string): number {
    const wall = Date.parse(date + 'T23:59:59Z');
    try {
        return wallInstant(wall, zone);
    } catch {
        return wall;
    }
}

/** The wall time of an instant in a zone, as the instant it would be in UTC; UTC for a zone Intl does not know */
function wallOf(instant: number, zone: string): number {
    try {
        return instant + zoneOffset(instant, zone);
    } catch {
        return instant;
    }
}

/** The store's recurrence lines as a Graph patternedRecurrence, its days and dates on the wall clock of `zone` */
function linesToGraph(lines: string[], start: string, zone: string): Record<string, unknown> {
    const { rule } = parseSeries(lines);
    const begin = new Date(wallOf(Date.parse(start), zone));
    const days = (rule.byDay || [{ day: begin.getUTCDay() }]).map(entry => WEEKDAYS[entry.day]);
    const ordinal = rule.byDay?.[0]?.ordinal;
    const index = ordinal === undefined ? 'first' : (Object.keys(INDEX).find(name => INDEX[name] === ordinal) ?? 'first');
    const dayOfMonth = rule.byMonthDay?.[0] ?? begin.getUTCDate();
    const month = rule.byMonth?.[0] ?? begin.getUTCMonth() + 1;
    const relative = ordinal !== undefined;
    const pattern: Record<string, unknown> = {
        type: '',
        interval: rule.interval,
        month: 0,
        dayOfMonth: 0,
        daysOfWeek: [],
        firstDayOfWeek: 'sunday',
        index: 'first'
    };
    switch (rule.freq) {
        case 'DAILY':
            pattern.type = 'daily';
            break;
        case 'WEEKLY':
            Object.assign(pattern, { type: 'weekly', daysOfWeek: days });
            break;
        case 'MONTHLY':
            Object.assign(pattern, relative ? { type: 'relativeMonthly', daysOfWeek: days, index } : { type: 'absoluteMonthly', dayOfMonth });
            break;
        case 'YEARLY':
            Object.assign(pattern, relative ? { type: 'relativeYearly', month, daysOfWeek: days, index } : { type: 'absoluteYearly', month, dayOfMonth });
            break;
    }
    const range = {
        type: rule.count !== undefined ? 'numbered' : rule.until !== undefined ? 'endDate' : 'noEnd',
        startDate: begin.toISOString().slice(0, 10),
        endDate: rule.until !== undefined ? new Date(wallOf(rule.until, zone)).toISOString().slice(0, 10) : '0001-01-01',
        recurrenceTimeZone: zone,
        numberOfOccurrences: rule.count ?? 0
    };
    return { pattern, range };
}

/** The occurrences of a series that overlap a window, in order */
function occurrences(item: PimItem, from: number, to: number): Occurrence[] {
    try {
        return expand(parseSeries(item.data.recurrence), Date.parse(item.data.start), Date.parse(item.data.end), from, to, undefined, seriesZone(item));
    } catch (err) {
        if (err instanceof RecurrenceError) {
            // a series the provider stored in a form this subset does not read is shown as its first occurrence
            return [{ start: Date.parse(item.data.start), end: Date.parse(item.data.end), index: 0 }].filter(entry => entry.start < to && entry.end > from);
        }
        throw err;
    }
}

const occurrenceId = (item: PimItem, occurrence: Occurrence) => `${item.id}_${occurrence.index.toString(16).padStart(4, '0')}`;

class PimGraph {
    server: IMAPServer;
    user: string;
    permissions: PimPermissions;
    pim: PimStore;

    constructor(server: IMAPServer, user: string, permissions: PimPermissions) {
        this.server = server;
        this.user = user;
        this.permissions = permissions;
        this.pim = new PimStore(server);
    }

    need(right: keyof PimPermissions): void {
        if (!this.permissions[right]) {
            throw accessDenied();
        }
    }

    route(request: PimRequest): PimAnswer {
        const [root, ...rest] = request.segments;
        const family = root === 'contactFolders' || root === 'contacts' ? 'contacts' : root === 'todo' ? 'tasks' : 'calendars';
        const read = request.method === 'GET' || (root === 'calendar' && rest[0] === 'getSchedule');
        this.need(`${family}${read ? 'Read' : 'Write'}` as keyof PimPermissions);
        switch (root) {
            case 'calendars':
                return this.calendars(request, rest);
            case 'calendar':
                return this.defaultCalendar(request, rest);
            case 'events':
                return this.events(request, rest);
            case 'contactFolders':
                return this.contactFolders(request, rest);
            case 'contacts':
                return this.contacts(request, rest);
            case 'todo':
                return this.todo(request, rest);
        }
        throw badRequest(`Resource not found for the segment '${root}'.`);
    }

    // -- calendars

    calendarResource(id: string): Record<string, unknown> {
        const calendar = this.pim.collection(id, 'calendar');
        return {
            id: calendar.id,
            name: calendar.name,
            color: 'auto',
            hexColor: '',
            isDefaultCalendar: calendar.primary,
            changeKey: changeKey(calendar),
            canShare: true,
            canViewPrivateItems: true,
            canEdit: true,
            isRemovable: !calendar.primary,
            owner: { name: this.user, address: this.user }
        };
    }

    calendarOf(id: string): string {
        try {
            return this.pim.collection(id, 'calendar').id;
        } catch {
            throw itemNotFound();
        }
    }

    calendars(request: PimRequest, rest: string[]): PimAnswer {
        if (!rest.length) {
            if (request.method === 'GET') {
                checkQuery(request.query, OPTIONS.list);
                return {
                    status: 200,
                    body: page(
                        request,
                        this.pim.collections('calendar').map(calendar => this.calendarResource(calendar.id))
                    )
                };
            }
            if (request.method === 'POST') {
                const body = readJson(request);
                writableOnly(body, ['name', 'color', 'hexColor'], 'calendar');
                return { status: 201, body: this.calendarResource(this.collectionCall(() => this.pim.createCollection('calendar', body.name)).id) };
            }
            throw notAllowed();
        }
        const id = this.calendarOf(rest[0]);
        return this.calendarRoutes(request, id, rest.slice(1));
    }

    defaultCalendar(request: PimRequest, rest: string[]): PimAnswer {
        if (rest[0] === 'getSchedule' && rest.length === 1 && request.method === 'POST') {
            return this.getSchedule(request);
        }
        return this.calendarRoutes(request, this.pim.primary('calendar').id, rest);
    }

    collectionCall<T>(fn: () => T): T {
        try {
            return fn();
        } catch (err) {
            const code = (err as { code?: string }).code;
            if (code === 'ALREADYEXISTS') {
                throw new GraphError(409, 'ErrorFolderExists', 'A folder with the specified name already exists.');
            }
            if (code === 'INVALID') {
                throw badRequest((err as Error).message, 'ErrorInvalidRequest');
            }
            if (code === 'CANNOT') {
                throw badRequest('The default folder can not be deleted.', 'ErrorCannotDeleteObject');
            }
            throw err;
        }
    }

    calendarRoutes(request: PimRequest, id: string, rest: string[]): PimAnswer {
        if (!rest.length) {
            switch (request.method) {
                case 'GET':
                    checkQuery(request.query, OPTIONS.one);
                    return { status: 200, body: select(this.calendarResource(id), selectedFields(request.query)) };
                case 'PATCH': {
                    const body = readJson(request);
                    writableOnly(body, ['name', 'color', 'hexColor'], 'calendar');
                    if ('name' in body) {
                        this.collectionCall(() => this.pim.renameCollection(id, body.name));
                    }
                    return { status: 200, body: this.calendarResource(id) };
                }
                case 'DELETE':
                    this.collectionCall(() => this.pim.deleteCollection(id));
                    return { status: 204 };
            }
            throw notAllowed();
        }
        if (rest[0] === 'events' && rest.length === 1) {
            if (request.method === 'POST') {
                return this.createEvent(request, id);
            }
            if (request.method === 'GET') {
                checkQuery(request.query, OPTIONS.list);
                const { property } = expandedProperties(request.query);
                const fields = selectedFields(request.query);
                return {
                    status: 200,
                    body: page(
                        request,
                        this.pim.items(id).map(item => select(this.eventResource(item, property), fields))
                    )
                };
            }
            throw notAllowed();
        }
        if (rest[0] === 'calendarView' && request.method === 'GET') {
            if (rest.length === 1) {
                return this.calendarView(request, id);
            }
            if (rest.length === 2 && rest[1] === 'delta') {
                return this.calendarViewDelta(request, id);
            }
        }
        throw badRequest(`Resource not found for the segment '${rest[0]}'.`);
    }

    // -- events

    eventResource(item: PimItem, property: string | null, occurrence?: Occurrence): Record<string, unknown> {
        const data = item.data;
        const series = !!data.recurrence;
        const start = occurrence ? new Date(occurrence.start).toISOString() : data.start;
        const end = occurrence ? new Date(occurrence.end).toISOString() : data.end;
        const organizer = data.organizer || { address: this.user, name: this.user };
        const isOrganizer = organizer.address.toLowerCase() === this.user.toLowerCase();
        const resource: Record<string, unknown> = {
            '@odata.etag': `W/"${changeKey(item)}"`,
            id: occurrence ? occurrenceId(item, occurrence) : item.id,
            createdDateTime: item.created,
            lastModifiedDateTime: item.updated,
            changeKey: changeKey(item),
            categories: data.categories || [],
            transactionId: data.transactionId || null,
            originalStartTimeZone: data.timeZone || 'UTC',
            originalEndTimeZone: data.timeZone || 'UTC',
            iCalUId: data.uid || item.id,
            reminderMinutesBeforeStart: data.reminder ?? 0,
            isReminderOn: data.reminder !== null && data.reminder !== undefined,
            hasAttachments: Array.isArray(data.attachments) && data.attachments.length > 0,
            subject: data.title || '',
            bodyPreview: (data.description || '').slice(0, 255),
            importance: data.importance || 'normal',
            sensitivity: data.sensitivity || 'normal',
            isAllDay: !!data.allDay,
            isCancelled: !!data.cancelled,
            isOrganizer,
            responseRequested: true,
            seriesMasterId: occurrence ? item.id : null,
            showAs: data.showAs || 'busy',
            type: occurrence ? 'occurrence' : series ? 'seriesMaster' : 'singleInstance',
            webLink: `https://outlook.office365.com/owa/?itemid=${encodeURIComponent(item.id)}&exvsurl=1&path=/calendar/item`,
            onlineMeetingUrl: null,
            isOnlineMeeting: !!data.onlineMeeting,
            onlineMeetingProvider: data.onlineMeeting ? data.onlineMeetingProvider || 'teamsForBusiness' : 'unknown',
            onlineMeeting: data.onlineMeeting ? { joinUrl: `https://teams.microsoft.com/l/meetup-join/${item.id}` } : null,
            responseStatus: { response: isOrganizer ? 'organizer' : data.response || 'notResponded', time: data.responseTime || '0001-01-01T00:00:00Z' },
            body: { contentType: 'text', content: data.description || '' },
            start: graphTime(start),
            end: graphTime(end),
            location: { displayName: data.location || '', locationType: 'default' },
            recurrence: series && !occurrence ? linesToGraph(data.recurrence, data.start, seriesZone(item)) : null,
            attendees: (data.attendees || []).map((entry: any) => ({
                type: entry.role,
                status: { response: entry.response || 'none', time: '0001-01-01T00:00:00Z' },
                emailAddress: { name: entry.name || entry.address, address: entry.address }
            })),
            organizer: { emailAddress: { name: organizer.name || organizer.address, address: organizer.address } }
        };
        if (occurrence) {
            resource.originalStart = new Date(occurrence.start).toISOString();
        }
        if (property) {
            const value = (data.properties || {})[property];
            resource.singleValueExtendedProperties = value === undefined ? [] : [{ id: property, value }];
        }
        return resource;
    }

    /** The event of an id, or of an occurrence id (`<series>_<n>`) for reading */
    eventOf(id: string): PimItem {
        try {
            return this.pim.item(id.replace(/_[0-9a-f]{4}$/, ''), 'event');
        } catch {
            throw itemNotFound();
        }
    }

    createEvent(request: PimRequest, calendar: string): PimAnswer {
        const body = readJson(request);
        const data = eventData(body, this.user);
        if (!data.start || !data.end) {
            throw badRequest('An event needs a start and an end.', 'ErrorInvalidRequest');
        }
        if (Date.parse(data.end) < Date.parse(data.start)) {
            throw badRequest('The end of an event can not be before its start.', 'ErrorInvalidRequest');
        }
        // transactionId: a retried create answers the event the first one made
        if (data.transactionId) {
            const existing = this.pim.items(calendar).find(item => item.data.transactionId === data.transactionId);
            if (existing) {
                return { status: 201, body: this.eventResource(existing, null) };
            }
        }
        if (!data.organizer) {
            data.organizer = { address: this.user.toLowerCase(), name: this.user };
            data.response = 'organizer';
        }
        if (!data.uid) {
            data.uid =
                '040000008200E00074C5B7101A82E008' + Buffer.from(`${calendar}:${this.pim.latest()}:${Date.now()}`).toString('hex').slice(0, 48).toUpperCase();
        }
        const item = this.pim.createItem(calendar, data);
        return { status: 201, body: this.eventResource(item, null) };
    }

    events(request: PimRequest, rest: string[]): PimAnswer {
        if (!rest.length) {
            if (request.method !== 'GET') {
                throw notAllowed();
            }
            checkQuery(request.query, OPTIONS.list);
            const { extra } = expandedProperties(request.query, ['calendar($select=id)']);
            const filter = request.query.get('$filter');
            let items = this.pim.collections('calendar').flatMap(calendar => this.pim.items(calendar.id));
            if (filter) {
                const uid = /^iCalUId eq '((?:[^']|'')*)'$/.exec(filter.trim());
                if (!uid) {
                    throw badRequest(`Invalid filter clause: ${filter}`, 'ErrorInvalidUrlQueryFilter');
                }
                items = items.filter(item => (item.data.uid || item.id) === uid[1].replace(/''/g, "'"));
            }
            const fields = selectedFields(request.query);
            return {
                status: 200,
                body: page(
                    request,
                    items.map(item => {
                        const resource = select(this.eventResource(item, null), fields);
                        if (extra.length) {
                            resource.calendar = { id: item.collection };
                        }
                        return resource;
                    })
                )
            };
        }
        const item = this.eventOf(rest[0]);
        const action = rest[1];
        if (!action) {
            switch (request.method) {
                case 'GET': {
                    checkQuery(request.query, OPTIONS.one);
                    const { property } = expandedProperties(request.query);
                    return { status: 200, body: select(this.eventResource(item, property), selectedFields(request.query)) };
                }
                case 'PATCH': {
                    const data = eventData(readJson(request), this.user);
                    const start = data.start ?? item.data.start;
                    const end = data.end ?? item.data.end;
                    if (Date.parse(end) < Date.parse(start)) {
                        throw badRequest('The end of an event can not be before its start.', 'ErrorInvalidRequest');
                    }
                    if (data.properties) {
                        data.properties = { ...(item.data.properties || {}), ...data.properties };
                    }
                    return { status: 200, body: this.eventResource(this.pim.updateItem(item.id, data), null) };
                }
                case 'DELETE':
                    this.pim.deleteItem(item.id);
                    return { status: 204 };
            }
            throw notAllowed();
        }
        if (request.method !== 'POST' || rest.length !== 2) {
            throw badRequest(`Resource not found for the segment '${action}'.`);
        }
        const body = readJson(request);
        const isOrganizer = (item.data.organizer?.address || this.user).toLowerCase() === this.user.toLowerCase();
        switch (action) {
            case 'accept':
            case 'tentativelyAccept':
            case 'decline': {
                writableOnly(body, ['comment', 'sendResponse', 'proposedNewTime'], 'eventResponse');
                if (isOrganizer) {
                    throw badRequest(
                        "Your request can't be completed. You can't respond to this meeting because you're the meeting organizer.",
                        'ErrorInvalidRequest'
                    );
                }
                const response = { accept: 'accepted', tentativelyAccept: 'tentativelyAccepted', decline: 'declined' }[action];
                this.pim.updateItem(item.id, { response, responseTime: this.pim.now() });
                return { status: 202 };
            }
            case 'cancel':
                writableOnly(body, ['comment'], 'eventCancel');
                if (!isOrganizer) {
                    throw badRequest("Your request can't be completed. You need to be an organizer to cancel a meeting.", 'ErrorAccessDenied');
                }
                this.pim.deleteItem(item.id);
                return { status: 202 };
        }
        throw badRequest(`Resource not found for the segment '${action}'.`);
    }

    /** The events of a calendar in a window, a series as its occurrences */
    window(calendar: string, from: number, to: number, property: string | null): Record<string, unknown>[] {
        const out: { start: number; resource: Record<string, unknown> }[] = [];
        for (const item of this.pim.items(calendar)) {
            if (item.data.recurrence) {
                for (const occurrence of occurrences(item, from, to)) {
                    out.push({ start: occurrence.start, resource: this.eventResource(item, property, occurrence) });
                }
            } else if (Date.parse(item.data.start) < to && Math.max(Date.parse(item.data.end), Date.parse(item.data.start) + 1) > from) {
                out.push({ start: Date.parse(item.data.start), resource: this.eventResource(item, property) });
            }
        }
        return out.sort((a, b) => a.start - b.start).map(entry => entry.resource);
    }

    calendarView(request: PimRequest, calendar: string): PimAnswer {
        checkQuery(request.query, OPTIONS.view);
        const [from, to] = readWindow(request);
        const { property } = expandedProperties(request.query);
        const fields = selectedFields(request.query);
        return {
            status: 200,
            body: page(
                request,
                this.window(calendar, from, to, property).map(resource => select(resource, fields))
            )
        };
    }

    calendarViewDelta(request: PimRequest, calendar: string): PimAnswer {
        checkQuery(request.query, OPTIONS.delta);
        const { property } = expandedProperties(request.query);
        const token = readDeltaToken(request.query);
        if (token && token.kind === 'skip') {
            return this.skipPage(request, token, calendar);
        }
        let state: DeltaState;
        let resources: Record<string, unknown>[];
        if (token) {
            const changes = this.pim.changesSince(calendar, token.state.seq);
            if (!changes || token.state.collection !== calendar) {
                throw syncStateNotFound();
            }
            state = { ...token.state, seq: changes.seq };
            const from = Date.parse(state.from as string);
            const to = Date.parse(state.to as string);
            resources = [];
            const inWindow = new Map<string, Record<string, unknown>[]>();
            for (const resource of this.window(calendar, from, to, property)) {
                const owner = (resource.seriesMasterId || resource.id) as string;
                inWindow.set(owner, [...(inWindow.get(owner) || []), resource]);
            }
            for (const item of changes.changed) {
                resources.push(...(inWindow.get(item.id) || [{ id: item.id, '@removed': { reason: 'deleted' } }]));
            }
            resources.push(...changes.deleted.map(id => ({ id, '@removed': { reason: 'deleted' } })));
        } else {
            const [from, to] = readWindow(request);
            state = { collection: calendar, seq: this.pim.latest(), from: new Date(from).toISOString(), to: new Date(to).toISOString() };
            resources = this.window(calendar, from, to, property);
        }
        return this.deltaPage(
            request,
            resources.map(resource => resource.id as string),
            0,
            state,
            resources
        );
    }

    /**
     * One page of a delta: the items of the round, then @odata.deltaLink with the state to continue from. The ids of the
     * round ride in the skip token, so later pages read the items as they are then (Graph pages the same way)
     */
    deltaPage(request: PimRequest, ids: string[], offset: number, state: DeltaState, resources?: Record<string, unknown>[]): PimAnswer {
        const size = pageSize(request, 100);
        const slice = ids.slice(offset, offset + size);
        const { property } = expandedProperties(request.query);
        const value = slice.map((id, n) => (resources ? resources[offset + n] : this.deltaResource(id, state, property)));
        const base = `${GRAPH_ORIGIN}${request.path}`;
        const body: Record<string, unknown> = { value };
        if (offset + size < ids.length) {
            body['@odata.nextLink'] = `${base}?$skiptoken=${encodeToken({ kind: 'skip', items: ids, offset: offset + size, state })}`;
        } else {
            body['@odata.deltaLink'] = `${base}?$deltatoken=${encodeToken({ kind: 'delta', state })}`;
        }
        return { status: 200, body };
    }

    /**
     * A later page of a delta round. The skip token is the client's to hand back, not proof of anything: it must name the
     * collection of the path, and deltaResource() shows only items of that collection, so a token crafted with other ids
     * reaches nothing its route does not already show
     */
    skipPage(request: PimRequest, token: Extract<DeltaToken, { kind: 'skip' }>, collection: string): PimAnswer {
        if (token.state.collection !== collection) {
            throw badRequest('The delta token is not valid.', 'BadRequest');
        }
        return this.deltaPage(request, token.items, token.offset, token.state);
    }

    deltaResource(id: string, state: DeltaState, property: string | null): Record<string, unknown> {
        const item = this.pim.state.items[id.replace(/_[0-9a-f]{4}$/, '')];
        if (!item || item.collection !== state.collection) {
            return { id, '@removed': { reason: 'deleted' } };
        }
        if (item.kind === 'contact') {
            return this.contactResource(item, property);
        }
        if (item.kind === 'task') {
            return this.taskResource(item);
        }
        const found = this.window(item.collection, Date.parse(state.from as string), Date.parse(state.to as string), property).find(
            resource => resource.id === id
        );
        return found || { id, '@removed': { reason: 'deleted' } };
    }

    getSchedule(request: PimRequest): PimAnswer {
        const body = readJson(request);
        writableOnly(body, ['schedules', 'startTime', 'endTime', 'availabilityViewInterval'], 'getSchedule');
        if (!Array.isArray(body.schedules) || !body.schedules.length || body.schedules.length > 100) {
            throw badRequest('schedules lists 1 to 100 addresses.', 'ErrorInvalidRequest');
        }
        const from = Date.parse(readTime(body.startTime, 'startTime').iso);
        const to = Date.parse(readTime(body.endTime, 'endTime').iso);
        const interval = body.availabilityViewInterval === undefined ? 30 : Number(body.availabilityViewInterval);
        if (!Number.isInteger(interval) || interval < 5 || interval > 1440 || to <= from || to - from > 62 * 86400000 || !inRange(from) || !inRange(to)) {
            throw badRequest('The time window or availabilityViewInterval is not valid.', 'ErrorInvalidRequest');
        }
        const CODES: Record<string, number> = { free: 0, tentative: 1, busy: 2, oof: 3, workingElsewhere: 4 };
        const step = interval * 60000;
        const slots = Math.ceil((to - from) / step);
        // an address asked for twice is answered once; the work is per user, not per entry
        const answers = new Map<string, Record<string, unknown>>();
        const value = body.schedules.map((address: unknown) => {
            const scheduleId = String(address);
            const owner = Object.keys(this.server.users || {}).find(name => name.toLowerCase() === scheduleId.toLowerCase());
            if (!owner) {
                return {
                    scheduleId,
                    availabilityView: '',
                    scheduleItems: [],
                    error: { message: 'The specified recipient could not be found', responseCode: 'ErrorMailRecipientNotFound' }
                };
            }
            const known = answers.get(owner);
            if (known) {
                return { ...known, scheduleId };
            }
            const items = this.server.withStore(this.server.getStore(owner), () => {
                const graph = new PimGraph(this.server, owner, this.permissions);
                return graph
                    .window(graph.pim.primary('calendar').id, from, to, null)
                    .filter(resource => !resource.isCancelled && resource.showAs !== 'free')
                    .map(resource => ({
                        isPrivate: resource.sensitivity === 'private',
                        status: resource.showAs as string,
                        subject: owner.toLowerCase() === this.user.toLowerCase() ? resource.subject : '',
                        start: resource.start as { dateTime: string },
                        end: resource.end as { dateTime: string }
                    }));
            });
            // each item marks the slots it covers, the strongest status winning
            const view = new Array<number>(slots).fill(0);
            for (const item of items) {
                const first = Math.max(0, Math.floor((Date.parse(item.start.dateTime + 'Z') - from) / step));
                const last = Math.min(slots, Math.ceil((Date.parse(item.end.dateTime + 'Z') - from) / step));
                for (let slot = first; slot < last; slot++) {
                    view[slot] = Math.max(view[slot], CODES[item.status] ?? 2);
                }
            }
            const answer = { scheduleId, availabilityView: view.join(''), scheduleItems: items, workingHours: null };
            answers.set(owner, answer);
            return answer;
        });
        return { status: 200, body: { value } };
    }

    // -- contacts

    contactResource(item: PimItem, property: string | null): Record<string, unknown> {
        const data = item.data;
        const resource: Record<string, unknown> = {
            '@odata.etag': `W/"${changeKey(item)}"`,
            id: item.id,
            createdDateTime: item.created,
            lastModifiedDateTime: item.updated,
            changeKey: changeKey(item),
            categories: data.categories || [],
            parentFolderId: item.collection,
            birthday: data.birthday || null,
            fileAs: '',
            displayName: data.displayName || [data.givenName, data.surname].filter(Boolean).join(' '),
            givenName: data.givenName || null,
            initials: null,
            middleName: data.middleName || null,
            nickName: data.nickName || null,
            surname: data.surname || null,
            title: data.title || null,
            yomiGivenName: null,
            yomiSurname: null,
            yomiCompanyName: null,
            generation: data.generation || null,
            imAddresses: [],
            jobTitle: data.jobTitle || null,
            companyName: data.companyName || null,
            department: data.department || null,
            officeLocation: null,
            profession: null,
            businessHomePage: data.businessHomePage || null,
            assistantName: null,
            manager: null,
            homePhones: data.homePhones || [],
            mobilePhone: data.mobilePhone || null,
            businessPhones: data.businessPhones || [],
            spouseName: null,
            personalNotes: data.personalNotes || '',
            children: [],
            emailAddresses: data.emailAddresses || [],
            homeAddress: data.homeAddress || {},
            businessAddress: data.businessAddress || {},
            otherAddress: data.otherAddress || {}
        };
        if (property) {
            const value = (data.properties || {})[property];
            resource.singleValueExtendedProperties = value === undefined ? [] : [{ id: property, value }];
        }
        return resource;
    }

    folderResource(id: string): Record<string, unknown> {
        const folder = this.pim.collection(id, 'addressbook');
        const root = this.pim.primary('addressbook');
        return { id: folder.id, displayName: folder.name, parentFolderId: folder.primary ? null : root.id };
    }

    /** A contact folder by id, or the root folder by its well-known name `contacts` */
    folderOf(id: string): string {
        if (id.toLowerCase() === 'contacts') {
            return this.pim.primary('addressbook').id;
        }
        try {
            return this.pim.collection(id, 'addressbook').id;
        } catch {
            throw itemNotFound();
        }
    }

    contactFolders(request: PimRequest, rest: string[]): PimAnswer {
        if (!rest.length) {
            if (request.method === 'GET') {
                checkQuery(request.query, OPTIONS.list);
                // the folders under the root contacts folder, as Graph lists them; the root is /contactFolders/contacts
                const folders = this.pim.collections('addressbook').filter(folder => !folder.primary);
                return {
                    status: 200,
                    body: page(
                        request,
                        folders.map(folder => this.folderResource(folder.id))
                    )
                };
            }
            if (request.method === 'POST') {
                const body = readJson(request);
                writableOnly(body, ['displayName', 'parentFolderId'], 'contactFolder');
                return { status: 201, body: this.folderResource(this.collectionCall(() => this.pim.createCollection('addressbook', body.displayName)).id) };
            }
            throw notAllowed();
        }
        const id = this.folderOf(rest[0]);
        if (rest.length === 1) {
            switch (request.method) {
                case 'GET':
                    checkQuery(request.query, OPTIONS.one);
                    return { status: 200, body: this.folderResource(id) };
                case 'PATCH': {
                    const body = readJson(request);
                    writableOnly(body, ['displayName'], 'contactFolder');
                    if ('displayName' in body) {
                        this.collectionCall(() => this.pim.renameCollection(id, body.displayName));
                    }
                    return { status: 200, body: this.folderResource(id) };
                }
                case 'DELETE':
                    this.collectionCall(() => this.pim.deleteCollection(id));
                    return { status: 204 };
            }
            throw notAllowed();
        }
        if (rest[1] === 'contacts' && rest.length === 2) {
            if (request.method === 'GET') {
                checkQuery(request.query, OPTIONS.list);
                const { property } = expandedProperties(request.query);
                const fields = selectedFields(request.query);
                return {
                    status: 200,
                    body: page(
                        request,
                        this.pim.items(id).map(item => select(this.contactResource(item, property), fields))
                    )
                };
            }
            if (request.method === 'POST') {
                const item = this.pim.createItem(id, contactData(readJson(request)));
                return { status: 201, body: this.contactResource(item, null) };
            }
            throw notAllowed();
        }
        if (rest[1] === 'contacts' && rest[2] === 'delta' && rest.length === 3 && request.method === 'GET') {
            return this.itemDelta(request, id, item => this.contactResource(item, expandedProperties(request.query).property));
        }
        throw badRequest(`Resource not found for the segment '${rest[1]}'.`);
    }

    contactOf(id: string): PimItem {
        try {
            return this.pim.item(id, 'contact');
        } catch {
            throw itemNotFound();
        }
    }

    contacts(request: PimRequest, rest: string[]): PimAnswer {
        if (!rest.length) {
            if (request.method === 'POST') {
                const item = this.pim.createItem(this.pim.primary('addressbook').id, contactData(readJson(request)));
                return { status: 201, body: this.contactResource(item, null) };
            }
            if (request.method !== 'GET') {
                throw notAllowed();
            }
            checkQuery(request.query, OPTIONS.list);
            const filter = request.query.get('$filter');
            let items = this.pim.collections('addressbook').flatMap(folder => this.pim.items(folder.id));
            if (filter) {
                const test = contactFilter(filter);
                items = items.filter(item => test(this.contactResource(item, null)));
            }
            const fields = selectedFields(request.query);
            return {
                status: 200,
                body: page(
                    request,
                    items.map(item => select(this.contactResource(item, null), fields))
                )
            };
        }
        const item = this.contactOf(rest[0]);
        if (rest.length === 1) {
            switch (request.method) {
                case 'GET': {
                    checkQuery(request.query, OPTIONS.one);
                    const { property } = expandedProperties(request.query);
                    return { status: 200, body: select(this.contactResource(item, property), selectedFields(request.query)) };
                }
                case 'PATCH': {
                    const data = contactData(readJson(request));
                    if (data.properties) {
                        data.properties = { ...(item.data.properties || {}), ...data.properties };
                    }
                    return { status: 200, body: this.contactResource(this.pim.updateItem(item.id, data), null) };
                }
                case 'DELETE':
                    this.pim.deleteItem(item.id);
                    return { status: 204 };
            }
            throw notAllowed();
        }
        if (rest[1] === 'photo' && rest[2] === '$value' && rest.length === 3) {
            if (request.method === 'GET') {
                if (!item.data.photo) {
                    throw new GraphError(404, 'ErrorItemNotFound', 'The photo wasn’t found.');
                }
                return { status: 200, raw: Buffer.from(item.data.photo.content, 'base64'), contentType: item.data.photo.contentType };
            }
            if (request.method === 'PUT') {
                if (
                    !/^image\/(jpeg|png|gif|bmp)$/i.test(request.contentType.split(';')[0].trim()) ||
                    !request.body.length ||
                    request.body.length > PHOTO_LIMIT
                ) {
                    throw badRequest('The photo is a JPEG, PNG, GIF or BMP image of at most 4 MB.', 'ErrorInvalidRequest');
                }
                this.pim.updateItem(item.id, { photo: { contentType: request.contentType.split(';')[0].trim(), content: request.body.toString('base64') } });
                return { status: 200 };
            }
            throw notAllowed();
        }
        throw badRequest(`Resource not found for the segment '${rest[1]}'.`);
    }

    /** The delta of a contact folder or task list: every item first, then what changed after the token */
    itemDelta(request: PimRequest, collection: string, render: (item: PimItem) => Record<string, unknown>): PimAnswer {
        checkQuery(
            request.query,
            OPTIONS.delta.filter(name => !name.endsWith('DateTime'))
        );
        const token = readDeltaToken(request.query);
        if (token && token.kind === 'skip') {
            return this.skipPage(request, token, collection);
        }
        if (!token) {
            const resources = this.pim.items(collection).map(render);
            return this.deltaPage(
                request,
                resources.map(resource => resource.id as string),
                0,
                { collection, seq: this.pim.latest() },
                resources
            );
        }
        const changes = this.pim.changesSince(collection, token.state.seq);
        if (!changes || token.state.collection !== collection) {
            throw syncStateNotFound();
        }
        const resources = [...changes.changed.map(render), ...changes.deleted.map(id => ({ id, '@removed': { reason: 'deleted' } }))];
        return this.deltaPage(
            request,
            resources.map(resource => resource.id as string),
            0,
            { collection, seq: changes.seq },
            resources
        );
    }

    // -- To Do

    listResource(id: string): Record<string, unknown> {
        const list = this.pim.collection(id, 'tasklist');
        return {
            '@odata.etag': `W/"${changeKey(list)}"`,
            id: list.id,
            displayName: list.name,
            isOwner: true,
            isShared: false,
            wellknownListName: list.primary ? 'defaultList' : 'none'
        };
    }

    taskResource(item: PimItem): Record<string, unknown> {
        const data = item.data;
        return {
            '@odata.etag': `W/"${changeKey(item)}"`,
            id: item.id,
            importance: data.importance || 'normal',
            isReminderOn: false,
            status: data.status || 'notStarted',
            title: data.title || '',
            createdDateTime: item.created,
            lastModifiedDateTime: item.updated,
            hasAttachments: false,
            categories: data.categories || [],
            body: { content: data.notes || '', contentType: 'text' },
            ...(data.due ? { dueDateTime: graphTime(data.due) } : {}),
            ...(data.completed ? { completedDateTime: graphTime(data.completed) } : {})
        };
    }

    listOf(id: string): string {
        try {
            return this.pim.collection(id, 'tasklist').id;
        } catch {
            throw itemNotFound();
        }
    }

    todo(request: PimRequest, rest: string[]): PimAnswer {
        if (rest[0] !== 'lists') {
            throw badRequest(`Resource not found for the segment '${rest[0]}'.`);
        }
        if (rest.length === 1) {
            if (request.method === 'GET') {
                checkQuery(request.query, OPTIONS.list);
                return {
                    status: 200,
                    body: page(
                        request,
                        this.pim.collections('tasklist').map(list => this.listResource(list.id))
                    )
                };
            }
            if (request.method === 'POST') {
                const body = readJson(request);
                writableOnly(body, ['displayName'], 'todoTaskList');
                return { status: 201, body: this.listResource(this.collectionCall(() => this.pim.createCollection('tasklist', body.displayName)).id) };
            }
            throw notAllowed();
        }
        const list = this.listOf(rest[1]);
        if (rest.length === 2) {
            switch (request.method) {
                case 'GET':
                    checkQuery(request.query, OPTIONS.one);
                    return { status: 200, body: this.listResource(list) };
                case 'PATCH': {
                    const body = readJson(request);
                    writableOnly(body, ['displayName'], 'todoTaskList');
                    if ('displayName' in body) {
                        this.collectionCall(() => this.pim.renameCollection(list, body.displayName));
                    }
                    return { status: 200, body: this.listResource(list) };
                }
                case 'DELETE':
                    this.collectionCall(() => this.pim.deleteCollection(list));
                    return { status: 204 };
            }
            throw notAllowed();
        }
        if (rest[2] !== 'tasks') {
            throw badRequest(`Resource not found for the segment '${rest[2]}'.`);
        }
        if (rest.length === 3) {
            if (request.method === 'GET') {
                checkQuery(request.query, OPTIONS.list);
                return {
                    status: 200,
                    body: page(
                        request,
                        this.pim.items(list).map(item => this.taskResource(item))
                    )
                };
            }
            if (request.method === 'POST') {
                const data = taskData(readJson(request), this.pim.now());
                if (!data.title) {
                    throw badRequest('A task needs a title.', 'invalidRequest');
                }
                return { status: 201, body: this.taskResource(this.pim.createItem(list, data)) };
            }
            throw notAllowed();
        }
        if (rest[3] === 'delta' && rest.length === 4 && request.method === 'GET') {
            return this.itemDelta(request, list, item => this.taskResource(item));
        }
        let task: PimItem;
        try {
            task = this.pim.item(rest[3], 'task');
        } catch {
            throw itemNotFound();
        }
        if (task.collection !== list || rest.length !== 4) {
            throw itemNotFound();
        }
        switch (request.method) {
            case 'GET':
                return { status: 200, body: this.taskResource(task) };
            case 'PATCH':
                return { status: 200, body: this.taskResource(this.pim.updateItem(task.id, taskData(readJson(request), this.pim.now()))) };
            case 'DELETE':
                this.pim.deleteItem(task.id);
                return { status: 204 };
        }
        throw notAllowed();
    }
}

// -- contact and task fields

const CONTACT_FIELDS = [
    'displayName',
    'givenName',
    'middleName',
    'surname',
    'title',
    'generation',
    'nickName',
    'emailAddresses',
    'businessPhones',
    'homePhones',
    'mobilePhone',
    'homeAddress',
    'businessAddress',
    'otherAddress',
    'businessHomePage',
    'companyName',
    'department',
    'jobTitle',
    'birthday',
    'personalNotes',
    'categories',
    'singleValueExtendedProperties'
];

function contactData(body: Record<string, any>): Record<string, any> {
    writableOnly(body, CONTACT_FIELDS, 'contact');
    const data: Record<string, any> = {};
    for (const [key, value] of Object.entries(body)) {
        if (key === 'singleValueExtendedProperties') {
            data.properties = extendedProperties(value);
        } else if (key === 'emailAddresses') {
            if (!Array.isArray(value) || value.length > 3 || !value.every(entry => entry && typeof entry.address === 'string')) {
                throw badRequest('emailAddresses lists at most 3 addresses.', 'ErrorInvalidProperty');
            }
            data.emailAddresses = value.map(entry => ({ name: typeof entry.name === 'string' ? entry.name : entry.address, address: entry.address }));
        } else if (['businessPhones', 'homePhones', 'categories'].includes(key)) {
            if (!Array.isArray(value)) {
                throw badRequest(`${key} is a collection.`, 'RequestBodyRead');
            }
            data[key] = value.map(String);
        } else if (key.endsWith('Address') && key !== 'emailAddresses') {
            data[key] = value && typeof value === 'object' ? value : {};
        } else {
            data[key] = value === null ? undefined : String(value);
        }
    }
    return data;
}

/** A $filter of /contacts: startswith(field,'text') clauses joined with or */
function contactFilter(filter: string): (resource: Record<string, unknown>) => boolean {
    const clauses = filter.split(/\s+or\s+/i).map(clause => /^startswith\((displayName|givenName|surname|companyName),'((?:[^']|'')*)'\)$/.exec(clause.trim()));
    if (!clauses.every(Boolean)) {
        throw badRequest(`Invalid filter clause: ${filter}`, 'ErrorInvalidUrlQueryFilter');
    }
    return resource =>
        clauses.some(match => {
            const [, field, text] = match as RegExpExecArray;
            return String(resource[field] || '')
                .toLowerCase()
                .startsWith(text.replace(/''/g, "'").toLowerCase());
        });
}

const TASK_STATUS = ['notStarted', 'inProgress', 'completed', 'waitingOnOthers', 'deferred'];

function taskData(body: Record<string, any>, now: string): Record<string, any> {
    writableOnly(body, ['title', 'body', 'status', 'importance', 'dueDateTime', 'categories', 'completedDateTime'], 'todoTask');
    const data: Record<string, any> = {};
    if ('title' in body) {
        data.title = String(body.title ?? '');
    }
    if ('body' in body) {
        data.notes = body.body && typeof body.body.content === 'string' ? body.body.content : '';
    }
    if ('status' in body) {
        if (!TASK_STATUS.includes(body.status)) {
            throw badRequest(`Cannot convert the literal '${body.status}' to the expected type 'microsoft.graph.taskStatus'.`, 'RequestBodyRead');
        }
        data.status = body.status;
        data.completed = body.status === 'completed' ? now : undefined;
    }
    if ('importance' in body) {
        if (!['low', 'normal', 'high'].includes(body.importance)) {
            throw badRequest(`Cannot convert the literal '${body.importance}' to the expected type 'microsoft.graph.importance'.`, 'RequestBodyRead');
        }
        data.importance = body.importance;
    }
    if ('dueDateTime' in body) {
        data.due = body.dueDateTime ? readTime(body.dueDateTime, 'dueDateTime').iso : undefined;
    }
    if ('completedDateTime' in body) {
        data.completed = body.completedDateTime ? readTime(body.completedDateTime, 'completedDateTime').iso : undefined;
    }
    if ('categories' in body) {
        data.categories = Array.isArray(body.categories) ? body.categories.map(String) : [];
    }
    return data;
}

// -- delta tokens

interface DeltaState {
    collection: string;
    seq: number;
    from?: string | undefined;
    to?: string | undefined;
}

type DeltaToken = { kind: 'delta'; state: DeltaState } | { kind: 'skip'; items: string[]; offset: number; state: DeltaState };

const encodeToken = (token: DeltaToken) => Buffer.from(JSON.stringify(token)).toString('base64url');

function readDeltaToken(query: URLSearchParams): DeltaToken | null {
    const value = query.get('$deltatoken') ?? query.get('$skiptoken');
    if (value === null) {
        return null;
    }
    try {
        const token = JSON.parse(Buffer.from(value, 'base64url').toString('utf-8'));
        if (token && token.state && typeof token.state.collection === 'string' && Number.isInteger(token.state.seq)) {
            const items = token.items;
            const validItems = Array.isArray(items) && items.length <= 100000 && items.every((id: unknown) => typeof id === 'string' && id.length <= 64);
            if (token.kind === 'delta' || (token.kind === 'skip' && validItems && Number.isInteger(token.offset) && token.offset >= 0)) {
                return token;
            }
        }
    } catch {
        // answered below
    }
    throw badRequest('The delta token is not valid.', 'BadRequest');
}

/**
 * Answers a calendars, contacts or To Do request of the signed-in user (the path after me/ or users/{the user}/)
 */
export function routePim(server: IMAPServer, user: string, permissions: PimPermissions, request: PimRequest): PimAnswer {
    return new PimGraph(server, user, permissions).route(request);
}
