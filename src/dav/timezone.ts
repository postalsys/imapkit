/**
 * VTIMEZONE components (RFC 5545 section 3.6.5) for the IANA zones of events the CalDAV view writes from the store's
 * fields (src/dav/ical.ts). Intl knows the offsets but not the rules, so the rules are read back from the offsets: the
 * transitions of four years around the event, as yearly RRULEs when they fall on the same weekday of the same month
 * every year (what every zone with daylight saving does today), else as the transitions themselves.
 */

import { zoneOffset } from '../pim/time.js';

const DAY = 86400000;
const DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

interface Transition {
    /** the instant of the change */
    at: number;
    before: number;
    after: number;
}

/** The offset changes of a zone in [from, to), found day by day and then to the second */
function transitions(zone: string, from: number, to: number): Transition[] {
    const out: Transition[] = [];
    let previous = zoneOffset(from, zone);
    for (let day = from + DAY; day <= to; day += DAY) {
        const offset = zoneOffset(day, zone);
        if (offset === previous) {
            continue;
        }
        let low = day - DAY;
        let high = day;
        while (high - low > 1000) {
            const middle = low + Math.floor((high - low) / 2000) * 1000;
            if (zoneOffset(middle, zone) === previous) {
                low = middle;
            } else {
                high = middle;
            }
        }
        out.push({ at: high, before: previous, after: offset });
        previous = offset;
    }
    return out;
}

const pad = (value: number, size = 2) => String(Math.abs(value)).padStart(size, '0');

/** A UTC offset as RFC 5545 writes it (+0200, -0330, +055321) */
function formatOffset(offset: number): string {
    const seconds = Math.round(Math.abs(offset) / 1000);
    const text = `${offset < 0 ? '-' : '+'}${pad(Math.floor(seconds / 3600))}${pad(Math.floor(seconds / 60) % 60)}`;
    return seconds % 60 ? text + pad(seconds % 60) : text;
}

/** A wall time (an instant read as if the zone were UTC) as a local DATE-TIME */
const localStamp = (wall: number) =>
    new Date(wall)
        .toISOString()
        .replace(/[-:]/g, '')
        .replace(/\.\d{3}Z$/, '');

/** Where a transition falls on the wall clock before it, as a yearly rule would name it (the month and weekday) */
function placeOf(transition: Transition): { month: number; byDay: string; time: string; wall: number } {
    const wall = transition.at + transition.before;
    const date = new Date(wall);
    const day = date.getUTCDate();
    const length = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
    // the last such weekday when it is one, else its count from the start of the month
    const ordinal = day + 7 > length ? -1 : Math.ceil(day / 7);
    return { month: date.getUTCMonth() + 1, byDay: `${ordinal}${DAYS[date.getUTCDay()]}`, time: localStamp(wall).slice(9), wall };
}

const observance = (transition: Transition, extra: string[]) => {
    const kind = transition.after > transition.before ? 'DAYLIGHT' : 'STANDARD';
    return [
        `BEGIN:${kind}`,
        `DTSTART:${localStamp(transition.at + transition.before)}`,
        `TZOFFSETFROM:${formatOffset(transition.before)}`,
        `TZOFFSETTO:${formatOffset(transition.after)}`,
        ...extra,
        `END:${kind}`
    ];
};

// built VTIMEZONEs by zone and year: building one asks Intl for about 1,700 offsets
const built = new Map<string, string[]>();
const BUILT_LIMIT = 1000;

/** The VTIMEZONE of an IANA zone for events around `year`; throws for a zone Intl does not know */
export function vtimezoneLines(zone: string, year: number): string[] {
    const key = `${zone} ${year}`;
    let lines = built.get(key);
    if (!lines) {
        lines = buildVtimezone(zone, year);
        if (built.size >= BUILT_LIMIT) {
            built.clear();
        }
        built.set(key, lines);
    }
    return lines;
}

function buildVtimezone(zone: string, year: number): string[] {
    // the observances start two years early, so a time early in `year` is after the first of them
    const from = Date.UTC(year - 2, 0, 1);
    const years = [year - 2, year - 1, year, year + 1].map(entry => transitions(zone, Date.UTC(entry, 0, 1), Date.UTC(entry + 1, 0, 1)));
    const lines = ['BEGIN:VTIMEZONE', `TZID:${zone}`];
    const all = years.flat();
    if (!all.length) {
        const offset = zoneOffset(from, zone);
        // a zone without changes is standard time from 1970 (an observance without a change is a STANDARD one)
        return [...lines, ...observance({ at: Date.UTC(1970, 0, 1) - offset, before: offset, after: offset }, []), 'END:VTIMEZONE'];
    }
    const pattern = (list: Transition[]) => list.map(entry => ({ ...placeOf(entry), before: entry.before, after: entry.after }));
    const first = pattern(years[0]);
    const regular =
        first.length > 0 &&
        years.every(list => {
            const places = pattern(list);
            return (
                places.length === first.length &&
                places.every(
                    (place, i) =>
                        place.month === first[i].month &&
                        place.byDay === first[i].byDay &&
                        place.time === first[i].time &&
                        place.before === first[i].before &&
                        place.after === first[i].after
                )
            );
        });
    if (regular) {
        years[0].forEach((transition, i) => {
            lines.push(...observance(transition, [`RRULE:FREQ=YEARLY;BYMONTH=${first[i].month};BYDAY=${first[i].byDay}`]));
        });
    } else {
        // the offset the first year starts with, then every change of the four years as it happened
        const start = zoneOffset(from, zone);
        lines.push(...observance({ at: from - start, before: start, after: start }, []));
        for (const transition of all) {
            lines.push(...observance(transition, []));
        }
    }
    lines.push('END:VTIMEZONE');
    return lines;
}

/** Whether a zone can be named in a TZID parameter as it is and has offsets Intl knows */
export function writableZone(zone: unknown): zone is string {
    if (typeof zone !== 'string' || !/^[A-Za-z][A-Za-z0-9_+\-/]{0,63}$/.test(zone) || /^(UTC|Etc\/UTC|GMT|Z)$/i.test(zone)) {
        return false;
    }
    try {
        zoneOffset(0, zone);
        return true;
    } catch {
        return false;
    }
}

export { localStamp };
