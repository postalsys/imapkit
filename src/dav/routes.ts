/**
 * CalDAV (RFC 4791) and CardDAV (RFC 6352) over the account's calendars, task lists and address books
 * (src/pim/store.ts), with the `dav` option, on an HTTP server of its own. What Microsoft Graph and the Google APIs
 * show of an account is what this shows of it: an event made through one is a resource here, and a resource PUT here
 * is an event there.
 *
 * Paths: `/.well-known/caldav` and `/.well-known/carddav` redirect to `/dav/`, which names the principal
 * (`/dav/principals/<user>/`); its homes are `/dav/calendars/<user>/` (calendars and task lists, VEVENT or VTODO
 * collections) and `/dav/addressbooks/<user>/`. Logins are HTTP Basic with a user's password, asked for with a 401
 * challenge first (`WWW-Authenticate: Basic`); a path names its user, and a user reaches only its own.
 *
 * Methods: OPTIONS, PROPFIND (Depth 0 and 1), PROPPATCH, MKCALENDAR, extended MKCOL, GET, HEAD, PUT (If-Match,
 * If-None-Match: *), DELETE, POST (managed attachments, RFC 8607 in src/dav/attachments.ts, and free-busy requests to
 * the scheduling outbox), and REPORT calendar-query (comp-filter, time-range with series expanded, prop-filter
 * text-match, calendar-data with expand), calendar-multiget, addressbook-query, addressbook-multiget and
 * sync-collection (RFC 6578). Meetings between the server's users are scheduled on the server (RFC 6638,
 * src/dav/schedule.ts).
 */

import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import type { IMAPServer } from '../server.js';
import { isLoopback, readRaw, safeEqual } from '../rest.js';
import { PimStore, type CollectionKind, type PimCollection, type PimItem } from '../pim/store.js';
import { OCCURRENCE_LIMIT, expand, parseSeries } from '../pim/recurrence.js';
import { inRange, seriesZone } from '../pim/time.js';
import {
    MAX_ATTACHMENTS_PER_RESOURCE,
    MAX_ATTACHMENT_SIZE,
    MAX_ATTACHMENT_STORAGE,
    attachmentPath,
    attachmentState,
    davState,
    newManagedId,
    parseAttachmentUrl,
    readContentType,
    readFilename,
    storedSize,
    type DavState
} from './attachments.js';
import {
    INBOX_LIMIT,
    INBOX_SIZE_LIMIT,
    addressOf,
    freeBusyReply,
    freeBusyWindow,
    localUser,
    schedule,
    type BusyPeriod,
    type InboxMessage,
    type SchedulingView,
    type ViewOf
} from './schedule.js';
import { NS, NS_ATTRS, XML_DECL, XmlError, child, childrenOf, el, escapeXml, parseXml, prefixed, type XmlElement } from './xml.js';
import {
    CONTACT_KEYS,
    EVENT_KEYS,
    ICalError,
    TASK_KEYS,
    calendarLines,
    cardValues,
    componentLines,
    managedAttachments,
    contactFields,
    contactLines,
    eventFields,
    eventLines,
    findProperties,
    parseComponent,
    propertyText,
    readTime,
    serialize,
    taskFields,
    taskLines,
    utcStamp,
    type Component
} from './ical.js';

const XML_LIMIT = 1024 * 1024;
const PUT_LIMIT = 8 * 1024 * 1024;
const REALM = 'ImapKit DAV';
const SYNC_PREFIX = 'https://imapkit.invalid/ns/sync/';
const NAME_LIMIT = 255;
const MULTIGET_LIMIT = 1000;

const DAV_HEADER = '1, 3, extended-mkcol, calendar-access, calendar-auto-schedule, calendar-managed-attachments, addressbook';
const ALLOW = 'OPTIONS, GET, HEAD, POST, PUT, DELETE, PROPFIND, PROPPATCH, MKCALENDAR, MKCOL, REPORT';

class DavError extends Error {
    status: number;
    /** a precondition element (XML) for the DAV:error body */
    condition: string;
    headers: Record<string, string>;
    constructor(status: number, message: string, condition = '', headers: Record<string, string> = {}) {
        super(message);
        this.status = status;
        this.condition = condition;
        this.headers = headers;
    }
}

interface Answer {
    status: number;
    body?: string | Buffer | undefined;
    contentType?: string | undefined;
    headers?: Record<string, string> | undefined;
}

type Family = 'calendars' | 'addressbooks';

type Resource =
    | { type: 'root' | 'principal'; href: string }
    | { type: 'inbox' | 'outbox'; href: string }
    | { type: 'message'; href: string; name: string; message: InboxMessage }
    | { type: 'home'; href: string; family: Family }
    | { type: 'collection'; href: string; family: Family; collection: PimCollection }
    | { type: 'object'; href: string; family: Family; collection: PimCollection; item: PimItem };

const FAMILY_KINDS: Record<Family, CollectionKind[]> = { calendars: ['calendar', 'tasklist'], addressbooks: ['addressbook'] };

const encodeSegment = (value: string) => encodeURIComponent(value).replace(/%40/g, '@');

const multistatus = (responses: string[], extra = '') => `${XML_DECL}<d:multistatus ${NS_ATTRS}>${responses.join('')}${extra}</d:multistatus>`;

const statusLine = (status: number) => `HTTP/1.1 ${status} ${http.STATUS_CODES[status] || ''}`;

/** One response of a multistatus: found properties under 200, the others under 404 */
function propResponse(href: string, found: string[], missing: string[]): string {
    const stats = [];
    if (found.length) {
        stats.push(`<d:propstat><d:prop>${found.join('')}</d:prop><d:status>${statusLine(200)}</d:status></d:propstat>`);
    }
    if (missing.length) {
        stats.push(`<d:propstat><d:prop>${missing.join('')}</d:prop><d:status>${statusLine(404)}</d:status></d:propstat>`);
    }
    return `<d:response><d:href>${escapeXml(href)}</d:href>${stats.join('')}</d:response>`;
}

/** An iCalendar DATE-TIME attribute of a time-range (20240101T000000Z) */
function rangeInstant(value: string | undefined, name: string): number | undefined {
    if (value === undefined) {
        return undefined;
    }
    const parsed = readTime({ name, params: {}, value });
    if (!parsed || !inRange(parsed.instant)) {
        throw new DavError(400, `The time-range ${name} must be a UTC date-time between 1900 and 2200`, el(NS.c, 'valid-filter'));
    }
    return parsed.instant;
}

/** Whether text-match matches the values of a property (collation i;ascii-casemap unless i;octet) */
function textMatches(match: XmlElement, values: string[]): boolean {
    const octet = match.attrs.collation === 'i;octet';
    const needle = octet ? match.text : match.text.toLowerCase();
    const type = match.attrs['match-type'] || 'contains';
    const test = (value: string) => {
        const hay = octet ? value : value.toLowerCase();
        return type === 'equals'
            ? hay === needle
            : type === 'starts-with'
              ? hay.startsWith(needle)
              : type === 'ends-with'
                ? hay.endsWith(needle)
                : hay.includes(needle);
    };
    const hit = values.some(test);
    return match.attrs['negate-condition'] === 'yes' ? !hit : hit;
}

/** A prop-filter over the values of one property: is-not-defined, text-match, or defined */
function propFilterMatches(filter: XmlElement, ns: string, values: string[]): boolean {
    if (child(filter, ns, 'is-not-defined')) {
        return !values.length;
    }
    const matches = childrenOf(filter, ns, 'text-match');
    if (!matches.length) {
        return values.length > 0;
    }
    return filter.attrs.test === 'allof' ? matches.every(match => textMatches(match, values)) : matches.some(match => textMatches(match, values));
}

/** The scheduling inbox and outbox of a calendar home (RFC 6638), names no collection a client makes can take */
const BOXES = ['inbox', 'outbox'];

const MAX_FREEBUSY_WINDOW = 62 * 86400000;

class DavView implements SchedulingView {
    server: IMAPServer;
    user: string;
    pim: PimStore;
    dav: DavState;

    constructor(server: IMAPServer, user: string) {
        this.server = server;
        this.user = user;
        this.pim = new PimStore(server);
        this.dav = davState(server);
    }

    // -- paths

    get userSegment(): string {
        return encodeSegment(this.user);
    }

    principalHref = () => `/dav/principals/${this.userSegment}/`;
    homeHref = (family: Family) => `/dav/${family}/${this.userSegment}/`;
    familyOf = (collection: PimCollection): Family => (collection.kind === 'addressbook' ? 'addressbooks' : 'calendars');
    collectionSegment = (collection: PimCollection) => this.dav.collections[collection.id] || collection.id;
    collectionHref = (collection: PimCollection) => `${this.homeHref(this.familyOf(collection))}${encodeSegment(this.collectionSegment(collection))}/`;
    extension = (collection: PimCollection) => (collection.kind === 'addressbook' ? '.vcf' : '.ics');
    objectName = (item: PimItem, collection: PimCollection) => this.dav.names[item.id] || item.id + this.extension(collection);
    objectHref = (item: PimItem, collection: PimCollection) => this.collectionHref(collection) + encodeSegment(this.objectName(item, collection));

