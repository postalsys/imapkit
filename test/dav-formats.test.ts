// The formats of the DAV view: the XML subset of WebDAV bodies (src/dav/xml.ts) and iCalendar and vCard as the
// store's fields (src/dav/ical.ts)

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { XmlError, child, el, parseXml } from '../src/dav/xml.js';
import { parseRule } from '../src/pim/recurrence.js';
import { vtimezoneLines, writableZone } from '../src/dav/timezone.js';
import {
    ICalError,
    calendarLines,
    contactFields,
    contactLines,
    escapeText,
    eventFields,
    eventLines,
    parseComponent,
    readDuration,
    readTime,
    serialize,
    taskFields,
    taskLines,
    unescapeText
} from '../src/dav/ical.js';

const vevent = (lines: string[]) => parseComponent(['BEGIN:VCALENDAR', 'BEGIN:VEVENT', ...lines, 'END:VEVENT', 'END:VCALENDAR'].join('\r\n')).components[0];

describe('DAV XML subset', () => {
    it('reads namespaces, attributes, text, CDATA and character references', () => {
        const doc = parseXml(
            `<?xml version="1.0"?>\n<!-- c --><a:root xmlns:a="DAV:" xmlns="urn:default" a:x='1' y="&lt;&#65;&#x42;&amp;"><item>t<![CDATA[<raw>]]>&quot;<?pi x?><!-- in --></item><a:empty/></a:root>\n`
        );
        assert.strictEqual(doc.ns, 'DAV:');
        assert.deepStrictEqual(doc.attrs, { x: '1', y: '<AB&' });
        assert.strictEqual(child(doc, 'urn:default', 'item')?.text, 't<raw>"');
        assert.ok(child(doc, 'DAV:', 'empty'));
        assert.strictEqual(el('urn:other', 'thing', 'v'), '<x:thing xmlns:x="urn:other">v</x:thing>');
    });

    it('refuses anything outside the subset', () => {
        const bad = [
            '<!DOCTYPE x><x/>',
            '<x>&ext;</x>',
            '<x>&#0;</x>',
            '<x>&#xD800;</x>',
            '<p:x/>',
            '<x a="1"b="2"/>',
            '<x><!DOCTYPE y></x>',
            '<x><!-- open</x>',
            '<x><?pi</x>',
            '<x><![CDATA[open</x>',
            '<!-- open',
            '<?pi',
            'text',
            '<x></y>',
            '<x>',
            '<1x/>',
            '<x/><y/>',
            '<a>'.repeat(40) + '</a>'.repeat(40)
        ];
        for (const source of bad) {
            assert.throws(() => parseXml(source), XmlError, source);
        }
    });
});

