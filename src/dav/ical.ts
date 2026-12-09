/**
 * iCalendar (RFC 5545) and vCard (RFC 6350, and the 3.0 of RFC 2426 most clients still write) for the CalDAV and
 * CardDAV view (src/dav/routes.ts): content lines as components, and the account's events, tasks and contacts
 * (src/pim/store.ts, the field names the Microsoft Graph and Google views share) read from them and written as them.
 * A resource a DAV client stored is served back as it was written while nothing changed it through another view; one
 * made or changed elsewhere is written from the store's fields.
 */

import { parseSeries, seriesLines } from '../pim/recurrence.js';
import { inRange, wallToInstant, zoneOffset } from '../pim/time.js';
import { localStamp, vtimezoneLines, writableZone } from './timezone.js';

export interface Property {
    name: string;
    params: Record<string, string>;
    value: string;
}

export interface Component {
    name: string;
    props: Property[];
    components: Component[];
}

export class ICalError extends Error {}

const MAX_LINES = 100000;
const MAX_DEPTH = 8;

/** Splits a property value at unescaped separators */
function splitValue(value: string, separator: string): string[] {
    const out: string[] = [];
    let current = '';
    for (let i = 0; i < value.length; i++) {
        if (value[i] === '\\' && i + 1 < value.length) {
            current += value[i] + value[i + 1];
            i++;
        } else if (value[i] === separator) {
            out.push(current);
            current = '';
        } else {
            current += value[i];
        }
    }
    out.push(current);
    return out;
}

export const unescapeText = (value: string) => value.replace(/\\([\\;,nN])/g, (_, char: string) => (char === 'n' || char === 'N' ? '\n' : char));
export const escapeText = (value: string) =>
    String(value)
        .replace(/[\\;,]/g, char => '\\' + char)
        .replace(/\r?\n/g, '\\n');