    /** The members of a collection that are resources: an exception of a series is part of its series' resource */
    objects(collection: PimCollection): PimItem[] {
        return this.pim.items(collection.id).filter(item => !item.data.seriesId);
    }

    findCollection(family: Family, segment: string): PimCollection | undefined {
        return Object.values(this.pim.state.collections).find(
            collection => FAMILY_KINDS[family].includes(collection.kind) && this.collectionSegment(collection) === segment
        );
    }

    /** The resource of a path; null for a path that would name a resource that does not exist (yet) */
    resolve(segments: string[]): { resource: Resource | null; family?: Family; collection?: PimCollection; name?: string } {
        if (!segments.length) {
            return { resource: { type: 'root', href: '/' } };
        }
        if (segments[0] !== 'dav') {
            throw new DavError(404, 'Not found');
        }
        const [, family, user, collectionSegment, name, ...rest] = segments;
        if (family === undefined) {
            return { resource: { type: 'root', href: '/dav/' } };
        }
        if (family !== 'principals' && family !== 'calendars' && family !== 'addressbooks') {
            throw new DavError(404, 'Not found');
        }
        if (user === undefined) {
            return { resource: { type: 'root', href: `/dav/${family}/` } };
        }
        if (user.toLowerCase() !== this.user.toLowerCase()) {
            // a path of another user, whether or not that user exists
            throw new DavError(403, 'Access to the resources of another user is not allowed', el(NS.d, 'need-privileges'));
        }
        if (family === 'principals') {
            if (collectionSegment !== undefined) {
                throw new DavError(404, 'Not found');
            }
            return { resource: { type: 'principal', href: this.principalHref() } };
        }
        if (collectionSegment === undefined) {
            return { resource: { type: 'home', href: this.homeHref(family), family } };
        }
        if (rest.length) {
            throw new DavError(404, 'Not found');
        }
        if (family === 'calendars' && BOXES.includes(collectionSegment)) {
            return this.resolveBox(collectionSegment as 'inbox' | 'outbox', name);
        }
        const collection = this.findCollection(family, collectionSegment);
        if (name === undefined) {
            return {
                resource: collection ? { type: 'collection', href: this.collectionHref(collection), family, collection } : null,
                family,
                name: collectionSegment
            };
        }
        if (!collection) {
            throw new DavError(409, 'The collection does not exist');
        }
        const item = this.objects(collection).find(entry => this.objectName(entry, collection) === name);
        return {
            resource: item ? { type: 'object', href: this.objectHref(item, collection), family, collection, item } : null,
            family,
            collection,
            name
        };
    }

    resolveBox(box: 'inbox' | 'outbox', name: string | undefined): ReturnType<DavView['resolve']> {
        const href = `${this.homeHref('calendars')}${box}/`;
        if (name === undefined) {
            return { resource: { type: box, href } };
        }
        if (box === 'outbox') {
            throw new DavError(404, 'Not found');
        }
        const message = Object.hasOwn(this.inbox(), name) ? this.inbox()[name] : undefined;
        return { resource: message ? { type: 'message', href: href + encodeSegment(name), name, message } : null };
    }

    inbox = (): Record<string, InboxMessage> => (this.dav.inbox ??= {});

    /** what calendar-data with expand has added to this request's response so far */
    expanded = 0;

    // -- resource content

    exceptions(item: PimItem): PimItem[] {
        return this.pim.items(item.collection).filter(entry => entry.data.seriesId === item.id);
    }

    /** What a resource's text depends on: its version, and for a series the versions of its exceptions */
    signature(item: PimItem): string {
        if (item.kind !== 'event') {
            return String(item.version);
        }
        const exceptions = this.exceptions(item)
            .map(entry => `${entry.id}:${entry.version}`)
            .sort();
        return exceptions.length
            ? `${item.version}-${crypto.createHash('sha1').update(exceptions.join(',')).digest('hex').slice(0, 12)}`
            : String(item.version);
    }

    etag = (item: PimItem) => `"${this.signature(item)}"`;

    uidOf = (item: PimItem) => item.data.uid || (item.kind === 'contact' ? item.id : `${item.id}@imapkit`);

    /** The text of a resource: as a DAV client wrote it while nothing changed it elsewhere, else from its fields */
    text(item: PimItem): string {
        const stored = item.data.dav;
        if (stored && stored.signature === this.signature(item)) {
            return stored.text;
        }
        if (item.kind === 'contact') {
            return serialize(contactLines(item.data, this.uidOf(item), item.updated));
        }
        if (item.kind === 'task') {
            return serialize(calendarLines(taskLines(item.data, this.uidOf(item), item.updated)));
        }
        const exceptions = this.exceptions(item);
        const skip = new Set(exceptions.map(entry => utcStamp(Date.parse(entry.data.originalStart))));
        const lines = eventLines(item.data, this.uidOf(item), item.updated, { skipExdates: skip });
        for (const exception of exceptions) {
            lines.push(
                ...eventLines(exception.data, this.uidOf(item), exception.updated, {
                    recurrenceId: exception.data.originalStart,
                    seriesZone: item.data.timeZone
                })
            );
        }
        return serialize(calendarLines(lines));
    }

    contentType = (item: PimItem) => (item.kind === 'contact' ? 'text/vcard; charset=utf-8' : 'text/calendar; charset=utf-8');

    lastSeq(collection: PimCollection): number {
        const log = this.pim.state.log;
        for (let i = log.length - 1; i >= 0; i--) {
            if (log[i].collection === collection.id) {
                return log[i].seq;
            }
        }
        return 0;
    }

    syncToken = (collection: PimCollection) => `${SYNC_PREFIX}${collection.id}/${this.pim.latest()}`;

    // -- properties

    /** A property of a resource as XML (the element and its value), undefined when the resource has none */
    property(resource: Resource, ns: string, name: string): string | undefined {
        const value = this.propertyValue(resource, prefixed(ns, name));
        return value === undefined ? undefined : el(ns, name, value);
    }

    propertyValue(resource: Resource, key: string): string | undefined {
        const privileges = `<d:privilege><d:read/></d:privilege><d:privilege><d:write/></d:privilege><d:privilege><d:write-properties/></d:privilege><d:privilege><d:write-content/></d:privilege><d:privilege><d:bind/></d:privilege><d:privilege><d:unbind/></d:privilege><d:privilege><d:read-current-user-privilege-set/></d:privilege>`;
        switch (key) {
            case 'd:current-user-principal':
            case 'd:principal-URL':
            case 'd:owner':
                return `<d:href>${escapeXml(this.principalHref())}</d:href>`;
            case 'd:current-user-privilege-set':
                return privileges;
        }
        if (resource.type === 'root' || resource.type === 'principal') {
            switch (key) {
                case 'd:resourcetype':
                    return resource.type === 'principal' ? '<d:collection/><d:principal/>' : '<d:collection/>';
                case 'd:displayname':
                    return resource.type === 'principal' ? escapeXml(this.user) : undefined;
                case 'c:calendar-home-set':
                    return `<d:href>${escapeXml(this.homeHref('calendars'))}</d:href>`;
                case 'card:addressbook-home-set':
                    return `<d:href>${escapeXml(this.homeHref('addressbooks'))}</d:href>`;
                case 'c:calendar-user-address-set':
                    return `<d:href>mailto:${escapeXml(this.user)}</d:href><d:href>${escapeXml(this.principalHref())}</d:href>`;
                case 'c:schedule-inbox-URL':
                case 'c:schedule-outbox-URL':
                    return `<d:href>${escapeXml(`${this.homeHref('calendars')}${key === 'c:schedule-inbox-URL' ? 'inbox' : 'outbox'}/`)}</d:href>`;
                case 'c:calendar-user-type':
                    return resource.type === 'principal' ? 'INDIVIDUAL' : undefined;
            }
            return undefined;
        }
        if (resource.type === 'inbox' || resource.type === 'outbox') {
            return this.boxProperty(resource.type, key);
        }
        if (resource.type === 'message') {
            return this.messageProperty(resource.message, key);
        }
        if (resource.type === 'home') {
            switch (key) {
                case 'd:resourcetype':
                    return '<d:collection/>';
                case 'c:managed-attachments-server-URL':
                    // empty: this server keeps the files itself (RFC 8607 section 6.1)
                    return resource.family === 'calendars' ? '' : undefined;
            }
            return undefined;
        }
        if (resource.type === 'collection') {
            const collection = resource.collection;
            switch (key) {
                case 'd:resourcetype':
                    return collection.kind === 'addressbook' ? '<d:collection/><card:addressbook/>' : '<d:collection/><c:calendar/>';
                case 'd:displayname':
                    return escapeXml(collection.name);
                case 'cs:getctag':
                    return escapeXml(`${collection.version}-${this.lastSeq(collection)}`);
                case 'd:sync-token':
                    return escapeXml(this.syncToken(collection));
                case 'd:supported-report-set': {
                    const reports =
                        collection.kind === 'addressbook'
                            ? ['card:addressbook-query', 'card:addressbook-multiget']
                            : ['c:calendar-query', 'c:calendar-multiget'];
                    return [...reports, 'd:sync-collection']
                        .map(report => `<d:supported-report><d:report><${report}/></d:report></d:supported-report>`)
                        .join('');
                }
                case 'c:supported-calendar-component-set':
                    return collection.kind === 'addressbook' ? undefined : `<c:comp name="${collection.kind === 'tasklist' ? 'VTODO' : 'VEVENT'}"/>`;
                case 'c:calendar-description':
                case 'card:addressbook-description':
                    return collection.data?.description ? escapeXml(collection.data.description) : undefined;
                case 'ical:calendar-color':
                    return collection.kind !== 'addressbook' && collection.data?.color ? escapeXml(collection.data.color) : undefined;
                case 'd:getlastmodified':
                    return new Date(collection.updated).toUTCString();
                case 'c:max-attachment-size':
                    return collection.kind === 'addressbook' ? undefined : String(MAX_ATTACHMENT_SIZE);
                case 'c:max-attachments-per-resource':
                    return collection.kind === 'addressbook' ? undefined : String(MAX_ATTACHMENTS_PER_RESOURCE);
            }
            return undefined;
        }
        const item = (resource as Resource & { type: 'object' }).item;
        switch (key) {
            case 'd:resourcetype':
                return '';
            case 'd:getetag':
                return escapeXml(this.etag(item));
            case 'd:getcontenttype':
                return this.contentType(item);
            case 'd:getcontentlength':
                return String(Buffer.byteLength(this.text(item)));
            case 'd:getlastmodified':
                return new Date(item.updated).toUTCString();
            case 'c:calendar-data':
                return item.kind === 'contact' ? undefined : escapeXml(this.text(item));
            case 'card:address-data':
                return item.kind === 'contact' ? escapeXml(this.text(item)) : undefined;
        }
        return undefined;
    }

