/**
 * Recurring events in the account's calendars (src/pim/store.ts) are kept as iCalendar recurrence lines (RFC 5545
 * section 3.8.5: `RRULE:...` and `EXDATE:...`), the form Google Calendar and CalDAV use as they are and Microsoft Graph
 * converts to and from (src/graph/pim.ts), so a series made through one protocol is the same series through another.
 *
 * The supported subset is what the providers emulated here write: FREQ DAILY, WEEKLY, MONTHLY and YEARLY with INTERVAL,
 * COUNT or UNTIL, BYDAY (with an ordinal for monthly and yearly rules: 1MO, -1FR), BYMONTHDAY and BYMONTH, and EXDATE.
 * Anything else is refused rather than expanded wrong. Occurrences are computed on the wall clock of the event's zone
 * from the series start (in UTC for an event without one).
 */

import { isUtc, wallInstant, zoneOffset } from './time.js';

export type Frequency = 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY';

export interface WeekdayRule {
    /** 0 Sunday .. 6 Saturday */
    day: number;
    /** 1..5 or -1..-5 within the month (or the month of a yearly rule); none for every such day */
    ordinal?: number | undefined;
}

export interface Rule {
    freq: Frequency;
    interval: number;
    count?: number | undefined;
    /** the last instant an occurrence may start at */
    until?: number | undefined;
    byDay?: WeekdayRule[] | undefined;
    byMonthDay?: number[] | undefined;
    byMonth?: number[] | undefined;
}

export interface Series {
    rule: Rule;
    /** instants of the occurrences removed from the series */
    exdates: number[];
}

export interface Occurrence {
    start: number;
    end: number;
    /** the occurrence's position in the series, counted from 0 over every occurrence the rule makes */
    index: number;
}

export class RecurrenceError extends Error {}

export const DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const FREQUENCIES: Frequency[] = ['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'];
const DAY = 86400000;
// what one expansion yields at most, so a series without an end can not run away
export const OCCURRENCE_LIMIT = 1000;
// periods one expansion walks at most, whatever the window: a daily series from 1900 to 2200 is about 110000
const PERIOD_LIMIT = 200000;
// more than any zone's offset from UTC, so a wall time this far before a window is before it in every zone
const ZONE_SPAN = 15 * 3600000;

// a BY list without repeats: a repeated value adds nothing but candidates to every period an expansion walks
const integers = (value: string, min: number, max: number, name: string): number[] => [
    ...new Set(
        value.split(',').map(part => {
            const number = Number(part);
            if (!Number.isInteger(number) || number < min || number > max || number === 0) {
                throw new RecurrenceError(`${name} has an invalid value: ${part}`);
            }
            return number;
        })
    )
];

/** An iCalendar date or date-time (20240501, 20240501T090000Z) as an instant */
function readStamp(value: string): number {
    const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z?)?$/.exec(value);
    if (!match) {
        throw new RecurrenceError(`Invalid date: ${value}`);
    }
    const [, year, month, day, hour = '23', minute = '59', second = '59'] = match;
    return Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second));
}

const stamp = (instant: number) =>
    new Date(instant)
        .toISOString()
        .replace(/[-:]/g, '')
        .replace(/\.\d{3}/, '');