function parseLine(line: string): Property {
    let i = 0;
    let inQuotes = false;
    for (; i < line.length; i++) {
        if (line[i] === '"') {
            inQuotes = !inQuotes;
        } else if (line[i] === ':' && !inQuotes) {
            break;
        }
    }
    if (i === line.length) {
        throw new ICalError('Invalid content line: ' + line.slice(0, 60));
    }
    const head = line.slice(0, i);
    const value = line.slice(i + 1);
    const parts = head.match(/(?:[^;"]|"[^"]*")+/g) || [];
    // a vCard 3.0 group prefix (item1.EMAIL) is dropped
    const name = (parts[0] || '').replace(/^[\w-]+\./, '').toUpperCase();
    if (!/^[A-Z0-9-]+$/.test(name)) {
        throw new ICalError('Invalid property name: ' + name.slice(0, 60));
    }
    const params: Record<string, string> = {};
    for (const part of parts.slice(1)) {
        const eq = part.indexOf('=');
        const key = (eq < 0 ? 'TYPE' : part.slice(0, eq)).toUpperCase();
        const raw = (eq < 0 ? part : part.slice(eq + 1)).replace(/"/g, '');
        params[key] = params[key] ? `${params[key]},${raw}` : raw;
    }
    return { name, params, value };
}

/** Parses iCalendar or vCard text into its top component (VCALENDAR or VCARD) */
export function parseComponent(text: string): Component {
    const lines = text.replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
    if (lines.length > MAX_LINES) {
        throw new ICalError('The resource has too many lines');
    }
    const stack: Component[] = [];
    let root: Component | null = null;
    for (const line of lines) {
        if (!line.trim()) {
            continue;
        }
        const prop = parseLine(line);
        if (prop.name === 'BEGIN') {
            if (root && !stack.length) {
                throw new ICalError('Content after the end of the resource');
            }
            if (stack.length >= MAX_DEPTH) {
                throw new ICalError('Components are nested too deeply');
            }
            const component: Component = { name: prop.value.toUpperCase(), props: [], components: [] };
            if (stack.length) {
                stack[stack.length - 1].components.push(component);
            } else {
                root = component;
            }
            stack.push(component);
        } else if (prop.name === 'END') {
            const open = stack.pop();
            if (!open || open.name !== prop.value.toUpperCase()) {
                throw new ICalError('Mismatched END:' + prop.value);
            }
        } else if (!stack.length) {
            throw new ICalError('A property outside a component');
        } else {
            stack[stack.length - 1].props.push(prop);
        }
    }
    if (!root || stack.length) {
        throw new ICalError('The resource is not a complete component');
    }
    return root;
}

const prop = (component: Component, name: string) => component.props.find(entry => entry.name === name);
const props = (component: Component, name: string) => component.props.filter(entry => entry.name === name);
const text = (component: Component, name: string) => {
    const found = prop(component, name);
    return found ? unescapeText(found.value) : undefined;
};

/** Folds a content line at 75 octets */
function fold(line: string): string {
    const bytes = Buffer.from(line);
    if (bytes.length <= 75) {
        return line;
    }
    const out: string[] = [];
    let start = 0;
    while (start < bytes.length) {
        let end = Math.min(start + (start ? 74 : 75), bytes.length);
        // never split a UTF-8 sequence
        while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) {
            end--;
        }
        out.push(bytes.subarray(start, end).toString());
        start = end;
    }
    return out.join('\r\n ');
}

export const serialize = (lines: string[]) => lines.map(fold).join('\r\n') + '\r\n';

const paramValue = (value: string) => (/[;:,"]/.test(value) ? `"${value.replace(/"/g, '')}"` : value);

/** A parsed component as content lines again (its properties as they were read, parameters quoted where needed) */
export function componentLines(component: Component): string[] {
    const lines = [`BEGIN:${component.name}`];
    for (const entry of component.props) {
        const params = Object.entries(entry.params).map(([key, value]) => `;${key}=${paramValue(value)}`);
        lines.push(`${entry.name}${params.join('')}:${entry.value}`);
    }
    for (const inner of component.components) {
        lines.push(...componentLines(inner));
    }
    lines.push(`END:${component.name}`);
    return lines;
}

// -- times

/** A DATE or DATE-TIME property as an instant: UTC (Z), with a TZID, floating (read as UTC) or a date */
export function readTime(found: Property | undefined): { instant: number; date: boolean; zone: string } | null {
    if (!found) {
        return null;
    }
    const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(found.value.trim());
    if (!match) {
        throw new ICalError(`Invalid ${found.name} value: ${found.value.slice(0, 40)}`);
    }
    const [, year, month, day, hour, minute, second, utc] = match;
    if (Number.isNaN(Date.parse(`${year}-${month}-${day}T00:00:00Z`)) || Number(hour || 0) > 23 || Number(minute || 0) > 59 || Number(second || 0) > 60) {
        throw new ICalError(`Invalid ${found.name} value: ${found.value.slice(0, 40)}`);
    }
    if (hour === undefined) {
        // not Date.UTC, which reads the years 0 to 99 as 1900 to 1999
        return { instant: Date.parse(`${year}-${month}-${day}T00:00:00Z`), date: true, zone: 'UTC' };
    }
    const wall = `${year}-${month}-${day}T${hour}:${minute}:${second}`;
    const zone = !utc && found.params.TZID ? found.params.TZID : 'UTC';
    const instant = zone === 'UTC' ? Date.parse(wall + 'Z') : wallToInstant(wall, zone);
    if (instant === null || Number.isNaN(instant)) {
        // a zone named only by its VTIMEZONE (not an IANA name) is read as UTC
        return { instant: Date.parse(wall + 'Z'), date: false, zone: 'UTC' };
    }
    return { instant, date: false, zone };
}

export const utcStamp = (instant: number) =>
    new Date(instant)
        .toISOString()
        .replace(/[-:]/g, '')
        .replace(/\.\d{3}/, '');

const dateStamp = (instant: number) => utcStamp(instant).slice(0, 8);

/** An RFC 5545 DURATION (P1D, PT1H30M, -PT15M) in milliseconds */
export function readDuration(value: string): number | null {
    const match = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value.trim());
    if (!match) {
        return null;
    }
    const [, sign, weeks = '0', days = '0', hours = '0', minutes = '0', seconds = '0'] = match;
    const total = ((Number(weeks) * 7 + Number(days)) * 86400 + Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds)) * 1000;
    return sign === '-' ? -total : total;
}

// -- managed attachments (RFC 8607, src/dav/attachments.ts)

/** The ATTACH properties of a component that name a file the server keeps (MANAGED-ID), as store fields */
export function managedAttachments(component: Component): Record<string, any>[] {
    return props(component, 'ATTACH')
        .filter(entry => entry.params['MANAGED-ID'])
        .map(entry => ({
            id: entry.params['MANAGED-ID'],
            url: entry.value,
            filename: entry.params.FILENAME || 'attachment',
            contentType: entry.params.FMTTYPE || 'application/octet-stream',
            size: Number(entry.params.SIZE) || 0
        }));
}

export const attachLine = (entry: Record<string, any>) =>
    `ATTACH;MANAGED-ID=${paramValue(String(entry.id))};FMTTYPE=${paramValue(String(entry.contentType))};SIZE=${Number(entry.size) || 0};FILENAME=${paramValue(String(entry.filename))}:${entry.url}`;

const attachLines = (data: Record<string, any>) => (Array.isArray(data.attachments) ? data.attachments.map(attachLine) : []);

// -- events

const PARTSTAT_IN: Record<string, string> = { ACCEPTED: 'accepted', DECLINED: 'declined', TENTATIVE: 'tentativelyAccepted', 'NEEDS-ACTION': 'notResponded' };
const PARTSTAT_OUT: Record<string, string> = {
    accepted: 'ACCEPTED',
    declined: 'DECLINED',
    tentativelyAccepted: 'TENTATIVE',
    organizer: 'ACCEPTED',
    none: 'NEEDS-ACTION',
    notResponded: 'NEEDS-ACTION'
};

/** The store fields an event resource sets; a PUT replaces all of them */
export const EVENT_KEYS = [
    'uid',
    'title',
    'description',
    'location',
    'start',
    'end',
    'allDay',
    'timeZone',
    'recurrence',
    'attendees',
    'organizer',
    'response',
    'showAs',
    'sensitivity',
    'reminder',
    'cancelled',
    'categories',
    'attachments'
];

const mailto = (value: string) =>
    value
        .replace(/^mailto:/i, '')
        .trim()
        .toLowerCase();

/** One VEVENT as store fields; `user` is the account, whose attendee entry is its response */
export function eventFields(vevent: Component, user: string): Record<string, any> {
    const start = readTime(prop(vevent, 'DTSTART'));
    if (!start) {
        throw new ICalError('An event needs DTSTART');
    }
    let end = readTime(prop(vevent, 'DTEND'))?.instant;
    if (end === undefined) {
        const duration = prop(vevent, 'DURATION');
        const length = duration ? readDuration(duration.value) : null;
        end = start.instant + (length ?? (start.date ? 86400000 : 0));
    }
    if (end < start.instant) {
        throw new ICalError('An event ends before it starts');
    }
    if (!inRange(start.instant) || !inRange(end)) {
        throw new ICalError('An event lies between 1900 and 2200');
    }
    const data: Record<string, any> = {
        uid: text(vevent, 'UID'),
        title: text(vevent, 'SUMMARY') || '',
        description: text(vevent, 'DESCRIPTION'),
        location: text(vevent, 'LOCATION'),
        start: new Date(start.instant).toISOString(),
        end: new Date(end).toISOString(),
        allDay: start.date,
        timeZone: start.zone
    };
    const status = (text(vevent, 'STATUS') || '').toUpperCase();
    if (status === 'CANCELLED') {
        data.cancelled = true;
    }
    data.showAs = (text(vevent, 'TRANSP') || '').toUpperCase() === 'TRANSPARENT' ? 'free' : status === 'TENTATIVE' ? 'tentative' : 'busy';
    const klass = (text(vevent, 'CLASS') || '').toUpperCase();
    data.sensitivity = klass === 'PRIVATE' || klass === 'CONFIDENTIAL' ? 'private' : 'normal';
    const categories = props(vevent, 'CATEGORIES').flatMap(entry => splitValue(entry.value, ',').map(unescapeText));
    if (categories.length) {
        data.categories = categories;
    }
    const recurrence = recurrenceLines(vevent);
    if (recurrence) {
        data.recurrence = recurrence;
    }
    const organizer = prop(vevent, 'ORGANIZER');
    if (organizer) {
        data.organizer = { address: mailto(organizer.value), name: organizer.params.CN || null };
    }
    const attendees = props(vevent, 'ATTENDEE');
    if (attendees.length) {
        data.attendees = attendees.map(entry => ({
            address: mailto(entry.value),
            name: entry.params.CN || null,
            role:
                (entry.params.CUTYPE || '').toUpperCase() === 'RESOURCE'
                    ? 'resource'
                    : (entry.params.ROLE || '').toUpperCase() === 'OPT-PARTICIPANT'
                      ? 'optional'
                      : 'required',
            response: PARTSTAT_IN[(entry.params.PARTSTAT || 'NEEDS-ACTION').toUpperCase()] || 'none'
        }));
    }
    const own = user.toLowerCase();
    if (data.organizer && data.organizer.address === own) {
        data.response = 'organizer';
    } else {
        const self = (data.attendees || []).find((entry: any) => entry.address === own);
        if (self) {
            data.response = self.response;
        }
    }
    const attachments = managedAttachments(vevent);
    if (attachments.length) {
        data.attachments = attachments;
    }
    const alarm = vevent.components.find(component => component.name === 'VALARM');
    const trigger = alarm && prop(alarm, 'TRIGGER');
    const before = trigger ? readDuration(trigger.value) : null;
    if (before !== null && before <= 0) {
        data.reminder = Math.round(-before / 60000);
    }
    for (const key of Object.keys(data)) {
        if (data[key] === undefined) {
            delete data[key];
        }
    }
    return data;
}

/**
 * The RRULE and EXDATE lines of a VEVENT in the store's form (src/pim/recurrence.ts: EXDATE as UTC stamps), null when
 * it has none or a rule the store can not expand; the resource text keeps what the client wrote either way
 */
function recurrenceLines(vevent: Component): string[] | null {
    const rule = prop(vevent, 'RRULE');
    if (!rule) {
        return null;
    }
    const exdates = props(vevent, 'EXDATE').flatMap(entry =>
        splitValue(entry.value, ',').map(value => utcStamp((readTime({ ...entry, value }) as { instant: number }).instant))
    );
    try {
        return seriesLines(parseSeries([`RRULE:${rule.value}`, ...exdates.map(value => `EXDATE:${value}`)]));
    } catch {
        return null;
    }
}

/** A DATE, a DATE-TIME in a zone the event names (with its VTIMEZONE, see calendarLines), or one in UTC */
function timeLine(name: string, iso: string, allDay: boolean, zone?: unknown): string {
    const instant = Date.parse(iso);
    if (allDay) {
        return `${name};VALUE=DATE:${dateStamp(instant)}`;
    }
    return writableZone(zone) ? `${name};TZID=${zone}:${localStamp(instant + zoneOffset(instant, zone))}` : `${name}:${utcStamp(instant)}`;
}

/** A VEVENT written from store fields; `recurrenceId` makes it an override of a series instance */
export function eventLines(
    data: Record<string, any>,
    uid: string,
    stampTime: string,
    options: { recurrenceId?: string; seriesZone?: string; skipExdates?: Set<string> } = {}
): string[] {
    const lines = ['BEGIN:VEVENT', `UID:${uid}`, `DTSTAMP:${utcStamp(Date.parse(stampTime))}`];
    if (options.recurrenceId) {
        lines.push(timeLine('RECURRENCE-ID', options.recurrenceId, !!data.allDay, options.seriesZone ?? data.timeZone));
    }
    lines.push(timeLine('DTSTART', data.start, !!data.allDay, data.timeZone), timeLine('DTEND', data.end, !!data.allDay, data.timeZone));
    lines.push(`SUMMARY:${escapeText(data.title || '')}`);
    if (data.description) {
        lines.push(`DESCRIPTION:${escapeText(data.description)}`);
    }
    if (data.location) {
        lines.push(`LOCATION:${escapeText(data.location)}`);
    }
    if (data.cancelled) {
        lines.push('STATUS:CANCELLED');
    } else if (data.showAs === 'tentative') {
        lines.push('STATUS:TENTATIVE');
    }
    lines.push(`TRANSP:${data.showAs === 'free' ? 'TRANSPARENT' : 'OPAQUE'}`);
    if (data.sensitivity === 'private' || data.sensitivity === 'confidential') {
        lines.push('CLASS:PRIVATE');
    }
    if (Array.isArray(data.categories) && data.categories.length) {
        lines.push(`CATEGORIES:${data.categories.map(escapeText).join(',')}`);
    }
    for (const line of options.recurrenceId ? [] : data.recurrence || []) {
        if (!line.startsWith('EXDATE:') || !options.skipExdates?.has(line.slice(7))) {
            lines.push(line);
        }
    }
    if (data.organizer) {
        lines.push(`ORGANIZER${data.organizer.name ? `;CN=${paramValue(data.organizer.name)}` : ''}:mailto:${data.organizer.address}`);
    }
    for (const entry of data.attendees || []) {
        const role = entry.role === 'optional' ? 'OPT-PARTICIPANT' : entry.role === 'resource' ? 'NON-PARTICIPANT' : 'REQ-PARTICIPANT';
        const cutype = entry.role === 'resource' ? ';CUTYPE=RESOURCE' : '';
        lines.push(
            `ATTENDEE${entry.name ? `;CN=${paramValue(entry.name)}` : ''};ROLE=${role}${cutype};PARTSTAT=${PARTSTAT_OUT[entry.response] || 'NEEDS-ACTION'}:mailto:${entry.address}`
        );
    }
    lines.push(...attachLines(data));
    if (typeof data.reminder === 'number') {
        lines.push('BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:Reminder', `TRIGGER:-PT${data.reminder}M`, 'END:VALARM');
    }
    lines.push('END:VEVENT');
    return lines;
}

// zones one VCALENDAR describes at most; a time in another one is still read by its IANA name
const MAX_ZONES = 10;

/** A VCALENDAR around components, with a VTIMEZONE for every zone a TZID of theirs names */
export function calendarLines(body: string[]): string[] {
    // the earliest year each zone is used in, which its VTIMEZONE covers from
    const zones = new Map<string, number>();
    for (const line of body) {
        // only the times this module writes in a zone, so a property a client wrote never costs a VTIMEZONE
        const match = /^(?:DTSTART|DTEND|DUE|RECURRENCE-ID);TZID=([^:;]+):(\d{4})/.exec(line);
        if (match && writableZone(match[1]) && (zones.has(match[1]) || zones.size < MAX_ZONES)) {
            zones.set(match[1], Math.min(zones.get(match[1]) ?? Infinity, Number(match[2])));
        }
    }
    const timezones = [...zones].flatMap(([zone, year]) => vtimezoneLines(zone, year));
    return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//ImapKit//CalDAV//EN', ...timezones, ...body, 'END:VCALENDAR'];
}

// -- tasks

export const TASK_KEYS = ['uid', 'title', 'notes', 'status', 'due', 'completed', 'importance', 'categories', 'attachments'];

const STATUS_IN: Record<string, string> = { 'NEEDS-ACTION': 'notStarted', 'IN-PROCESS': 'inProgress', COMPLETED: 'completed', CANCELLED: 'deferred' };
const STATUS_OUT: Record<string, string> = {
    notStarted: 'NEEDS-ACTION',
    inProgress: 'IN-PROCESS',
    completed: 'COMPLETED',
    deferred: 'CANCELLED',
    waitingOnOthers: 'NEEDS-ACTION'
};

export function taskFields(vtodo: Component): Record<string, any> {
    const data: Record<string, any> = { title: text(vtodo, 'SUMMARY') || '', status: STATUS_IN[(text(vtodo, 'STATUS') || '').toUpperCase()] || 'notStarted' };
    const uid = text(vtodo, 'UID');
    if (uid) {
        data.uid = uid;
    }
    const notes = text(vtodo, 'DESCRIPTION');
    if (notes) {
        data.notes = notes;
    }
    const due = readTime(prop(vtodo, 'DUE'));
    if (due) {
        data.due = new Date(due.instant).toISOString();
    }
    const completed = readTime(prop(vtodo, 'COMPLETED'));
    if (completed) {
        data.completed = new Date(completed.instant).toISOString();
        data.status = 'completed';
    }
    const priority = Number(text(vtodo, 'PRIORITY') || 0);
    if (priority) {
        data.importance = priority < 5 ? 'high' : priority > 5 ? 'low' : 'normal';
    }
    const categories = props(vtodo, 'CATEGORIES').flatMap(entry => splitValue(entry.value, ',').map(unescapeText));
    if (categories.length) {
        data.categories = categories;
    }
    const attachments = managedAttachments(vtodo);
    if (attachments.length) {
        data.attachments = attachments;
    }
    return data;
}

export function taskLines(data: Record<string, any>, uid: string, stampTime: string): string[] {
    const lines = ['BEGIN:VTODO', `UID:${uid}`, `DTSTAMP:${utcStamp(Date.parse(stampTime))}`, `SUMMARY:${escapeText(data.title || '')}`];
    lines.push(`STATUS:${STATUS_OUT[data.status] || 'NEEDS-ACTION'}`);
    if (data.notes) {
        lines.push(`DESCRIPTION:${escapeText(data.notes)}`);
    }
    if (data.due) {
        lines.push(`DUE:${utcStamp(Date.parse(data.due))}`);
    }
    if (data.completed) {
        lines.push(`COMPLETED:${utcStamp(Date.parse(data.completed))}`);
    }
    if (data.importance === 'high' || data.importance === 'low') {
        lines.push(`PRIORITY:${data.importance === 'high' ? 1 : 9}`);
    }
    if (Array.isArray(data.categories) && data.categories.length) {
        lines.push(`CATEGORIES:${data.categories.map(escapeText).join(',')}`);
    }
    lines.push(...attachLines(data), 'END:VTODO');
    return lines;
}

// -- contacts

export const CONTACT_KEYS = [
    'uid',
    'displayName',
    'givenName',
    'surname',
    'middleName',
    'title',
    'generation',
    'nickName',
    'emailAddresses',
    'businessPhones',
    'homePhones',
    'mobilePhone',
    'otherPhones',
    'homeAddress',
    'businessAddress',
    'otherAddress',
    'companyName',
    'department',
    'jobTitle',
    'birthday',
    'personalNotes',
    'businessHomePage',
    'photo'
];

const ADDRESS_SLOT: Record<string, string> = { home: 'homeAddress', work: 'businessAddress' };
const typesOf = (entry: Property) => (entry.params.TYPE || '').toLowerCase().split(',');

function readBirthday(value: string): string | undefined {
    const full = /^(\d{4})-?(\d{2})-?(\d{2})/.exec(value);
    if (full) {
        return `${full[1]}-${full[2]}-${full[3]}T00:00:00Z`;
    }
    const yearless = /^--(\d{2})-?(\d{2})$/.exec(value);
    return yearless ? `--${yearless[1]}-${yearless[2]}` : undefined;
}

export function contactFields(vcard: Component): Record<string, any> {
    const data: Record<string, any> = {};
    const uid = text(vcard, 'UID');
    if (uid) {
        data.uid = uid;
    }
    data.displayName = text(vcard, 'FN') || '';
    const name = prop(vcard, 'N');
    if (name) {
        const [surname, givenName, middleName, title, generation] = splitValue(name.value, ';').map(unescapeText);
        Object.assign(data, { surname, givenName, middleName, title, generation });
    }
    data.nickName = text(vcard, 'NICKNAME');
    const emails = props(vcard, 'EMAIL');
    if (emails.length) {
        data.emailAddresses = emails.map(entry => {
            const type = typesOf(entry).find(value => value === 'work' || value === 'home');
            return {
                address: unescapeText(entry.value).replace(/^mailto:/i, ''),
                name: data.displayName || unescapeText(entry.value),
                ...(type ? { type } : {})
            };
        });
    }
    const phones = props(vcard, 'TEL').map(entry => ({ types: typesOf(entry), number: unescapeText(entry.value).replace(/^tel:/i, '') }));
    const pick = (type: string) => phones.filter(entry => entry.types.includes(type)).map(entry => entry.number);
    data.businessPhones = pick('work').length ? pick('work') : undefined;
    data.homePhones = pick('home').length ? pick('home') : undefined;
    data.mobilePhone = pick('cell')[0];
    const others = phones.filter(entry => !['work', 'home', 'cell'].some(type => entry.types.includes(type)));
    data.otherPhones = others.length ? others.map(entry => ({ number: entry.number, type: entry.types.find(Boolean) || null })) : undefined;
    for (const entry of props(vcard, 'ADR')) {
        const slot = ADDRESS_SLOT[typesOf(entry).find(type => type in ADDRESS_SLOT) || ''] || 'otherAddress';
        if (data[slot]) {
            continue;
        }
        const [, , street, city, state, postalCode, countryOrRegion] = splitValue(entry.value, ';').map(unescapeText);
        data[slot] = compact({ street, city, state, postalCode, countryOrRegion });
    }
    const org = prop(vcard, 'ORG');
    if (org) {
        const [companyName, department] = splitValue(org.value, ';').map(unescapeText);
        Object.assign(data, { companyName, department });
    }
    data.jobTitle = text(vcard, 'TITLE');
    const birthday = text(vcard, 'BDAY');
    data.birthday = birthday ? readBirthday(birthday) : undefined;
    data.personalNotes = text(vcard, 'NOTE');
    data.businessHomePage = text(vcard, 'URL');
    const photo = prop(vcard, 'PHOTO');
    if (photo) {
        const inline = /^data:([\w/+.-]+);base64,(.*)$/.exec(photo.value);
        if (inline) {
            data.photo = { contentType: inline[1], content: inline[2] };
        } else if ((photo.params.ENCODING || '').toLowerCase() === 'b' || (photo.params.ENCODING || '').toLowerCase() === 'base64') {
            const type = (photo.params.TYPE || 'jpeg').toLowerCase();
            data.photo = { contentType: type.includes('/') ? type : `image/${type}`, content: photo.value.replace(/\s+/g, '') };
        }
    }
    for (const key of Object.keys(data)) {
        if (data[key] === undefined || data[key] === '') {
            if (key !== 'displayName') {
                delete data[key];
            }
        }
    }
    return data;
}

function compact(object: Record<string, string | undefined>): Record<string, string> {
    return Object.fromEntries(Object.entries(object).filter(([, value]) => value)) as Record<string, string>;
}

const component = (value: unknown) => escapeText(String(value ?? ''));

/** A vCard 3.0 (what CardDAV servers commonly serve) from store fields */
export function contactLines(data: Record<string, any>, uid: string, revision: string): string[] {
    const display = data.displayName || [data.givenName, data.surname].filter(Boolean).join(' ') || (data.emailAddresses || [])[0]?.address || '';
    const lines = ['BEGIN:VCARD', 'VERSION:3.0', 'PRODID:-//ImapKit//CardDAV//EN', `UID:${uid}`, `FN:${escapeText(display)}`];
    lines.push(`N:${[data.surname, data.givenName, data.middleName, data.title, data.generation].map(component).join(';')}`);
    if (data.nickName) {
        lines.push(`NICKNAME:${escapeText(data.nickName)}`);
    }
    for (const entry of data.emailAddresses || []) {
        lines.push(`EMAIL;TYPE=INTERNET${entry.type ? ',' + String(entry.type).toUpperCase() : ''}:${entry.address}`);
    }
    for (const number of data.businessPhones || []) {
        lines.push(`TEL;TYPE=WORK:${number}`);
    }
    for (const number of data.homePhones || []) {
        lines.push(`TEL;TYPE=HOME:${number}`);
    }
    if (data.mobilePhone) {
        lines.push(`TEL;TYPE=CELL:${data.mobilePhone}`);
    }
    for (const entry of data.otherPhones || []) {
        lines.push(`TEL${entry.type ? `;TYPE=${String(entry.type).toUpperCase()}` : ''}:${entry.number}`);
    }
    for (const [type, slot] of [
        ['HOME', 'homeAddress'],
        ['WORK', 'businessAddress'],
        ['OTHER', 'otherAddress']
    ]) {
        const address = data[slot];
        if (address && Object.values(address).some(Boolean)) {
            lines.push(
                `ADR;TYPE=${type}:;;${[address.street, address.city, address.state, address.postalCode, address.countryOrRegion].map(component).join(';')}`
            );
        }
    }
    if (data.companyName || data.department) {
        lines.push(`ORG:${component(data.companyName)}${data.department ? ';' + component(data.department) : ''}`);
    }
    if (data.jobTitle) {
        lines.push(`TITLE:${escapeText(data.jobTitle)}`);
    }
    if (data.birthday) {
        lines.push(`BDAY:${data.birthday.startsWith('--') ? data.birthday : data.birthday.slice(0, 10)}`);
    }
    if (data.personalNotes) {
        lines.push(`NOTE:${escapeText(data.personalNotes)}`);
    }
    if (data.businessHomePage) {
        lines.push(`URL:${data.businessHomePage}`);
    }
    if (data.photo && data.photo.content) {
        lines.push(
            `PHOTO;ENCODING=b;TYPE=${String(data.photo.contentType || 'image/jpeg')
                .replace(/^image\//, '')
                .toUpperCase()}:${data.photo.content}`
        );
    }
    lines.push(`REV:${utcStamp(Date.parse(revision))}`, 'END:VCARD');
    return lines;
}

/** Whether the text of a vCard property contains a value (addressbook-query text-match) */
export function cardValues(vcard: Component, name: string): string[] {
    return props(vcard, name.toUpperCase()).map(entry => unescapeText(entry.value));
}

export { prop as findProperty, props as findProperties, text as propertyText };