    boxProperty(box: 'inbox' | 'outbox', key: string): string | undefined {
        switch (key) {
            case 'd:resourcetype':
                return `<d:collection/><c:schedule-${box}/>`;
            case 'd:displayname':
                return box === 'inbox' ? 'Inbox' : 'Outbox';
            case 'c:schedule-default-calendar-URL':
                return box === 'inbox' ? `<d:href>${escapeXml(this.collectionHref(this.pim.primary('calendar')))}</d:href>` : undefined;
            case 'cs:getctag': {
                const messages = Object.values(this.inbox());
                return box === 'inbox'
                    ? escapeXml(`${messages.length}-${messages.reduce((last, entry) => (entry.at > last ? entry.at : last), '')}`)
                    : undefined;
            }
        }
        return undefined;
    }

    messageProperty(message: InboxMessage, key: string): string | undefined {
        switch (key) {
            case 'd:resourcetype':
                return '';
            case 'd:getetag':
                return escapeXml(messageEtag(message));
            case 'd:getcontenttype':
                return 'text/calendar; charset=utf-8';
            case 'd:getcontentlength':
                return String(Buffer.byteLength(message.text));
            case 'd:getlastmodified':
                return new Date(message.at).toUTCString();
            case 'c:calendar-data':
                return escapeXml(message.text);
        }
        return undefined;
    }

    /** A multistatus response with the properties asked for (allprop when `wanted` is null) */
    propsOf(resource: Resource, wanted: XmlElement[] | null): string {
        // a property asked for twice is answered once
        const asked = (wanted || ALLPROP.map(([ns, name]) => ({ ns, name, attrs: {}, children: [], text: '' }))).filter(
            (entry, i, list) => list.findIndex(other => other.ns === entry.ns && other.name === entry.name) === i
        );
        const found: string[] = [];
        const missing: string[] = [];
        for (const entry of asked) {
            const expandTo = entry.ns === NS.c && entry.name === 'calendar-data' && resource.type === 'object' ? child(entry, NS.c, 'expand') : undefined;
            const value = expandTo
                ? this.expandedData((resource as Resource & { type: 'object' }).item, expandTo)
                : this.property(resource, entry.ns, entry.name);
            if (value !== undefined) {
                found.push(value);
            } else if (wanted) {
                missing.push(el(entry.ns, entry.name));
            }
        }
        return propResponse(resource.href, found, missing);
    }

    /**
     * calendar-data with expand (RFC 4791 section 9.6.5): the instances of an event that overlap the window, each a
     * VEVENT of its own with a RECURRENCE-ID and its times in UTC, and no recurrence rule left. A task is as it is
     */
    expandedData(item: PimItem, window: XmlElement): string | undefined {
        if (item.kind === 'contact') {
            return undefined;
        }
        const from = rangeInstant(window.attrs.start, 'start');
        const to = rangeInstant(window.attrs.end, 'end');
        if (from === undefined || to === undefined || to <= from) {
            throw new DavError(400, 'expand needs a start and an end after it', el(NS.c, 'valid-filter'));
        }
        if (item.kind === 'task') {
            return el(NS.c, 'calendar-data', escapeXml(this.text(item)));
        }
        const events = parseComponent(this.text(item)).components.filter(component => component.name === 'VEVENT');
        const master = events.find(component => !findProperties(component, 'RECURRENCE-ID').length);
        const overlaps = (start: number, end: number) => start < to && Math.max(end, start + 1) > from;
        const allDay = !!item.data.allDay;
        const stamp = (instant: number) => (allDay ? `;VALUE=DATE:${utcStamp(instant).slice(0, 8)}` : `:${utcStamp(instant)}`);
        const instance = (component: Component, start: number, end: number, recurrenceId?: number): string[] => {
            const kept = component.props.filter(entry => !TIMING.has(entry.name));
            const times = [`DTSTART${stamp(start)}`, `DTEND${stamp(end)}`];
            if (recurrenceId !== undefined) {
                times.unshift(`RECURRENCE-ID${stamp(recurrenceId)}`);
            }
            const lines = componentLines({ ...component, props: kept });
            return [lines[0], ...times, ...lines.slice(1)];
        };
        const out: string[] = [];
        const start = Date.parse(item.data.start);
        const end = Date.parse(item.data.end);
        // stop building instances once they pass what the response may hold
        const room = () => out.reduce((total, line) => total + line.length, 0) + this.expanded <= EXPAND_LIMIT;
        if (master && item.data.recurrence) {
            let occurrences: { start: number; end: number }[];
            try {
                occurrences = expand(parseSeries(item.data.recurrence), start, end, from, to, OCCURRENCE_LIMIT, seriesZone(item));
            } catch {
                occurrences = overlaps(start, end) ? [{ start, end }] : [];
            }
            for (const occurrence of occurrences) {
                out.push(...instance(master, occurrence.start, occurrence.end, occurrence.start));
                if (!room()) {
                    break;
                }
            }
        } else if (master && overlaps(start, end)) {
            out.push(...instance(master, start, end));
        }
        for (const override of events.filter(component => component !== master)) {
            const fields = eventFields(override, this.user);
            const at = (readTime(findProperties(override, 'RECURRENCE-ID')[0]) as { instant: number }).instant;
            const [overrideStart, overrideEnd] = [Date.parse(fields.start), Date.parse(fields.end)];
            if (overlaps(overrideStart, overrideEnd)) {
                out.push(...instance(override, overrideStart, overrideEnd, at));
            }
        }
        const text = serialize(calendarLines(out));
        this.expanded += text.length;
        if (this.expanded > EXPAND_LIMIT) {
            throw new DavError(
                403,
                'The expanded instances are too large for one response; ask for a shorter window',
                el(NS.d, 'number-of-matches-within-limits')
            );
        }
        return el(NS.c, 'calendar-data', escapeXml(text));
    }

    children(resource: Resource): Resource[] {
        if (resource.type === 'home') {
            const collections: Resource[] = Object.values(this.pim.state.collections)
                .filter(collection => FAMILY_KINDS[resource.family].includes(collection.kind))
                .map(collection => ({ type: 'collection', href: this.collectionHref(collection), family: resource.family, collection }));
            const boxes: Resource[] =
                resource.family === 'calendars' ? BOXES.map(box => ({ type: box as 'inbox' | 'outbox', href: `${resource.href}${box}/` })) : [];
            return [...collections, ...boxes];
        }
        if (resource.type === 'inbox') {
            return Object.entries(this.inbox()).map(([name, message]) => ({ type: 'message', href: resource.href + encodeSegment(name), name, message }));
        }
        if (resource.type === 'collection') {
            return this.objects(resource.collection).map(item => ({
                type: 'object',
                href: this.objectHref(item, resource.collection),
                family: resource.family,
                collection: resource.collection,
                item
            }));
        }
        return [];
    }

