// The request journal (src/journal.ts, the `journal` option): every IMAP command with its arguments and the status of
// its tagged response, every SMTP transaction with its envelope and message, read and cleared over the control API
// and REST, with credentials left out and long literals cut.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert';
import type { AddressInfo } from 'node:net';
import imapkit from '../src/server.js';
import type { IMAPServer } from '../src/server.js';
import { Journal, createJournal } from '../src/journal.js';
import { openSession } from './helpers/session.js';
import type { Session } from './helpers/session.js';
import { smtpSession } from './helpers/smtp.js';

const run = (session: Session, line: string) => new Promise<string>(resolve => session.run(line, resolve as never));

describe('Request journal', () => {
    let server: IMAPServer | null = null;
    afterEach(async () => {
        await server?.stop();
        server = null;
    });

    const start = async (options: Record<string, unknown> = {}) => {
        server = imapkit(Object.assign({ journal: true, rest: { port: 0 }, smtp: { port: 0, host: '127.0.0.1' } }, options));
        await server.start();
        return server;
    };
    const session = async (target: IMAPServer) => new Promise<Session>(resolve => openSession((target.address() as AddressInfo).port, resolve));

    it('records each command with its arguments and the status of its tagged response, the password left out', async () => {
        const target = await start();
        const client = await session(target);
        await run(client, 'A1 LOGIN testuser testpass');
        await run(client, 'A2 SELECT INBOX');
        await run(client, 'A3 UID SEARCH FROM "ann@example.com" UNSEEN');
        await run(client, 'A4 SELECT Nope');

        const entries = target.control.journal({ type: 'imap' });
        assert.deepStrictEqual(
            entries.map(entry => [
                entry.type === 'imap' && entry.tag,
                entry.type === 'imap' && entry.command,
                entry.user,
                entry.type === 'imap' && entry.status
            ]),
            [
                ['A1', 'LOGIN', null, 'OK'],
                ['A2', 'SELECT', 'testuser', 'OK'],
                ['A3', 'UID SEARCH', 'testuser', 'OK'],
                ['A4', 'SELECT', 'testuser', 'NO']
            ]
        );
        const [login, , search] = entries as any[];
        assert.deepStrictEqual(login.args[1], '[redacted]');
        assert.ok(!JSON.stringify(entries).includes('testpass'), 'the password is not in the journal');
        assert.ok(JSON.stringify(search.args).includes('ann@example.com'));
        assert.ok(entries.every((entry, i) => i === 0 || entry.seq > entries[i - 1]!.seq));
    });

    it('records an SMTP transaction with its envelope and the message as received', async () => {
        const target = await start();
        const port = (target.smtpServer!.server.address() as AddressInfo).port;
        const raw = 'From: ann@example.com\r\nTo: bob@example.com\r\nSubject: hi\r\n\r\nHello\r\n';
        await smtpSession(port, [
            'EHLO test',
            'MAIL FROM:<ann@example.com>',
            'RCPT TO:<bob@example.com>',
            'RCPT TO:<cc@example.com>',
            'DATA',
            raw + '.',
            'QUIT'
        ]);

        const [entry] = target.control.journal({ type: 'smtp' }) as any[];
        assert.strictEqual(entry.mailFrom, 'ann@example.com');
        assert.deepStrictEqual(entry.rcptTo, ['bob@example.com', 'cc@example.com']);
        assert.strictEqual(Buffer.from(entry.message, 'base64').toString(), raw);
        assert.strictEqual(entry.size, Buffer.byteLength(raw));
        assert.strictEqual(entry.user, null);
    });

    it('is read with filters and cleared over REST, and a reset clears it', async () => {
        const target = await start({ users: { alice: { password: 'a' }, bob: { password: 'b' } } });
        const base = 'http://127.0.0.1:' + (target.restServer!.address() as AddressInfo).port;
        for (const [user, password] of [
            ['alice', 'a'],
            ['bob', 'b']
        ]) {
            const client = await session(target);
            await run(client, `A1 LOGIN ${user} ${password}`);
            await run(client, 'A2 NOOP');
        }

        const all = (await (await fetch(base + '/v1/journal')).json()) as any[];
        assert.strictEqual(all.length, 4);
        const bob = (await (await fetch(base + '/v1/journal?user=bob')).json()) as any[];
        assert.deepStrictEqual(
            bob.map((entry: { command: string }) => entry.command),
            ['NOOP']
        );
        const later = (await (await fetch(base + '/v1/journal?since=' + all[1].seq)).json()) as any[];
        assert.strictEqual(later.length, 2);
        const bad = await fetch(base + '/v1/journal?type=pop3');
        assert.strictEqual(bad.status, 400);

        assert.strictEqual((await fetch(base + '/v1/journal', { method: 'DELETE' })).status, 200);
        assert.deepStrictEqual(await (await fetch(base + '/v1/journal')).json(), []);

        const client = await session(target);
        await run(client, 'A1 NOOP');
        target.control.reset();
        assert.deepStrictEqual(target.control.journal(), []);
    });

    it('is off unless asked for, and says so', async () => {
        server = imapkit({});
        await server.start();
        assert.strictEqual(server.journal, null);
        assert.throws(() => server!.control.journal(), /journal is off/);
        assert.throws(() => server!.control.clearJournal(), /journal is off/);
    });
});

