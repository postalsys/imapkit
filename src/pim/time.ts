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

/** The offset of a zone at an instant, in milliseconds (positive east of UTC); throws for an unknown zone */
export function zoneOffset(instant: number, zone: string): number {
    if (isUtc(zone)) {
        return 0;
    }
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: zone,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit'
    }).formatToParts(new Date(instant));
    const get = (type: string) => Number(parts.find(part => part.type === type)?.value);
    return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second')) - Math.floor(instant / 1000) * 1000;
}

/** A wall time (2024-03-01T10:00:00, fractions ignored) in a zone as an instant; null for an unknown zone */
export function wallToInstant(wallTime: string, zone: string): number | null {
    const wall = Date.parse(wallTime.slice(0, 19) + 'Z');
    try {
        let offset = zoneOffset(wall, zone);
        // a second pass settles the offset of a wall time next to a transition
        offset = zoneOffset(wall - offset, zone);
        return wall - offset;
    } catch {
        return null;
    }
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