    // -- methods

    propfind(resource: Resource, depth: string, body: XmlElement | null): Answer {
        if (depth === 'infinity') {
            throw new DavError(403, 'Depth: infinity is not supported', el(NS.d, 'propfind-finite-depth'));
        }
        if (body && !(body.ns === NS.d && body.name === 'propfind')) {
            throw new DavError(400, 'Expected a DAV:propfind body');
        }
        const targets = [resource, ...(depth === '0' ? [] : this.children(resource))];
        if (body && child(body, NS.d, 'propname')) {
            const names = (target: Resource) =>
                propResponse(
                    target.href,
                    ALLPROP.filter(([ns, name]) => this.property(target, ns, name) !== undefined).map(([ns, name]) => el(ns, name)),
                    []
                );
            return { status: 207, body: multistatus(targets.map(names)) };
        }
        // no prop element (allprop, or an empty body) answers the common properties
        const wanted = child(body || undefined, NS.d, 'prop')?.children || null;
        return { status: 207, body: multistatus(targets.map(target => this.propsOf(target, wanted))) };
    }

    proppatch(resource: Resource, body: XmlElement | null): Answer {
        if (resource.type !== 'collection') {
            throw new DavError(403, 'Only the properties of a collection can be changed', el(NS.d, 'cannot-modify-protected-property'));
        }
        if (!body || body.ns !== NS.d || body.name !== 'propertyupdate') {
            throw new DavError(400, 'Expected a DAV:propertyupdate body');
        }
        const changes: { ns: string; name: string; value: string | undefined }[] = [];
        for (const action of body.children) {
            const remove = action.ns === NS.d && action.name === 'remove';
            if (action.ns !== NS.d || (action.name !== 'set' && !remove)) {
                continue;
            }
            for (const entry of child(action, NS.d, 'prop')?.children || []) {
                changes.push({ ns: entry.ns, name: entry.name, value: remove ? undefined : entry.text });
            }
        }
        const settable = (ns: string, name: string) =>
            (ns === NS.d && name === 'displayname') ||
            (ns === NS.c && name === 'calendar-description') ||
            (ns === NS.card && name === 'addressbook-description') ||
            (ns === NS.ical && name === 'calendar-color');
        const refused = changes.filter(change => !settable(change.ns, change.name));
        if (refused.length) {
            // RFC 4918 section 9.2: all or nothing, the others fail with 424
            const failed = (status: number, list: typeof changes) =>
                list.length
                    ? `<d:propstat><d:prop>${list.map(change => el(change.ns, change.name)).join('')}</d:prop><d:status>${statusLine(status)}</d:status></d:propstat>`
                    : '';
            const others = changes.filter(change => settable(change.ns, change.name));
            return {
                status: 207,
                body: multistatus([`<d:response><d:href>${escapeXml(resource.href)}</d:href>${failed(403, refused)}${failed(424, others)}</d:response>`])
            };
        }
        const data: Record<string, string | undefined> = {};
        let name: string | undefined;
        for (const change of changes) {
            if (change.name === 'displayname') {
                if (change.value === undefined || !change.value.trim()) {
                    throw new DavError(409, 'A collection needs a display name');
                }
                name = change.value;
            } else {
                data[change.name === 'calendar-color' ? 'color' : 'description'] = change.value || undefined;
            }
        }
        collectionCall(() => this.pim.updateCollection(resource.collection.id, { name, data }));
        return {
            status: 207,
            body: multistatus([
                propResponse(
                    resource.href,
                    changes.map(change => el(change.ns, change.name)),
                    []
                )
            ])
        };
    }

    /** MKCALENDAR and extended MKCOL (RFC 5689): a new calendar, task list or address book in its home */
    mkcollection(method: string, target: ReturnType<DavView['resolve']>, body: XmlElement | null): Answer {
        if (target.resource) {
            throw new DavError(405, 'A resource exists at this path already', el(NS.d, 'resource-must-be-null'));
        }
        if (!target.family || target.collection || target.name === undefined) {
            throw new DavError(403, 'Collections are made in a calendar or address book home');
        }
        if (!validName(target.name)) {
            throw new DavError(400, 'Invalid collection name');
        }
        const props = body ? child(child(body, NS.d, 'set'), NS.d, 'prop') : undefined;
        const displayName = child(props, NS.d, 'displayname')?.text.trim();
        let kind: CollectionKind;
        if (method === 'MKCALENDAR') {
            if (target.family !== 'calendars') {
                throw new DavError(403, 'Calendars are made in the calendar home', el(NS.c, 'calendar-collection-location-ok'));
            }
            const components = childrenOf(child(props, NS.c, 'supported-calendar-component-set'), NS.c, 'comp').map(comp =>
                (comp.attrs.name || '').toUpperCase()
            );
            if (components.some(name => name !== 'VEVENT' && name !== 'VTODO') || (components.includes('VEVENT') && components.includes('VTODO'))) {
                throw new DavError(403, 'A calendar holds either VEVENT or VTODO components', el(NS.c, 'supported-calendar-component'));
            }
            kind = components.includes('VTODO') ? 'tasklist' : 'calendar';
        } else {
            const types = child(props, NS.d, 'resourcetype');
            if (target.family !== 'addressbooks' || !child(types, NS.card, 'addressbook')) {
                throw new DavError(403, 'Only address books are made with MKCOL, in the address book home', el(NS.d, 'valid-resourcetype'));
            }
            kind = 'addressbook';
        }
        const collection = collectionCall(() => this.pim.createCollection(kind, displayName || target.name!));
        this.dav.collections[collection.id] = target.name;
        const description = child(props, NS.c, 'calendar-description') || child(props, NS.card, 'addressbook-description');
        const color = child(props, NS.ical, 'calendar-color');
        if (description || color) {
            this.pim.updateCollection(collection.id, { data: { description: description?.text || undefined, color: color?.text || undefined } });
        }
        return { status: 201, headers: { Location: this.collectionHref(collection) } };
    }

    remove(resource: Resource, ifMatch: string | undefined, scheduleReply = true): Answer {
        if (resource.type === 'collection') {
            if (resource.collection.primary) {
                throw new DavError(403, 'The default collection can not be deleted');
            }
            this.pim.deleteCollection(resource.collection.id);
            delete this.dav.collections[resource.collection.id];
            return { status: 204 };
        }
        if (resource.type === 'message') {
            checkIfMatch(ifMatch, messageEtag(resource.message));
            delete this.inbox()[resource.name];
            return { status: 204 };
        }
        if (resource.type !== 'object') {
            throw new DavError(403, 'This resource can not be deleted');
        }
        checkIfMatch(ifMatch, this.etag(resource.item));
        const files = this.managedIds(resource.item);
        const before = resource.item.kind === 'event' ? parseComponent(this.text(resource.item)) : null;
        for (const exception of this.exceptions(resource.item)) {
            this.pim.deleteItem(exception.id);
        }
        this.pim.deleteItem(resource.item.id);
        this.releaseAttachments(files);
        if (before) {
            schedule(this.server, this.viewOf, this.user, before, null, scheduleReply);
        }
        return { status: 204 };
    }

    get(resource: Resource, head: boolean): Answer {
        if (resource.type === 'message') {
            return {
                status: 200,
                body: head ? undefined : resource.message.text,
                contentType: 'text/calendar; charset=utf-8',
                headers: { ETag: messageEtag(resource.message), ...(head ? { 'Content-Length': String(Buffer.byteLength(resource.message.text)) } : {}) }
            };
        }
        if (resource.type !== 'object') {
            throw new DavError(405, 'Collections have no content to GET', '', { Allow: ALLOW });
        }
        const text = this.text(resource.item);
        return {
            status: 200,
            body: head ? undefined : text,
            contentType: this.contentType(resource.item),
            headers: {
                ETag: this.etag(resource.item),
                'Last-Modified': new Date(resource.item.updated).toUTCString(),
                ...(head ? { 'Content-Length': String(Buffer.byteLength(text)) } : {})
            }
        };
    }