describe('iCalendar and vCard', () => {
    it('reads content lines: folding, parameters, groups and escapes', () => {
        const card = parseComponent('BEGIN:VCARD\r\nitem1.EMAIL;TYPE="work,pref":a@example.com\r\nNOTE:one\\, two\\;\r\n  three\\nfour\r\nEND:VCARD\r\n');
        assert.deepStrictEqual(card.props[0], { name: 'EMAIL', params: { TYPE: 'work,pref' }, value: 'a@example.com' });
        assert.strictEqual(unescapeText(card.props[1].value), 'one, two; three\nfour');
        assert.strictEqual(escapeText('a,b;c\\d\ne'), 'a\\,b\\;c\\\\d\\ne');
        for (const source of [
            'BEGIN:A\r\nEND:B',
            'X:1',
            'BEGIN:A\r\nnovalue\r\nEND:A',
            'BEGIN:A\r\nBAD NAME:1\r\nEND:A',
            'BEGIN:A\r\nEND:A\r\nBEGIN:B',
            'BEGIN:A',
            '',
            'BEGIN:A\r\n' + 'BEGIN:B\r\n'.repeat(9)
        ]) {
            assert.throws(() => parseComponent(source), ICalError, source);
        }
        // a long line folds at 75 octets without splitting a character
        const folded = serialize(['SUMMARY:' + 'ä'.repeat(60)]);
        assert.ok(folded.split('\r\n').every(line => Buffer.byteLength(line) <= 75));
        assert.strictEqual(parseComponent(`BEGIN:A\r\n${folded}END:A`).props[0].value, 'ä'.repeat(60));
    });

    it('reads times and durations', () => {
        assert.deepStrictEqual(readTime({ name: 'DTSTART', params: { VALUE: 'DATE' }, value: '20240701' }), {
            instant: Date.UTC(2024, 6, 1),
            date: true,
            zone: 'UTC'
        });
        assert.strictEqual(readTime({ name: 'DTSTART', params: { TZID: 'Europe/Tallinn' }, value: '20240701T120000' })?.instant, Date.UTC(2024, 6, 1, 9));
        assert.deepStrictEqual(readTime({ name: 'DTSTART', params: { TZID: 'Custom Zone' }, value: '20240701T120000' }), {
            instant: Date.UTC(2024, 6, 1, 12),
            date: false,
            zone: 'UTC'
        });
        assert.strictEqual(readTime({ name: 'DTSTART', params: {}, value: '20240701T120000' })?.zone, 'UTC');
        assert.strictEqual(readTime(undefined), null);
        assert.throws(() => readTime({ name: 'DTSTART', params: {}, value: 'tomorrow' }), ICalError);
        assert.throws(() => readTime({ name: 'DTSTART', params: {}, value: '20241399' }), ICalError);
        assert.throws(() => readTime({ name: 'DTSTART', params: {}, value: '20240101T250000Z' }), ICalError);
        assert.strictEqual(new Date(readTime({ name: 'DTSTART', params: { VALUE: 'DATE' }, value: '00240101' })!.instant).getUTCFullYear(), 24);
        assert.strictEqual(readDuration('-P1W2DT3H4M5S'), -((9 * 86400 + 3 * 3600 + 4 * 60 + 5) * 1000));
        assert.strictEqual(readDuration('PT'), 0);
        assert.strictEqual(readDuration('soon'), null);
    });

    it('reads an event into the store fields and writes them back', () => {
        const fields = eventFields(
            vevent([
                'UID:u1',
                'DTSTART;TZID=Europe/Tallinn:20240701T120000',
                'DURATION:PT90M',
                'SUMMARY:Planning',
                'STATUS:TENTATIVE',
                'CLASS:CONFIDENTIAL',
                'CATEGORIES:Work,Plans',
                'RRULE:FREQ=WEEKLY;COUNT=3',
                'EXDATE;TZID=Europe/Tallinn:20240708T120000',
                'ORGANIZER;CN=Bob:mailto:Bob@example.com',
                'ATTENDEE;CN=Alice;PARTSTAT=ACCEPTED:mailto:alice@example.com',
                'ATTENDEE;ROLE=OPT-PARTICIPANT:mailto:carol@example.com',
                'ATTENDEE;CUTYPE=RESOURCE:mailto:room@example.com',
                'BEGIN:VALARM',
                'TRIGGER:-PT15M',
                'END:VALARM'
            ]),
            'alice@example.com'
        );
        assert.strictEqual(fields.end, '2024-07-01T10:30:00.000Z');
        assert.strictEqual(fields.timeZone, 'Europe/Tallinn');
        assert.strictEqual(fields.showAs, 'tentative');
        assert.strictEqual(fields.sensitivity, 'private');
        assert.deepStrictEqual(fields.categories, ['Work', 'Plans']);
        assert.deepStrictEqual(fields.recurrence, ['RRULE:FREQ=WEEKLY;COUNT=3', 'EXDATE:20240708T090000Z']);
        assert.deepStrictEqual(fields.organizer, { address: 'bob@example.com', name: 'Bob' });
        assert.deepStrictEqual(
            fields.attendees.map((entry: any) => `${entry.role} ${entry.response}`),
            ['required accepted', 'optional notResponded', 'resource notResponded']
        );
        assert.strictEqual(fields.response, 'accepted');
        assert.strictEqual(fields.reminder, 15);
        const lines = eventLines({ ...fields, cancelled: true, organizer: { address: 'bob@example.com', name: 'Bob; Jr' } }, 'u1', '2024-01-01T00:00:00Z');
        assert.ok(lines.includes('STATUS:CANCELLED'));
        assert.ok(lines.includes('CLASS:PRIVATE'));
        assert.ok(lines.includes('CATEGORIES:Work,Plans'));
        assert.ok(lines.includes('ORGANIZER;CN="Bob; Jr":mailto:bob@example.com'));
        assert.ok(lines.includes('ATTENDEE;ROLE=NON-PARTICIPANT;CUTYPE=RESOURCE;PARTSTAT=NEEDS-ACTION:mailto:room@example.com'));
        assert.ok(lines.includes('TRIGGER:-PT15M'));

        const allDay = eventFields(
            vevent(['UID:u2', 'DTSTART;VALUE=DATE:20240701', 'TRANSP:TRANSPARENT', 'ORGANIZER:mailto:alice@example.com']),
            'alice@example.com'
        );
        assert.strictEqual(allDay.end, '2024-07-02T00:00:00.000Z');
        assert.strictEqual(allDay.showAs, 'free');
        assert.strictEqual(allDay.response, 'organizer');
        assert.ok(eventLines(allDay, 'u2', '2024-01-01T00:00:00Z').includes('DTSTART;VALUE=DATE:20240701'));
        // an RRULE the store can not expand stays in the resource only
        assert.strictEqual(eventFields(vevent(['UID:u3', 'DTSTART:20240701T090000Z', 'RRULE:FREQ=SECONDLY']), 'x').recurrence, undefined);
        assert.throws(() => eventFields(vevent(['UID:u4']), 'x'), ICalError);
        assert.throws(() => eventFields(vevent(['UID:u5', 'DTSTART:20240701T090000Z', 'DTEND:20240701T080000Z']), 'x'), ICalError);
    });

    it('reads and writes tasks', () => {
        const todo = parseComponent(
            'BEGIN:VTODO\r\nUID:t\r\nSUMMARY:Pay\r\nDESCRIPTION:Rent\r\nSTATUS:IN-PROCESS\r\nPRIORITY:9\r\nCATEGORIES:Home\r\nCOMPLETED:20240701T100000Z\r\nEND:VTODO'
        );
        const fields = taskFields(todo);
        assert.strictEqual(fields.status, 'completed');
        assert.strictEqual(fields.importance, 'low');
        assert.strictEqual(taskFields(parseComponent('BEGIN:VTODO\r\nPRIORITY:5\r\nEND:VTODO')).importance, 'normal');
        const lines = taskLines({ ...fields, importance: 'low', status: 'deferred' }, 't', '2024-01-01T00:00:00Z');
        assert.ok(lines.includes('STATUS:CANCELLED'));
        assert.ok(lines.includes('PRIORITY:9'));
        assert.ok(lines.includes('DESCRIPTION:Rent'));
        assert.ok(lines.includes('CATEGORIES:Home'));
    });

    it('reads vCard 4 and 3 contacts and writes them as vCard 3', () => {
        const v4 = contactFields(
            parseComponent(
                [
                    'BEGIN:VCARD',
                    'VERSION:4.0',
                    'FN:Dave',
                    'EMAIL:mailto:dave@example.com',
                    'TEL;TYPE=fax:+1 555 0199',
                    'TEL;TYPE=home:+1 555 0198',
                    'ADR;TYPE=work:;;2 Side St;Shelbyville;;;',
                    'ADR;TYPE=work:;;ignored;;;;',
                    'ADR:;;3 Other St;;;;',
                    'BDAY:1980-01-02',
                    'URL:https://example.com',
                    'NICKNAME:D',
                    'TITLE:Boss',
                    'PHOTO:data:image/png;base64,iVBORw0KGgo=',
                    'END:VCARD'
                ].join('\r\n')
            )
        );
        assert.deepStrictEqual(v4.emailAddresses, [{ address: 'dave@example.com', name: 'Dave' }]);
        assert.deepStrictEqual(v4.otherPhones, [{ number: '+1 555 0199', type: 'fax' }]);
        assert.deepStrictEqual(v4.homePhones, ['+1 555 0198']);
        assert.strictEqual(v4.businessAddress.street, '2 Side St');
        assert.strictEqual(v4.otherAddress.street, '3 Other St');
        assert.strictEqual(v4.birthday, '1980-01-02T00:00:00Z');
        assert.deepStrictEqual(v4.photo, { contentType: 'image/png', content: 'iVBORw0KGgo=' });
        const lines = contactLines(
            { ...v4, displayName: '', givenName: 'Dave', surname: 'Jones', businessPhones: ['1'], mobilePhone: '2' },
            'd',
            '2024-01-01T00:00:00Z'
        );
        for (const expected of [
            'FN:Dave Jones',
            'TEL;TYPE=WORK:1',
            'TEL;TYPE=CELL:2',
            'TEL;TYPE=FAX:+1 555 0199',
            'BDAY:1980-01-02',
            'URL:https://example.com',
            'NICKNAME:D',
            'TITLE:Boss',
            'PHOTO;ENCODING=b;TYPE=PNG:iVBORw0KGgo='
        ]) {
            assert.ok(lines.includes(expected), expected);
        }
        assert.ok(contactLines({ emailAddresses: [{ address: 'x@example.com' }] }, 'x', '2024-01-01T00:00:00Z').includes('FN:x@example.com'));
        assert.strictEqual(
            contactFields(parseComponent('BEGIN:VCARD\r\nFN:\r\nBDAY:soon\r\nPHOTO;VALUE=uri:https://example.com/p.jpg\r\nEND:VCARD')).photo,
            undefined
        );
    });
});

