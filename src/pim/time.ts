/**
 * Wall times in named zones, for the provider views of the calendars, contacts and tasks store (src/pim/store.ts keeps
 * instants in UTC). Zones are IANA names (and UTC), resolved with Intl, which every supported runtime has.
 */

/**
 * The instants a time window may name: a request outside this range is refused, so a far-off window can not make a
 * recurring series expand for minutes (src/pim/recurrence.ts walks a series from its first occurrence)
 */
export const EARLIEST = Date.UTC(1900, 0, 1);
export const LATEST = Date.UTC(2200, 0, 1);
export const inRange = (instant: number) => instant >= EARLIEST && instant <= LATEST;

export const isUtc = (zone: string) => /^(UTC|Etc\/UTC|GMT|Z)$/i.test(zone);

// building a formatter costs far more than using one, and a series expansion asks for thousands of offsets
const formatters = new Map<string, Intl.DateTimeFormat>();
const FORMATTER_LIMIT = 500;

function formatter(zone: string): Intl.DateTimeFormat {
    let found = formatters.get(zone);
    if (!found) {
        // throws a RangeError for an unknown zone, which is then not cached
        found = new Intl.DateTimeFormat('en-US', {
            timeZone: zone,
            hourCycle: 'h23',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit'
        });
        if (formatters.size >= FORMATTER_LIMIT) {
            formatters.clear();
        }
        formatters.set(zone, found);
    }
    return found;
}

/** The offset of a zone at an instant, in milliseconds (positive east of UTC); throws for an unknown zone */
export function zoneOffset(instant: number, zone: string): number {
    if (isUtc(zone)) {
        return 0;
    }
    const parts = formatter(zone).formatToParts(new Date(instant));
    const get = (type: string) => Number(parts.find(part => part.type === type)?.value);
    return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second')) - Math.floor(instant / 1000) * 1000;
}

/** A wall time (2024-03-01T10:00:00, fractions ignored) in a zone as an instant; null for an unknown zone */
export function wallToInstant(wallTime: string, zone: string): number | null {
    try {
        return wallInstant(Date.parse(wallTime.slice(0, 19) + 'Z'), zone);
    } catch {
        return null;
    }
}

/**
 * A wall time given as the instant it would be in UTC, as the instant it is in a zone; throws for an unknown zone. A
 * wall time a transition skips moves forward with it (02:30 on a spring-forward night is 03:30), as RFC 5545 reads it
 */
export function wallInstant(wall: number, zone: string): number {
    if (isUtc(zone)) {
        return wall;
    }
    const first = zoneOffset(wall, zone);
    // a second pass settles the offset of a wall time next to a transition
    const second = zoneOffset(wall - first, zone);
    if (first === second || zoneOffset(wall - second, zone) === second) {
        return wall - second;
    }
    // a wall time in the gap of a forward transition: read with the offset before it, which lands after the gap
    return wall - Math.min(first, second);
}

/** An instant as an RFC 3339 date-time with the offset of a zone (2024-03-01T10:00:00+02:00) */
export function formatInZone(instant: number, zone: string): string {
    const offset = zoneOffset(instant, zone);
    if (!offset) {
        return new Date(instant).toISOString().replace(/\.\d{3}Z$/, 'Z');
    }
    const local = new Date(instant + offset).toISOString().slice(0, 19);
    const minutes = Math.abs(offset) / 60000;
    return `${local}${offset > 0 ? '+' : '-'}${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

/** The zone a series of the store repeats in: its event's zone, UTC for an all-day event (its dates are UTC days) */
export const seriesZone = (item: { data: Record<string, any> }): string =>
    (!item.data.allDay && typeof item.data.timeZone === 'string' && item.data.timeZone) || 'UTC';