    put(
        target: ReturnType<DavView['resolve']>,
        body: Buffer,
        headers: { ifMatch?: string | undefined; ifNoneMatch?: string | undefined; scheduleReply?: boolean | undefined }
    ): Answer {
        const collection = target.collection;
        if (!collection || target.name === undefined) {
            throw new DavError(405, 'Resources are PUT into a calendar, task list or address book');
        }
        if (!validName(target.name)) {
            throw new DavError(400, 'Invalid resource name');
        }
        const existing = target.resource && target.resource.type === 'object' ? target.resource.item : null;
        if (headers.ifNoneMatch !== undefined && existing && (headers.ifNoneMatch.trim() === '*' || headers.ifNoneMatch.includes(this.etag(existing)))) {
            throw new DavError(412, 'The resource exists already');
        }
        if (headers.ifMatch !== undefined) {
            if (!existing) {
                throw new DavError(412, 'The resource does not exist');
            }
            checkIfMatch(headers.ifMatch, this.etag(existing));
        }
        const text = body.toString('utf-8');
        let parsed: Component;
        try {
            parsed = parseComponent(text);
        } catch (err) {
            throw new DavError(
                400,
                (err as Error).message,
                collection.kind === 'addressbook' ? el(NS.card, 'valid-address-data') : el(NS.c, 'valid-calendar-data')
            );
        }
        const before = existing ? this.managedIds(existing) : [];
        const earlier = existing && existing.kind === 'event' ? parseComponent(this.text(existing)) : null;
        const written =
            collection.kind === 'addressbook' ? this.writeContact(collection, parsed, existing) : this.writeCalendarObject(collection, parsed, existing);
        this.releaseAttachments(before);
        if (!existing) {
            this.dav.names[written.id] = target.name;
            trimNames(this.dav, this.pim);
        }
        // the text is served back as written until another view changes the item
        written.data.dav = { text, signature: this.signature(written) };
        if (written.kind === 'event') {
            schedule(this.server, this.viewOf, this.user, earlier, parsed, headers.scheduleReply !== false);
        }
        return { status: existing ? 204 : 201, headers: { ETag: this.etag(written) } };
    }

    checkUid(collection: PimCollection, uid: string, existing: PimItem | null): void {
        const clash = this.objects(collection).find(item => item !== existing && this.uidOf(item) === uid);
        if (clash) {
            const condition = el(
                collection.kind === 'addressbook' ? NS.card : NS.c,
                'no-uid-conflict',
                `<d:href>${escapeXml(this.objectHref(clash, collection))}</d:href>`
            );
            throw new DavError(403, 'Another resource of the collection has this UID', condition);
        }
    }

    writeContact(collection: PimCollection, vcard: Component, existing: PimItem | null): PimItem {
        if (vcard.name !== 'VCARD') {
            throw new DavError(415, 'An address book holds vCards', el(NS.card, 'supported-address-data'));
        }
        const data = contactFields(vcard);
        if (data.uid) {
            this.checkUid(collection, data.uid, existing);
        }
        return this.store(collection, CONTACT_KEYS, data, existing);
    }

    writeCalendarObject(collection: PimCollection, calendar: Component, existing: PimItem | null): PimItem {
        const invalidObject = (message: string) => new DavError(403, message, el(NS.c, 'valid-calendar-object-resource'));
        if (calendar.name !== 'VCALENDAR') {
            throw new DavError(415, 'A calendar holds iCalendar objects', el(NS.c, 'supported-calendar-data'));
        }
        const wanted = collection.kind === 'tasklist' ? 'VTODO' : 'VEVENT';
        const components = calendar.components.filter(component => component.name !== 'VTIMEZONE');
        if (!components.length || components.some(component => component.name !== wanted)) {
            throw new DavError(403, `This collection holds ${wanted} components only`, el(NS.c, 'supported-calendar-component'));
        }
        const uids = new Set(components.map(component => propertyText(component, 'UID')));
        if (uids.size !== 1 || uids.has(undefined)) {
            throw invalidObject('All components of a resource carry the same UID');
        }
        const uid = [...uids][0] as string;
        this.checkUid(collection, uid, existing);
        this.checkManaged(components);
        try {
            if (wanted === 'VTODO') {
                if (components.length !== 1) {
                    throw invalidObject('A task resource holds one VTODO');
                }
                return this.store(collection, TASK_KEYS, taskFields(components[0]), existing);
            }
            const masters = components.filter(component => !findProperties(component, 'RECURRENCE-ID').length);
            if (masters.length !== 1) {
                throw invalidObject('An event resource holds one VEVENT without RECURRENCE-ID');
            }
            const fields = eventFields(masters[0], this.user);
            const overrides = components
                .filter(component => component !== masters[0])
                .map(component => ({
                    at: (readTime(findProperties(component, 'RECURRENCE-ID')[0]) as { instant: number }).instant,
                    fields: eventFields(component, this.user)
                }));
            if (overrides.length && !fields.recurrence) {
                throw invalidObject('Overrides need a recurring event');
            }
            if (fields.recurrence) {
                // the store keeps a changed instance out of its series (what the Google view does)
                const exdates = new Set(fields.recurrence.filter((line: string) => line.startsWith('EXDATE:')));
                for (const override of overrides) {
                    exdates.add(`EXDATE:${utcStamp(override.at)}`);
                }
                fields.recurrence = [fields.recurrence[0], ...exdates];
            }
            const master = this.store(collection, EVENT_KEYS, fields, existing);
            const keep = new Set<string>();
            for (const override of overrides) {
                const id = `${master.id}_${utcStamp(override.at)}`;
                keep.add(id);
                const data = { ...override.fields, seriesId: master.id, originalStart: new Date(override.at).toISOString() };
                const current = this.pim.state.items[id];
                if (current) {
                    this.store(collection, [...EVENT_KEYS, 'seriesId', 'originalStart'], data, current);
                } else {
                    this.pim.createItem(collection.id, data, id);
                }
            }
            for (const exception of this.exceptions(master)) {
                if (!keep.has(exception.id)) {
                    this.pim.deleteItem(exception.id);
                }
            }
            return master;
        } catch (err) {
            if (err instanceof ICalError) {
                throw invalidObject(err.message);
            }
            throw err;
        }
    }

    /** Creates an item, or replaces every field a resource sets (a field the new text does not have is removed) */
    store(collection: PimCollection, keys: string[], data: Record<string, any>, existing: PimItem | null): PimItem {
        if (!existing) {
            return this.pim.createItem(collection.id, data);
        }
        const change: Record<string, any> = Object.fromEntries(keys.map(key => [key, undefined]));
        return this.pim.updateItem(existing.id, { ...change, ...data, dav: undefined });
    }

    // -- scheduling (RFC 6638, src/dav/schedule.ts)

    viewOf: ViewOf = (user, fn) => this.server.withStore(this.server.getStore(user), () => fn(new DavView(this.server, user)));

    findByUid(uid: string): PimItem | undefined {
        for (const collection of this.pim.collections('calendar')) {
            const found = this.objects(collection).find(item => this.uidOf(item) === uid);
            if (found) {
                return found;
            }
        }
        return undefined;
    }

    writeCopy(calendar: Component, existing: PimItem | undefined): void {
        const collection = existing ? this.pim.collection(existing.collection) : this.pim.primary('calendar');
        const text = serialize(componentLines(calendar));
        const written = this.writeCalendarObject(collection, parseComponent(text), existing || null);
        written.data.dav = { text, signature: this.signature(written) };
    }

    deliver(text: string): void {
        const inbox = this.inbox();
        inbox[`${crypto.randomBytes(12).toString('hex')}.ics`] = { text, at: new Date().toISOString() };
        // newest first: what the limits keep
        const names = Object.keys(inbox).sort((a, b) => (inbox[a].at < inbox[b].at ? 1 : -1));
        let size = 0;
        names.forEach((name, i) => {
            size += Buffer.byteLength(inbox[name].text);
            if (i >= INBOX_LIMIT || (i > 0 && size > INBOX_SIZE_LIMIT)) {
                delete inbox[name];
            }
        });
    }

    /** The busy times of the account's calendars in a window, the free and cancelled events left out */
    busyTimes(from: number, to: number): BusyPeriod[] {
        const busy: BusyPeriod[] = [];
        for (const collection of this.pim.collections('calendar')) {
            for (const item of this.pim.items(collection.id)) {
                if (item.data.cancelled || item.data.showAs === 'free') {
                    continue;
                }
                const start = Date.parse(item.data.start);
                const end = Date.parse(item.data.end);
                let spans: { start: number; end: number }[] = [{ start, end }];
                if (item.data.recurrence && !item.data.seriesId) {
                    try {
                        spans = expand(parseSeries(item.data.recurrence), start, end, from, to, OCCURRENCE_LIMIT, seriesZone(item));
                    } catch {
                        spans = [{ start, end }];
                    }
                }
                for (const span of spans) {
                    if (span.start < to && span.end > from) {
                        busy.push({ start: Math.max(span.start, from), end: Math.min(span.end, to), tentative: item.data.showAs === 'tentative' });
                    }
                }
            }
        }
        return busy.sort((a, b) => a.start - b.start);
    }

