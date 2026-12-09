/**
 * Scheduling on the server (RFC 6638, `calendar-auto-schedule`) for the CalDAV view (src/dav/routes.ts). When the
 * organizer of an event writes or deletes it, every attendee that is a user of this server gets the invitation, the
 * update or the cancellation in its default calendar (or wherever its copy is) and an iTIP message in its scheduling
 * inbox. When an attendee changes its participation status (or deletes its copy, which declines it), the organizer's
 * copy is updated and gets a REPLY. Attendees with SCHEDULE-AGENT=CLIENT or NONE are left to the client, and
 * addresses that are not users of this server are not notified at all: no iMIP email is sent.
 *
 * The scheduling outbox answers free-busy requests (a VFREEBUSY POST) with the busy times of the server's users.
 */

import type { IMAPServer } from '../server.js';
import type { PimItem } from '../pim/store.js';
import { componentLines, findProperties, parseComponent, readTime, serialize, utcStamp, type Component, type Property } from './ical.js';

/** iTIP messages a scheduling inbox keeps at most, and their size, the oldest dropped first */
export const INBOX_LIMIT = 500;
export const INBOX_SIZE_LIMIT = 16 * 1024 * 1024;

export interface InboxMessage {
    text: string;
    at: string;
}

/** The part of the DAV view scheduling works with, for the acting user and for every user it delivers to */
export interface SchedulingView {
    user: string;
    text(item: PimItem): string;
    findByUid(uid: string): PimItem | undefined;
    /** writes a calendar object (as a PUT would, without scheduling again) into the user's copy or default calendar */
    writeCopy(calendar: Component, existing: PimItem | undefined): void;
    deliver(message: string): void;
}

export type ViewOf = <T>(user: string, fn: (view: SchedulingView) => T) => T;

export const addressOf = (value: string) =>
    value
        .replace(/^mailto:/i, '')
        .trim()
        .toLowerCase();

/** The user of this server an address names, null when there is none */
export function localUser(server: IMAPServer, address: string): string | null {
    const wanted = addressOf(address);
    return Object.keys(server.users || {}).find(name => name.toLowerCase() === wanted) || null;
}

const events = (calendar: Component) => calendar.components.filter(component => component.name === 'VEVENT');

/** The organizer of a resource and the attendees the server schedules for */
export function participants(calendar: Component): { organizer: string | null; attendees: Set<string> } {
    let organizer: string | null = null;
    const attendees = new Set<string>();
    for (const component of events(calendar)) {
        const found = findProperties(component, 'ORGANIZER')[0];
        if (found && !organizer) {
            organizer = addressOf(found.value);
        }
        for (const entry of findProperties(component, 'ATTENDEE')) {
            const agent = (entry.params['SCHEDULE-AGENT'] || 'SERVER').toUpperCase();
            if (agent === 'SERVER') {
                attendees.add(addressOf(entry.value));
            }
        }
    }
    return { organizer, attendees };
}

/** The participation status of an attendee in the master component (or the first that lists it) */
export function partstatOf(calendar: Component, address: string): string | null {
    const sorted = [...events(calendar)].sort((a, b) => findProperties(a, 'RECURRENCE-ID').length - findProperties(b, 'RECURRENCE-ID').length);
    for (const component of sorted) {
        const entry = findProperties(component, 'ATTENDEE').find(attendee => addressOf(attendee.value) === address);
        if (entry) {
            return (entry.params.PARTSTAT || 'NEEDS-ACTION').toUpperCase();
        }
    }
    return null;
}

const uidOf = (calendar: Component) => findProperties(events(calendar)[0] || { name: '', props: [], components: [] }, 'UID')[0]?.value;

/** An iTIP message (RFC 5546) of a resource: REQUEST and CANCEL carry it whole, a REPLY only the replying attendee */
export function itipMessage(calendar: Component, method: 'REQUEST' | 'REPLY' | 'CANCEL', attendee?: string): string {
    const copy: Component = {
        ...calendar,
        props: [...calendar.props.filter(entry => entry.name !== 'METHOD'), { name: 'METHOD', params: {}, value: method }],
        components: calendar.components.map(component => {
            if (component.name !== 'VEVENT') {
                return component;
            }
            let props: Property[] = component.props;
            if (method === 'REPLY' && attendee) {
                props = props.filter(entry => entry.name !== 'ATTENDEE' || addressOf(entry.value) === attendee);
            }
            if (method === 'CANCEL') {
                props = [...props.filter(entry => entry.name !== 'STATUS'), { name: 'STATUS', params: {}, value: 'CANCELLED' }];
            }
            return { ...component, props };
        })
    };
    return serialize(componentLines(copy));
}

/** Sets the participation status of an attendee in every component that lists it */
function setPartstat(calendar: Component, address: string, partstat: string): void {
    for (const component of events(calendar)) {
        for (const entry of findProperties(component, 'ATTENDEE')) {
            if (addressOf(entry.value) === address) {
                entry.params.PARTSTAT = partstat;
                delete entry.params.RSVP;
            }
        }
    }
}

/** A deep copy of a component, so a change for one recipient does not reach another */
const clone = (component: Component): Component => ({
    name: component.name,
    props: component.props.map(entry => ({ name: entry.name, value: entry.value, params: { ...entry.params } })),
    components: component.components.map(clone)
});