describe('XML limits', () => {
    it('refuses a body that declares namespaces or attributes beyond what DAV needs', () => {
        // 60 declarations on each of five elements: under the per-element cap, over the per-document one
        const declaring = (n: number) => Array.from({ length: 60 }, (_, i) => `xmlns:a${n}x${i}="urn:x"`).join(' ');
        const nested = `<d:propfind xmlns:d="DAV:">${[1, 2, 3, 4, 5].map(n => `<d:prop ${declaring(n)}/>`).join('')}</d:propfind>`;
        assert.throws(() => parseXml(nested), /namespace declarations/);
        const attributes = Array.from({ length: 70 }, (_, n) => `a${n}="1"`).join(' ');
        assert.throws(() => parseXml(`<d:propfind xmlns:d="DAV:" ${attributes}/>`), /attributes/);
        assert.throws(() => parseXml('<constructor:x/>'), /Undeclared namespace prefix/);
        assert.throws(() => parseXml('<x>&constructor;</x>'), /Undefined entity/);
        // children of a declaring element see its namespaces without a copy of their own
        const root = parseXml('<d:multistatus xmlns:d="DAV:"><d:response><d:href>/a</d:href></d:response></d:multistatus>');
        assert.strictEqual(root.ns, 'DAV:');
    });
});