    /** POST of a VFREEBUSY request to the scheduling outbox: the busy times of every attendee that is a user here */
    freeBusy(body: Buffer): Answer {
        const invalid = (message: string) => new DavError(400, message, el(NS.c, 'valid-calendar-data'));
        let request: Component;
        try {
            request = parseComponent(body.toString('utf-8'));
        } catch (err) {
            throw invalid((err as Error).message);
        }
        const query = request.components.find(component => component.name === 'VFREEBUSY');
        if (request.name !== 'VCALENDAR' || (propertyText(request, 'METHOD') || '').toUpperCase() !== 'REQUEST' || !query) {
            throw invalid('The outbox takes a VFREEBUSY with METHOD:REQUEST');
        }
        const organizer = findProperties(query, 'ORGANIZER')[0];
        if (!organizer || addressOf(organizer.value) !== this.user.toLowerCase()) {
            throw new DavError(403, 'The ORGANIZER of a request is the account itself', el(NS.c, 'organizer-allowed'));
        }
        const window = freeBusyWindow(query);
        if (!window || window.to <= window.from || window.to - window.from > MAX_FREEBUSY_WINDOW || !inRange(window.from) || !inRange(window.to)) {
            throw invalid('A request names a window of at most 62 days between 1900 and 2200');
        }
        const attendees = findProperties(query, 'ATTENDEE');
        if (!attendees.length || attendees.length > 100) {
            throw invalid('A request names 1 to 100 attendees');
        }
        // an address asked for twice is looked up once
        const answered = new Map<string, BusyPeriod[]>();
        const responses = attendees.map(attendee => {
            const owner = localUser(this.server, attendee.value);
            const head = `<c:response><c:recipient><d:href>${escapeXml(attendee.value)}</d:href></c:recipient>`;
            if (!owner) {
                return `${head}<c:request-status>3.7;Invalid calendar user</c:request-status></c:response>`;
            }
            const busy = answered.get(owner) ?? this.viewOf(owner, view => (view as DavView).busyTimes(window.from, window.to));
            answered.set(owner, busy);
            const reply = freeBusyReply(query, addressOf(attendee.value), organizer, window.from, window.to, busy);
            return `${head}<c:request-status>2.0;Success</c:request-status><c:calendar-data>${escapeXml(reply)}</c:calendar-data></c:response>`;
        });
        return { status: 200, body: `${XML_DECL}<c:schedule-response ${NS_ATTRS}>${responses.join('')}</c:schedule-response>` };
    }

    // -- managed attachments (RFC 8607)

    /** The managed ids a resource refers to (its series' exceptions included) */
    managedIds(item: PimItem): string[] {
        const all = [item, ...(item.kind === 'event' ? this.exceptions(item) : [])];
        return all.flatMap(entry => (Array.isArray(entry.data.attachments) ? entry.data.attachments.map((file: { id: string }) => file.id) : []));
    }

    /** Refuses an ATTACH with a MANAGED-ID that does not name a file this server keeps under that URL */
    checkManaged(components: Component[]): void {
        for (const file of components.flatMap(managedAttachments)) {
            const target = parseAttachmentUrl(file.url);
            let known = false;
            if (target && target.id === file.id) {
                try {
                    known = !!attachmentState(this.server, target.user)[target.id];
                } catch {
                    known = false;
                }
            }
            if (!known) {
                throw new DavError(403, 'An ATTACH names a managed attachment this server does not keep', el(NS.c, 'valid-managed-id'));
            }
        }
    }

    /** Drops the files of this user that no resource of its store refers to any more */
    releaseAttachments(ids: string[]): void {
        const files = this.dav.attachments;
        if (!files || !ids.length) {
            return;
        }
        const used = new Set(
            Object.values(this.pim.state.items).flatMap(item =>
                Array.isArray(item.data.attachments) ? item.data.attachments.map((file: { id: string }) => file.id) : []
            )
        );
        for (const id of ids) {
            if (!used.has(id)) {
                delete files[id];
            }
        }
    }

    /** POST ?action=attachment-add, attachment-update or attachment-remove on an event or task resource */
    post(
        resource: Resource,
        params: URLSearchParams,
        body: Buffer,
        headers: { ifMatch?: string | undefined; contentType?: string | undefined; disposition?: string | undefined }
    ): Answer {
        if (resource.type !== 'object' || resource.item.kind === 'contact') {
            throw new DavError(405, 'Attachments are POSTed to an event or a task', '', { Allow: ALLOW });
        }
        const item = resource.item;
        const action = params.get('action');
        if (params.has('rid')) {
            throw new DavError(403, 'Attachments are added to every instance of a series; rid is not supported', el(NS.c, 'valid-rid-parameter'));
        }
        checkIfMatch(headers.ifMatch, this.etag(item));
        const calendar = parseComponent(this.text(item));
        const targets = calendar.components.filter(component => component.name === 'VEVENT' || component.name === 'VTODO');
        const files = (this.dav.attachments ??= {});
        const managedId = params.get('managed-id') || '';
        const referenced = () => {
            if (!targets.some(component => managedAttachments(component).some(file => file.id === managedId))) {
                throw new DavError(403, 'The resource has no attachment with this managed-id', el(NS.c, 'valid-managed-id-parameter'));
            }
        };
        const keep = (content: Buffer): Record<string, any> => {
            if (content.length > MAX_ATTACHMENT_SIZE) {
                throw new DavError(413, `An attachment is at most ${MAX_ATTACHMENT_SIZE} bytes`, el(NS.c, 'max-attachment-size'));
            }
            const previous = Object.hasOwn(files, managedId) ? files[managedId] : undefined;
            const replaced = previous?.size ?? 0;
            if (storedSize(files) - replaced + content.length > MAX_ATTACHMENT_STORAGE) {
                throw new DavError(507, 'The attachments of this account take up all the space they may');
            }
            return {
                // an update without a name keeps the one the file has
                filename: headers.disposition || !previous ? readFilename(headers.disposition) : previous.filename,
                contentType: readContentType(headers.contentType),
                size: content.length,
                content: content.toString('base64'),
                created: new Date().toISOString()
            };
        };
        let id = managedId;
        let status = 204;
        switch (action) {
            case 'attachment-add': {
                if (targets.some(component => managedAttachments(component).length >= MAX_ATTACHMENTS_PER_RESOURCE)) {
                    throw new DavError(403, `A resource has at most ${MAX_ATTACHMENTS_PER_RESOURCE} attachments`, el(NS.c, 'max-attachments-per-resource'));
                }
                id = newManagedId();
                const file = keep(body);
                files[id] = file as (typeof files)[string];
                const line = { name: 'ATTACH', value: this.server.davUrl + attachmentPath(this.user, id), params: {} };
                for (const component of targets) {
                    component.props.push({
                        ...line,
                        params: { 'MANAGED-ID': id, FMTTYPE: file.contentType, SIZE: String(file.size), FILENAME: file.filename }
                    });
                }
                status = 201;
                break;
            }
            case 'attachment-update': {
                referenced();
                const file = keep(body);
                files[id] = file as (typeof files)[string];
                for (const entry of targets.flatMap(component => component.props)) {
                    if (entry.name === 'ATTACH' && entry.params['MANAGED-ID'] === id) {
                        Object.assign(entry.params, { FMTTYPE: file.contentType, SIZE: String(file.size), FILENAME: file.filename });
                    }
                }
                break;
            }
            case 'attachment-remove':
                referenced();
                for (const component of targets) {
                    component.props = component.props.filter(entry => !(entry.name === 'ATTACH' && entry.params['MANAGED-ID'] === id));
                }
                break;
            default:
                throw new DavError(400, 'POST needs action=attachment-add, attachment-update or attachment-remove');
        }
        const text = serialize(componentLines(calendar));
        const before = this.managedIds(item);
        const written = this.writeCalendarObject(resource.collection, parseComponent(text), item);
        written.data.dav = { text, signature: this.signature(written) };
        this.releaseAttachments(before);
        return { status, headers: { 'Cal-Managed-ID': id, ETag: this.etag(written) } };
    }

    // -- reports