/** Parses the RRULE value (FREQ=WEEKLY;BYDAY=MO,WE;COUNT=4) */
export function parseRule(value: string): Rule {
    const parts = new Map<string, string>();
    for (const part of value.split(';')) {
        const [name, setting] = part.split('=');
        if (!name || setting === undefined || parts.has(name.toUpperCase())) {
            throw new RecurrenceError(`Invalid RRULE part: ${part}`);
        }
        parts.set(name.toUpperCase(), setting.toUpperCase());
    }
    const freq = parts.get('FREQ') as Frequency;
    if (!FREQUENCIES.includes(freq)) {
        throw new RecurrenceError(`Unsupported FREQ: ${parts.get('FREQ')}`);
    }
    const rule: Rule = { freq, interval: 1 };
    for (const [name, setting] of parts) {
        switch (name) {
            case 'FREQ':
            case 'WKST':
                break;
            case 'INTERVAL':
                rule.interval = integers(setting, 1, 1000, name)[0];
                break;
            case 'COUNT':
                rule.count = integers(setting, 1, 100000, name)[0];
                break;
            case 'UNTIL':
                rule.until = readStamp(setting);
                break;
            case 'BYMONTHDAY':
                rule.byMonthDay = integers(setting, -31, 31, name);
                break;
            case 'BYMONTH':
                rule.byMonth = integers(setting, 1, 12, name);
                break;
            case 'BYDAY':
                rule.byDay = [...new Set(setting.split(','))].map(part => {
                    const match = /^([+-]?[1-5])?(SU|MO|TU|WE|TH|FR|SA)$/.exec(part);
                    if (!match) {
                        throw new RecurrenceError(`BYDAY has an invalid value: ${part}`);
                    }
                    if (match[1] && (freq === 'DAILY' || freq === 'WEEKLY')) {
                        throw new RecurrenceError(`An ordinal BYDAY needs a monthly or yearly rule: ${part}`);
                    }
                    return { day: DAYS.indexOf(match[2]), ordinal: match[1] ? Number(match[1]) : undefined };
                });
                break;
            default:
                throw new RecurrenceError(`Unsupported RRULE part: ${name}`);
        }
    }
    if (rule.count !== undefined && rule.until !== undefined) {
        throw new RecurrenceError('COUNT and UNTIL can not both be set');
    }
    return rule;
}

export function formatRule(rule: Rule): string {
    const parts = [`FREQ=${rule.freq}`];
    if (rule.interval !== 1) {
        parts.push(`INTERVAL=${rule.interval}`);
    }
    if (rule.byMonth) {
        parts.push(`BYMONTH=${rule.byMonth.join(',')}`);
    }
    if (rule.byMonthDay) {
        parts.push(`BYMONTHDAY=${rule.byMonthDay.join(',')}`);
    }
    if (rule.byDay) {
        parts.push(`BYDAY=${rule.byDay.map(entry => `${entry.ordinal ?? ''}${DAYS[entry.day]}`).join(',')}`);
    }
    if (rule.count !== undefined) {
        parts.push(`COUNT=${rule.count}`);
    }
    if (rule.until !== undefined) {
        parts.push(`UNTIL=${stamp(rule.until)}`);
    }
    return parts.join(';');
}

/** The recurrence lines of an event (RRULE, EXDATE) as a series; exactly one RRULE */
export function parseSeries(lines: unknown): Series {
    if (!Array.isArray(lines) || !lines.every(line => typeof line === 'string')) {
        throw new RecurrenceError('Recurrence is a list of iCalendar lines');
    }
    let rule: Rule | null = null;
    const exdates: number[] = [];
    for (const line of lines as string[]) {
        const [name, value] = [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 1)];
        const property = name.split(';')[0].toUpperCase();
        if (property === 'RRULE' && !rule) {
            rule = parseRule(value);
        } else if (property === 'EXDATE') {
            exdates.push(...value.split(',').map(readStamp));
        } else {
            throw new RecurrenceError(`Unsupported recurrence line: ${line}`);
        }
    }
    if (!rule) {
        throw new RecurrenceError('Recurrence needs one RRULE');
    }
    return { rule, exdates };
}

export const seriesLines = (series: Series): string[] => [`RRULE:${formatRule(series.rule)}`, ...series.exdates.map(value => `EXDATE:${stamp(value)}`)];

/** The days of a month a rule picks (1-based), for monthly and yearly rules */
function monthDays(rule: Rule, year: number, month: number, startDay: number): number[] {
    const length = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    const days = new Set<number>();
    if (rule.byMonthDay) {
        for (const day of rule.byMonthDay) {
            const date = day > 0 ? day : length + day + 1;
            if (date >= 1 && date <= length) {
                days.add(date);
            }
        }
    }
    if (rule.byDay) {
        for (const entry of rule.byDay) {
            const matching: number[] = [];
            for (let date = 1; date <= length; date++) {
                if (new Date(Date.UTC(year, month, date)).getUTCDay() === entry.day) {
                    matching.push(date);
                }
            }
            const picked = entry.ordinal === undefined ? matching : [matching[entry.ordinal > 0 ? entry.ordinal - 1 : matching.length + entry.ordinal]];
            picked.filter(date => date !== undefined).forEach(date => days.add(date));
        }
    }
    if (!rule.byMonthDay && !rule.byDay && startDay <= length) {
        // the day of the series start; a month without it is skipped (RFC 5545 section 3.3.10)
        days.add(startDay);
    }
    return [...days].sort((a, b) => a - b);
}