/**
 * Scheduling after the acting user wrote (`after`) or deleted (`after` null) a calendar object that was `before`
 * (null for a new one). `reply` false is the Schedule-Reply: F header, which keeps an attendee's change quiet
 */
export function schedule(server: IMAPServer, viewOf: ViewOf, user: string, before: Component | null, after: Component | null, reply = true): void {
    const self = user.toLowerCase();
    const current = after || before;
    if (!current || !events(current).length) {
        return;
    }
    const { organizer } = participants(current);
    if (!organizer) {
        return;
    }
    if (organizer === self) {
        asOrganizer(server, viewOf, self, before, after);
    } else if (reply) {
        asAttendee(server, viewOf, self, organizer, before, after);
    }
}

function asOrganizer(server: IMAPServer, viewOf: ViewOf, self: string, before: Component | null, after: Component | null): void {
    const invited = after ? participants(after).attendees : new Set<string>();
    const earlier = before ? participants(before).attendees : new Set<string>();
    for (const address of invited) {
        const recipient = address === self ? null : localUser(server, address);
        if (recipient) {
            viewOf(recipient, view => {
                const copy = clone(after!);
                const existing = view.findByUid(uidOf(copy) || '');
                // an event of the recipient with this UID that someone else organizes is not this organizer's to change
                if (existing && participants(parseOwn(view, existing)).organizer !== self) {
                    return;
                }
                view.writeCopy(copy, existing);
                view.deliver(itipMessage(copy, 'REQUEST'));
            });
        }
    }
    for (const address of earlier) {
        const recipient = invited.has(address) || address === self ? null : localUser(server, address);
        if (recipient) {
            viewOf(recipient, view => {
                const existing = view.findByUid(uidOf(before!) || '');
                const cancelled = clone(before!);
                if (existing && participants(parseOwn(view, existing)).organizer !== self) {
                    return;
                }
                if (existing) {
                    // the attendee's copy stays, cancelled, as a client shows a meeting it was taken out of
                    const copy = clone(parseOwn(view, existing));
                    for (const component of events(copy)) {
                        component.props = [...component.props.filter(entry => entry.name !== 'STATUS'), { name: 'STATUS', params: {}, value: 'CANCELLED' }];
                    }
                    view.writeCopy(copy, existing);
                }
                view.deliver(itipMessage(cancelled, 'CANCEL'));
            });
        }
    }
}

function asAttendee(server: IMAPServer, viewOf: ViewOf, self: string, organizer: string, before: Component | null, after: Component | null): void {
    const recipient = localUser(server, organizer);
    if (!recipient) {
        return;
    }
    const was = before ? partstatOf(before, self) : null;
    // deleting its copy declines the meeting
    const now = after ? partstatOf(after, self) : was ? 'DECLINED' : null;
    if (!now || now === was || (now === 'NEEDS-ACTION' && !was)) {
        return;
    }
    viewOf(recipient, view => {
        const existing = view.findByUid(uidOf((after || before)!) || '');
        if (!existing) {
            return;
        }
        const copy = clone(parseOwn(view, existing));
        // only an attendee of the organizer's own copy can answer it
        if (participants(copy).organizer !== organizer || partstatOf(copy, self) === null) {
            return;
        }
        setPartstat(copy, self, now);
        view.writeCopy(copy, existing);
        const message = clone((after || before)!);
        setPartstat(message, self, now);
        view.deliver(itipMessage(message, 'REPLY', self));
    });
}

/** The copy of an item in a view, as a parsed VCALENDAR */
const parseOwn = (view: SchedulingView, item: PimItem) => parseComponent(view.text(item));

// -- free-busy (the outbox)

export interface BusyPeriod {
    start: number;
    end: number;
    tentative: boolean;
}

/** A VFREEBUSY reply for one attendee of a request */
export function freeBusyReply(query: Component, attendee: string, organizer: Property, from: number, to: number, busy: BusyPeriod[]): string {
    const uid = findProperties(query, 'UID')[0]?.value;
    const lines = [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//ImapKit//CalDAV//EN',
        'METHOD:REPLY',
        'BEGIN:VFREEBUSY',
        ...(uid ? [`UID:${uid}`] : []),
        `DTSTAMP:${utcStamp(Date.now())}`,
        `DTSTART:${utcStamp(from)}`,
        `DTEND:${utcStamp(to)}`,
        `ORGANIZER:${organizer.value}`,
        `ATTENDEE:mailto:${attendee}`
    ];
    for (const period of busy) {
        lines.push(`FREEBUSY;FBTYPE=${period.tentative ? 'BUSY-TENTATIVE' : 'BUSY'}:${utcStamp(period.start)}/${utcStamp(period.end)}`);
    }
    lines.push('END:VFREEBUSY', 'END:VCALENDAR');
    return serialize(lines);
}

/** The window of a VFREEBUSY request, null when it has none */
export function freeBusyWindow(query: Component): { from: number; to: number } | null {
    const from = readTime(findProperties(query, 'DTSTART')[0]);
    const to = readTime(findProperties(query, 'DTEND')[0]);
    return from && to ? { from: from.instant, to: to.instant } : null;
}