    report(resource: Resource, body: XmlElement | null): Answer {
        if (!body) {
            throw new DavError(400, 'A REPORT needs a body');
        }
        if (resource.type !== 'collection') {
            throw new DavError(403, 'Reports run on a calendar, task list or address book', el(NS.d, 'supported-report'));
        }
        const collection = resource.collection;
        const calendar = collection.kind !== 'addressbook';
        const wanted = child(body, NS.d, 'prop')?.children || [{ ns: NS.d, name: 'getetag', attrs: {}, children: [], text: '' }];
        const respond = (items: PimItem[]) =>
            multistatus(
                items.map(item => this.propsOf({ type: 'object', href: this.objectHref(item, collection), family: resource.family, collection, item }, wanted))
            );
        const kind = prefixed(body.ns, body.name);
        switch (kind) {
            case 'd:sync-collection':
                return this.syncCollection(resource, body, wanted);
            case 'c:calendar-query':
                if (!calendar) {
                    break;
                }
                return { status: 207, body: respond(this.calendarQuery(collection, child(body, NS.c, 'filter'))) };
            case 'card:addressbook-query':
                if (calendar) {
                    break;
                }
                return { status: 207, body: respond(this.addressbookQuery(collection, body)) };
            case 'c:calendar-multiget':
            case 'card:addressbook-multiget': {
                if (calendar !== (kind === 'c:calendar-multiget')) {
                    break;
                }
                const named = childrenOf(body, NS.d, 'href');
                // an href named twice is answered once
                const hrefs = [...new Set(named.map(entry => entry.text.trim()))];
                if (named.length > MULTIGET_LIMIT) {
                    throw new DavError(403, `A multiget names at most ${MULTIGET_LIMIT} resources`, el(NS.d, 'number-of-matches-within-limits'));
                }
                const responses = hrefs.map(href => {
                    const item = this.objectAt(collection, href);
                    return item
                        ? this.propsOf({ type: 'object', href: this.objectHref(item, collection), family: resource.family, collection, item }, wanted)
                        : `<d:response><d:href>${escapeXml(href)}</d:href><d:status>${statusLine(404)}</d:status></d:response>`;
                });
                return { status: 207, body: multistatus(responses) };
            }
        }
        throw new DavError(403, 'This report is not supported on this collection', el(NS.d, 'supported-report'));
    }

    /** The resource an href names, only inside `collection` */
    objectAt(collection: PimCollection, href: string): PimItem | undefined {
        let path: string;
        try {
            path = new URL(href, 'http://localhost').pathname;
        } catch {
            return undefined;
        }
        const prefix = this.collectionHref(collection);
        const name = decodeSegments(path.startsWith(prefix) ? path.slice(prefix.length) : '');
        if (!name || name.length !== 1) {
            return undefined;
        }
        return this.objects(collection).find(item => this.objectName(item, collection) === name[0]);
    }

    calendarQuery(collection: PimCollection, filter: XmlElement | undefined): PimItem[] {
        const top = child(filter, NS.c, 'comp-filter');
        if (!top || (top.attrs.name || '').toUpperCase() !== 'VCALENDAR') {
            throw new DavError(400, 'The filter starts with comp-filter VCALENDAR', el(NS.c, 'valid-filter'));
        }
        const inner = child(top, NS.c, 'comp-filter');
        if (!inner) {
            return this.objects(collection);
        }
        const name = (inner.attrs.name || '').toUpperCase();
        if (name !== (collection.kind === 'tasklist' ? 'VTODO' : 'VEVENT')) {
            return [];
        }
        const range = child(inner, NS.c, 'time-range');
        const from = rangeInstant(range?.attrs.start, 'start');
        const to = rangeInstant(range?.attrs.end, 'end');
        if (from !== undefined && to !== undefined && to <= from) {
            throw new DavError(400, 'The time-range ends before it starts', el(NS.c, 'valid-filter'));
        }
        const filters = childrenOf(inner, NS.c, 'prop-filter');
        return this.objects(collection).filter(item => {
            if (range && !this.inTimeRange(item, from ?? -Infinity, to ?? Infinity)) {
                return false;
            }
            if (!filters.length) {
                return true;
            }
            const components = parseComponent(this.text(item)).components.filter(component => component.name === name);
            return components.some(component =>
                filters.every(propFilter =>
                    propFilterMatches(
                        propFilter,
                        NS.c,
                        findProperties(component, (propFilter.attrs.name || '').toUpperCase()).map(entry => entry.value)
                    )
                )
            );
        });
    }

    /** Whether an event (a series: any instance or exception) or a task (its due time) falls in a time range */
    inTimeRange(item: PimItem, from: number, to: number): boolean {
        if (item.kind === 'task') {
            const due = item.data.due ? Date.parse(item.data.due) : null;
            return due === null || (due >= from && due < to);
        }
        const start = Date.parse(item.data.start);
        // an event without a duration still takes up its instant
        const end = Math.max(Date.parse(item.data.end), start + 1);
        const overlaps = (a: number, b: number) => a < to && b > from;
        if (this.exceptions(item).some(exception => overlaps(Date.parse(exception.data.start), Date.parse(exception.data.end)))) {
            return true;
        }
        if (!item.data.recurrence) {
            return overlaps(start, end);
        }
        try {
            const window = [Number.isFinite(from) ? from : start, Number.isFinite(to) ? to : Date.UTC(2200, 0, 1)];
            return expand(parseSeries(item.data.recurrence), start, end, window[0], window[1], 1, seriesZone(item)).length > 0;
        } catch {
            return overlaps(start, Infinity);
        }
    }

    addressbookQuery(collection: PimCollection, body: XmlElement): PimItem[] {
        const filter = child(body, NS.card, 'filter');
        const filters = childrenOf(filter, NS.card, 'prop-filter');
        const limit = Number(child(child(body, NS.card, 'limit'), NS.card, 'nresults')?.text || 0);
        const all = filter?.attrs.test === 'allof';
        const out = this.objects(collection).filter(item => {
            if (!filters.length) {
                return true;
            }
            const vcard = parseComponent(this.text(item));
            const test = (propFilter: XmlElement) => propFilterMatches(propFilter, NS.card, cardValues(vcard, propFilter.attrs.name || ''));
            return all ? filters.every(test) : filters.some(test);
        });
        return limit > 0 ? out.slice(0, limit) : out;
    }

    syncCollection(resource: Resource & { type: 'collection' }, body: XmlElement, wanted: XmlElement[]): Answer {
        const collection = resource.collection;
        const level = child(body, NS.d, 'sync-level')?.text.trim();
        if (level && level !== '1') {
            throw new DavError(403, 'Only sync-level 1 is supported', el(NS.d, 'sync-traversal-supported'));
        }
        const token = child(body, NS.d, 'sync-token')?.text.trim() || '';
        const href = (item: PimItem) => this.objectHref(item, collection);
        const asObject = (item: PimItem) => ({ type: 'object' as const, href: href(item), family: resource.family, collection, item });
        if (!token) {
            const responses = this.objects(collection).map(item => this.propsOf(asObject(item), wanted));
            return { status: 207, body: multistatus(responses, `<d:sync-token>${escapeXml(this.syncToken(collection))}</d:sync-token>`) };
        }
        const match = new RegExp(`^${SYNC_PREFIX.replace(/[.]/g, '\\.')}([^/]+)/(\\d+)$`).exec(token);
        const changes = match && match[1] === collection.id ? this.pim.changesSince(collection.id, Number(match[2])) : null;
        if (!changes) {
            throw new DavError(403, 'The sync token is not valid for this collection', el(NS.d, 'valid-sync-token'));
        }
        // a changed or deleted exception is a change of its series' resource
        const changed = new Map<string, PimItem>();
        const removed: string[] = [];
        const seriesOf = (id: string) => {
            const at = id.lastIndexOf('_');
            const master = at > 0 ? this.pim.state.items[id.slice(0, at)] : undefined;
            return master && master.collection === collection.id && !master.data.seriesId ? master : undefined;
        };
        for (const item of changes.changed) {
            const target = item.data.seriesId ? this.pim.state.items[item.data.seriesId] : item;
            if (target && target.collection === collection.id) {
                changed.set(target.id, target);
            }
        }
        for (const id of changes.deleted) {
            const master = seriesOf(id);
            if (master) {
                changed.set(master.id, master);
            } else if (!/_\d{8}T\d{6}Z$/.test(id)) {
                removed.push(this.collectionHref(collection) + encodeSegment(this.dav.names[id] || id + this.extension(collection)));
            }
        }
        const responses = [...changed.values()].map(item => this.propsOf(asObject(item), wanted));
        for (const gone of removed) {
            responses.push(`<d:response><d:href>${escapeXml(gone)}</d:href><d:status>${statusLine(404)}</d:status></d:response>`);
        }
        return { status: 207, body: multistatus(responses, `<d:sync-token>${escapeXml(this.syncToken(collection))}</d:sync-token>`) };
    }
}

/** What calendar-data with expand may add up to in one response */
const EXPAND_LIMIT = 16 * 1024 * 1024;

const messageEtag = (message: InboxMessage) => `"${crypto.createHash('sha1').update(message.text).digest('hex').slice(0, 16)}"`;

/** The properties of a component an expanded instance writes anew */
const TIMING = new Set(['DTSTART', 'DTEND', 'DURATION', 'RRULE', 'RDATE', 'EXRULE', 'EXDATE', 'RECURRENCE-ID']);