describe('recurrence BY lists', () => {
    it('drops repeated values', () => {
        const rule = parseRule('FREQ=YEARLY;BYMONTH=1,1,1,2;BYMONTHDAY=5,5;BYDAY=MO,MO');
        assert.deepStrictEqual(rule.byMonth, [1, 2]);
        assert.deepStrictEqual(rule.byMonthDay, [5]);
        assert.strictEqual(rule.byDay?.length, 1);
    });
});

describe('time zones of written events', () => {
    it('writes an event in its zone with a VTIMEZONE whose rules give the offsets Intl gives', () => {
        const data = { title: 'Standup', start: '2025-01-15T07:00:00.000Z', end: '2025-01-15T07:30:00.000Z', timeZone: 'Europe/Tallinn' };
        const lines = calendarLines(eventLines(data, 'u1', '2025-01-01T00:00:00Z'));
        assert.ok(lines.includes('DTSTART;TZID=Europe/Tallinn:20250115T090000'));
        assert.ok(lines.includes('DTEND;TZID=Europe/Tallinn:20250115T093000'));
        const timezone = parseComponent(serialize(lines)).components.find(component => component.name === 'VTIMEZONE')!;
        assert.deepStrictEqual(
            timezone.components.map(component => [component.name, component.props.find(entry => entry.name === 'RRULE')?.value]),
            [
                ['DAYLIGHT', 'FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU'],
                ['STANDARD', 'FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU']
            ]
        );
        // read back to the same instants
        const read = eventFields(
            parseComponent(serialize(lines)).components.find(component => component.name === 'VEVENT')!,
            'a@example.com'
        );
        assert.strictEqual(read.start, data.start);
        assert.strictEqual(read.timeZone, 'Europe/Tallinn');
        // UTC, all-day and a zone a TZID can not carry stay as they were
        assert.ok(eventLines({ ...data, timeZone: 'UTC' }, 'u1', data.start).includes('DTSTART:20250115T070000Z'));
        assert.ok(eventLines({ ...data, timeZone: 'Nowhere/Land' }, 'u1', data.start).includes('DTSTART:20250115T070000Z'));
        assert.ok(!calendarLines(eventLines({ ...data, timeZone: 'UTC' }, 'u1', data.start)).includes('BEGIN:VTIMEZONE'));
        assert.strictEqual(writableZone('Europe/Tallinn;X=1'), false);
    });

    it('writes VTIMEZONEs only for the times it writes in a zone, and only for zones it knows', () => {
        const lines = calendarLines([
            'BEGIN:VEVENT',
            'X-A;TZID=Asia/Tokyo:20240101T000000',
            'DTSTART;TZID=Not/AZone:20240101T000000',
            'DTSTART;TZID=Europe/Tallinn:20240101T000000',
            'END:VEVENT'
        ]);
        assert.deepStrictEqual(
            lines.filter(line => line.startsWith('TZID:')),
            ['TZID:Europe/Tallinn']
        );
        // an event outside 1900 to 2200 is refused
        assert.throws(() => eventFields(vevent(['UID:old', 'DTSTART:00010101T090000Z']), 'a@example.com'), ICalError);
    });

    it('writes a zone without changes, or with irregular ones, as the offsets themselves', () => {
        const kolkata = vtimezoneLines('Asia/Kolkata', 2025);
        assert.deepStrictEqual(kolkata.slice(2, 5), ['BEGIN:STANDARD', 'DTSTART:19700101T000000', 'TZOFFSETFROM:+0530']);
        assert.ok(!kolkata.some(line => line.startsWith('RRULE')));
        // Casablanca leaves daylight saving for Ramadan, on dates no yearly rule names
        const casablanca = vtimezoneLines('Africa/Casablanca', 2025);
        assert.ok(!casablanca.some(line => line.startsWith('RRULE')));
        assert.ok(casablanca.filter(line => line.startsWith('DTSTART:')).length > 4);
    });
});