/** The start instants of one period of the rule (the k-th day, week, month or year from the series start) */
function periodStarts(rule: Rule, first: number, period: number): number[] {
    const base = new Date(first);
    const time = first - Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate());
    switch (rule.freq) {
        case 'DAILY':
            return [first + period * rule.interval * DAY];
        case 'WEEKLY': {
            const weekStart = first - time - base.getUTCDay() * DAY + period * rule.interval * 7 * DAY;
            const days = rule.byDay ? rule.byDay.map(entry => entry.day) : [base.getUTCDay()];
            return [...new Set(days)].sort((a, b) => a - b).map(day => weekStart + day * DAY + time);
        }
        case 'MONTHLY': {
            const date = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + period * rule.interval, 1));
            const year = date.getUTCFullYear();
            const month = date.getUTCMonth();
            return monthDays(rule, year, month, base.getUTCDate()).map(day => Date.UTC(year, month, day) + time);
        }
        case 'YEARLY': {
            const year = base.getUTCFullYear() + period * rule.interval;
            const months = rule.byMonth ? rule.byMonth.map(month => month - 1) : [base.getUTCMonth()];
            return months.sort((a, b) => a - b).flatMap(month => monthDays(rule, year, month, base.getUTCDate()).map(day => Date.UTC(year, month, day) + time));
        }
    }
}

/**
 * The occurrences of a series that overlap a window, in order. `start` and `end` are the first occurrence's; it always
 * counts as an occurrence, as in RFC 5545, even when the rule would not pick it. With a `zone` (an IANA name) the rule
 * runs on the wall clock of that zone, so a 09:00 meeting stays at 09:00 across a daylight saving change; without one
 * it runs in UTC
 */
export function expand(series: Series, start: number, end: number, from: number, to: number, limit = OCCURRENCE_LIMIT, zone?: string): Occurrence[] {
    const { rule, exdates } = series;
    const length = end - start;
    const count = rule.count ?? Infinity;
    const until = rule.until ?? Infinity;
    const out: Occurrence[] = [];
    const removed = new Set(exdates);
    let index = 0;
    const take = (instant: number): boolean => {
        if (instant > until || index >= count) {
            return false;
        }
        if (!removed.has(instant) && instant < to && instant + Math.max(length, 1) > from) {
            out.push({ start: instant, end: instant + length, index });
        }
        index++;
        return instant < to && out.length < limit;
    };
    if (!take(start)) {
        return out;
    }
    const local = zone && !isUtc(zone) ? zone : null;
    // the rule's periods are walked on the wall clock (an instant read as if the zone were UTC)
    const wallStart = local ? start + zoneOffset(start, local) : start;
    // past the window, past UNTIL or COUNT: done; a rule that picks nothing for a long run (BYMONTHDAY=31 in a
    // February-only rule) ends after 100000 empty periods
    for (let period = 0, empty = 0; empty < 100000 && period < PERIOD_LIMIT; period++) {
        const starts = periodStarts(rule, wallStart, period).filter(instant => instant > wallStart);
        empty = starts.length ? 0 : empty + 1;
        for (const wall of starts) {
            if (local && wall + length + ZONE_SPAN < from) {
                // far enough before the window that no offset brings it in: only counted, without asking Intl
                if (wall - ZONE_SPAN > until || index >= count) {
                    return out;
                }
                index++;
                continue;
            }
            if (!take(local ? wallInstant(wall, local) : wall)) {
                return out;
            }
        }
    }
    return out;
}