const ALLPROP: [string, string][] = [
    [NS.d, 'resourcetype'],
    [NS.d, 'displayname'],
    [NS.d, 'getetag'],
    [NS.d, 'getcontenttype'],
    [NS.d, 'getcontentlength'],
    [NS.d, 'getlastmodified'],
    [NS.d, 'sync-token'],
    [NS.d, 'current-user-principal'],
    [NS.cs, 'getctag']
];

/** A path segment a client may name a collection or resource with: one that stays a segment of its own in an href */
const validName = (name: string) =>
    name.length > 0 &&
    name.length <= NAME_LIMIT &&
    name !== '.' &&
    name !== '..' &&
    ![...name].some(char => char === '/' || char === '\\' || char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f);

function checkIfMatch(header: string | undefined, etag: string): void {
    if (header === undefined || header.trim() === '*') {
        return;
    }
    const tags = header.split(',').map(tag => tag.trim().replace(/^W\//, ''));
    if (!tags.includes(etag)) {
        throw new DavError(412, 'The resource changed since its ETag was read');
    }
}

/** Runs a store change, answering its INVALID and ALREADYEXISTS errors the way a DAV server does */
function collectionCall<T>(fn: () => T): T {
    try {
        return fn();
    } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === 'INVALID' || code === 'ALREADYEXISTS') {
            throw new DavError(409, (err as Error).message);
        }
        throw err;
    }
}

/** Keeps the names of deleted resources only as long as the change log can report their deletion */
function trimNames(state: DavState, pim: PimStore): void {
    const ids = Object.keys(state.names);
    if (ids.length <= 20000) {
        return;
    }
    const logged = new Set(pim.state.log.map(entry => entry.id));
    for (const id of ids) {
        if (!pim.state.items[id] && !logged.has(id)) {
            delete state.names[id];
        }
    }
}

function decodeSegments(path: string): string[] | null {
    try {
        return path
            .split('/')
            .filter(Boolean)
            .map(segment => decodeURIComponent(segment));
    } catch {
        return null;
    }
}

/** The user of a Basic login, null when it is missing or wrong */
function basicUser(server: IMAPServer, header: string | undefined): string | null {
    const match = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header || '');
    if (!match) {
        return null;
    }
    const decoded = Buffer.from(match[1], 'base64').toString('utf-8');
    const colon = decoded.indexOf(':');
    if (colon < 0) {
        return null;
    }
    const name = decoded.slice(0, colon);
    const user = Object.prototype.hasOwnProperty.call(server.users, name) ? server.users[name] : undefined;
    return user && typeof user.password === 'string' && safeEqual(user.password, decoded.slice(colon + 1)) ? name : null;
}

/** GET or HEAD of a managed attachment, `/dav/attachments/<user>/<id>`, for any login of the server */
function attachmentAnswer(server: IMAPServer, segments: string[], method: string): Answer {
    if (method !== 'GET' && method !== 'HEAD') {
        throw new DavError(405, 'Attachments are read with GET', '', { Allow: 'OPTIONS, GET, HEAD' });
    }
    const target = segments.length === 4 ? parseAttachmentUrl(`/dav/attachments/${encodeURIComponent(segments[2])}/${segments[3]}`) : null;
    let file;
    try {
        file = target ? attachmentState(server, target.user)[target.id] : undefined;
    } catch {
        file = undefined;
    }
    if (!file) {
        throw new DavError(404, 'Not found');
    }
    const content = Buffer.from(file.content, 'base64');
    return {
        status: 200,
        body: method === 'HEAD' ? undefined : content,
        contentType: file.contentType,
        headers: {
            'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
            'Content-Security-Policy': 'sandbox',
            ...(method === 'HEAD' ? { 'Content-Length': String(content.length) } : {})
        }
    };
}

const SECURITY_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' };

function send(res: http.ServerResponse, answer: Answer): void {
    const headers: Record<string, string | number> = { ...SECURITY_HEADERS, DAV: DAV_HEADER, ...(answer.headers || {}) };
    if (answer.body !== undefined) {
        const body = typeof answer.body === 'string' ? Buffer.from(answer.body) : answer.body;
        headers['Content-Type'] = answer.contentType || 'application/xml; charset=utf-8';
        headers['Content-Length'] = body.length;
        res.writeHead(answer.status, headers);
        res.end(body);
        return;
    }
    res.writeHead(answer.status, headers);
    res.end();
}

function errorAnswer(err: DavError): Answer {
    const body = err.condition
        ? `${XML_DECL}<d:error ${NS_ATTRS}>${err.condition}<d:responsedescription>${escapeXml(err.message)}</d:responsedescription></d:error>`
        : undefined;
    return { status: err.status, body: body ?? err.message + '\n', contentType: body ? undefined : 'text/plain; charset=utf-8', headers: err.headers };
}

/**
 * Creates the HTTP server of the `dav` option, it does not listen yet. Bound to a loopback address (the default), it
 * answers only requests for a loopback host name, so a web page can not rebind its DNS name to it
 */
export function createDavServer(
    server: IMAPServer,
    options: { secure?: boolean | undefined; host: string; credentials: { key: string | Buffer; cert: string | Buffer } }
): http.Server {
    const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<Answer> => {
        if (isLoopback(options.host) && !isLoopback((req.headers.host || '').replace(/:\d+$/, ''))) {
            throw new DavError(421, 'Requests must use a loopback host name');
        }
        const url = new URL(req.url || '/', 'http://localhost');
        const method = (req.method || 'GET').toUpperCase();
        if (/^\/\.well-known\/(caldav|carddav)\/?$/.test(url.pathname)) {
            return { status: 301, headers: { Location: '/dav/' } };
        }
        if (method === 'OPTIONS') {
            return { status: 200, headers: { Allow: ALLOW } };
        }
        const user = basicUser(server, req.headers.authorization);
        if (!user) {
            throw new DavError(401, 'Authentication required', '', { 'WWW-Authenticate': `Basic realm="${REALM}", charset="UTF-8"` });
        }
        const segments = decodeSegments(url.pathname);
        if (!segments) {
            throw new DavError(400, 'Invalid escape in the path');
        }
        if (segments[0] === 'dav' && segments[1] === 'attachments') {
            return attachmentAnswer(server, segments, method);
        }
        const limit = method === 'PUT' || method === 'POST' ? PUT_LIMIT : XML_LIMIT;
        const raw = await readRaw(req, limit, () => new DavError(413, 'The request body is too large'));
        let xml: XmlElement | null = null;
        if (['PROPFIND', 'PROPPATCH', 'MKCALENDAR', 'MKCOL', 'REPORT'].includes(method) && raw.length) {
            try {
                xml = parseXml(raw.toString('utf-8'));
            } catch (err) {
                throw new DavError(400, err instanceof XmlError ? err.message : 'Invalid XML');
            }
        }
        return server.withStore(server.getStore(user), () => {
            const view = new DavView(server, user);
            const target = view.resolve(segments);
            const resource = target.resource;
            const header = (name: string) => (typeof req.headers[name] === 'string' ? (req.headers[name] as string) : undefined);
            switch (method) {
                case 'PUT':
                    return view.put(target, raw, {
                        ifMatch: header('if-match'),
                        ifNoneMatch: header('if-none-match'),
                        scheduleReply: (header('schedule-reply') || '').trim().toUpperCase() !== 'F'
                    });
                case 'MKCALENDAR':
                case 'MKCOL':
                    return view.mkcollection(method, target, xml);
            }
            if (!resource) {
                throw new DavError(404, 'Not found');
            }
            switch (method) {
                case 'PROPFIND':
                    return view.propfind(resource, String(req.headers.depth ?? '1').toLowerCase(), xml);
                case 'PROPPATCH':
                    return view.proppatch(resource, xml);
                case 'REPORT':
                    return view.report(resource, xml);
                case 'GET':
                case 'HEAD':
                    return view.get(resource, method === 'HEAD');
                case 'DELETE':
                    return view.remove(resource, header('if-match'), (header('schedule-reply') || '').trim().toUpperCase() !== 'F');
                case 'POST':
                    if (resource.type === 'outbox') {
                        return view.freeBusy(raw);
                    }
                    return view.post(resource, url.searchParams, raw, {
                        ifMatch: header('if-match'),
                        contentType: header('content-type'),
                        disposition: header('content-disposition')
                    });
            }
            throw new DavError(405, 'Method not allowed', '', { Allow: ALLOW });
        });
    };

    const listener = (req: http.IncomingMessage, res: http.ServerResponse) => {
        handle(req, res)
            .then(answer => send(res, answer))
            .catch(err => {
                req.resume();
                if (err instanceof DavError) {
                    return send(res, errorAnswer(err));
                }
                if (err instanceof ICalError) {
                    return send(res, errorAnswer(new DavError(400, err.message)));
                }
                send(res, { status: 500, body: 'Internal error\n', contentType: 'text/plain; charset=utf-8' });
            });
    };
    return options.secure ? https.createServer(options.credentials, listener) : http.createServer(listener);
}
