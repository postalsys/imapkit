// Recurrence lines of the calendars, contacts and tasks store (src/pim/recurrence.ts): the RFC 5545 subset the
// emulated providers write, parsed, written back and expanded into occurrences.

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { RecurrenceError, expand, formatRule, parseRule, parseSeries, seriesLines } from '../src/pim/recurrence.js';

const at = (iso: string) => Date.parse(iso);
const days = (lines: string[], start: string, from = '2024-01-01T00:00:00Z', to = '2025-12-31T00:00:00Z') =>
    expand(parseSeries(lines), at(start), at(start) + 3600000, at(from), at(to)).map(entry => new Date(entry.start).toISOString().slice(0, 10));

describe('recurrence lines', () => {
    it('reads and writes the supported RRULE subset', () => {
        for (const value of [
            'FREQ=DAILY;INTERVAL=2;COUNT=5',
            'FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20240531T235959Z',
            'FREQ=MONTHLY;BYDAY=-1FR',
            'FREQ=YEARLY;BYMONTH=3;BYMONTHDAY=15'
        ]) {
            assert.strictEqual(formatRule(parseRule(value)), value);
        }
        assert.deepStrictEqual(seriesLines(parseSeries(['RRULE:FREQ=DAILY', 'EXDATE:20240502T090000Z'])), ['RRULE:FREQ=DAILY', 'EXDATE:20240502T090000Z']);
        for (const bad of [
            'FREQ=HOURLY',
            'FREQ=DAILY;BYSETPOS=1',
            'FREQ=WEEKLY;BYDAY=1MO',
            'FREQ=DAILY;COUNT=2;UNTIL=20240101',
            'FREQ=DAILY;INTERVAL=0',
            'FREQ=MONTHLY;BYDAY=XX',
            'FREQ=DAILY;FREQ=DAILY'
        ]) {
            assert.throws(() => parseRule(bad), RecurrenceError, bad);
        }
        assert.throws(() => parseSeries('RRULE:FREQ=DAILY'), RecurrenceError);
        assert.throws(() => parseSeries(['EXDATE:20240101']), /one RRULE/);
        assert.throws(() => parseSeries(['RDATE:20240101']), /Unsupported/);
        assert.throws(() => parseSeries(['RRULE:FREQ=DAILY', 'EXDATE:2024']), /Invalid date/);
    });

    it('expands daily, weekly, monthly and yearly rules', () => {
        assert.deepStrictEqual(days(['RRULE:FREQ=DAILY;INTERVAL=2;COUNT=3'], '2024-05-01T12:00:00Z'), ['2024-05-01', '2024-05-03', '2024-05-05']);
        assert.deepStrictEqual(days(['RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=4'], '2024-05-01T08:00:00Z'), [
            '2024-05-01',
            '2024-05-06',
            '2024-05-08',
            '2024-05-13'
        ]);
        assert.deepStrictEqual(days(['RRULE:FREQ=WEEKLY;INTERVAL=2;UNTIL=20240531T235959Z'], '2024-05-01T08:00:00Z'), [
            '2024-05-01',
            '2024-05-15',
            '2024-05-29'
        ]);
        // the 31st, skipping the months without one
        assert.deepStrictEqual(days(['RRULE:FREQ=MONTHLY;COUNT=4'], '2024-01-31T10:00:00Z'), ['2024-01-31', '2024-03-31', '2024-05-31', '2024-07-31']);
        // the last Friday and the second Tuesday of every month
        assert.deepStrictEqual(days(['RRULE:FREQ=MONTHLY;BYDAY=-1FR;COUNT=3'], '2024-01-26T10:00:00Z'), ['2024-01-26', '2024-02-23', '2024-03-29']);
        assert.deepStrictEqual(days(['RRULE:FREQ=MONTHLY;BYDAY=2TU;COUNT=2'], '2024-01-09T10:00:00Z'), ['2024-01-09', '2024-02-13']);
        assert.deepStrictEqual(days(['RRULE:FREQ=MONTHLY;BYMONTHDAY=-1;COUNT=3'], '2024-01-31T10:00:00Z'), ['2024-01-31', '2024-02-29', '2024-03-31']);
        assert.deepStrictEqual(days(['RRULE:FREQ=YEARLY;COUNT=3'], '2024-02-29T10:00:00Z'), ['2024-02-29']);
        assert.deepStrictEqual(days(['RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=4TH;COUNT=2'], '2024-11-28T10:00:00Z'), ['2024-11-28', '2025-11-27']);
    });

    it('keeps the series start, removes EXDATEs, cuts at the window and counts occurrences across it', () => {
        // the start counts even when the rule would not pick it (a Wednesday start of a Monday rule)
        assert.deepStrictEqual(days(['RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=2'], '2024-05-01T08:00:00Z'), ['2024-05-01', '2024-05-06']);
        assert.deepStrictEqual(days(['RRULE:FREQ=DAILY;COUNT=3', 'EXDATE:20240502T120000Z'], '2024-05-01T12:00:00Z'), ['2024-05-01', '2024-05-03']);
        const inWindow = expand(
            parseSeries(['RRULE:FREQ=DAILY']),
            at('2024-05-01T12:00:00Z'),
            at('2024-05-01T13:00:00Z'),
            at('2024-05-10T00:00:00Z'),
            at('2024-05-12T00:00:00Z')
        );
        assert.deepStrictEqual(
            inWindow.map(entry => entry.index),
            [9, 10]
        );
        // an endless series stops at the limit
        assert.strictEqual(
            expand(parseSeries(['RRULE:FREQ=DAILY']), at('2024-01-01T00:00:00Z'), at('2024-01-01T01:00:00Z'), 0, at('2100-01-01T00:00:00Z'), 50).length,
            50
        );
        // a rule that never picks a day ends
        assert.deepStrictEqual(days(['RRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30'], '2024-01-01T10:00:00Z'), ['2024-01-01']);
    });
});