describe('Journal', () => {
    it('keeps the newest entries and cuts long strings', () => {
        const journal = new Journal({ max: 2, maxString: 5 });
        for (const tag of ['A1', 'A2', 'A3']) {
            journal.recordCommand({ session: 1, user: 'u', tag, command: 'APPEND', attributes: [{ type: 'LITERAL', value: '1234567890' }] });
        }
        assert.deepStrictEqual(
            journal.list().map(entry => (entry as any).tag),
            ['A2', 'A3']
        );
        assert.deepStrictEqual((journal.list()[0] as any).args, [{ type: 'LITERAL', value: '12345[... 10 characters]' }]);
        journal.clear();
        assert.strictEqual(journal.recordCommand({ session: 1, user: null, tag: 'A4', command: 'NOOP', attributes: undefined }).seq, 4);
    });

    it('redacts the responses of AUTHENTICATE, keeps the mechanism', () => {
        const journal = new Journal();
        const entry = journal.recordCommand({
            session: 1,
            user: null,
            tag: 'A1',
            command: 'AUTHENTICATE',
            attributes: [
                { type: 'ATOM', value: 'PLAIN' },
                { type: 'ATOM', value: 'AHRlc3R1c2VyAHRlc3RwYXNz' }
            ]
        });
        assert.deepStrictEqual(entry.args, [{ type: 'ATOM', value: 'PLAIN' }, '[redacted]']);
    });

    it('keeps the start of a long SMTP message and says it was cut', () => {
        const journal = new Journal({ maxMessage: 4 });
        const entry = journal.recordSmtp({ user: null, mailFrom: 'a@example.com', rcptTo: ['b@example.com'], message: Buffer.from('123456'), reply: 250 });
        assert.strictEqual(Buffer.from(entry.message, 'base64').toString(), '1234');
        assert.strictEqual(entry.truncated, true);
        assert.strictEqual(entry.size, 6);
        assert.deepStrictEqual(entry.rejected, []);
    });

    it('cuts a literal buffer before decoding it', () => {
        const journal = new Journal({ maxString: 3 });
        const entry = journal.recordCommand({ session: 1, user: 'u', tag: 'A1', command: 'APPEND', attributes: [Buffer.from('abcdef')] });
        assert.deepStrictEqual(entry.args, ['abc[... 6 characters]']);
    });

    it('takes true or options, and refuses a bad limit', () => {
        assert.strictEqual(createJournal(undefined), null);
        assert.strictEqual(createJournal(false), null);
        assert.strictEqual(createJournal(true)!.max, 10000);
        assert.strictEqual(createJournal({ max: 3 })!.max, 3);
        assert.throws(() => createJournal({ max: 0 }), /journal.max must be a positive integer/);
    });
});
