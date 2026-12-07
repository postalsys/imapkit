// Scripted SMTP replies (src/smtp-script.ts, the `smtpScript` option, /v1/smtp/rules): the SMTP listener refuses a
// connection, a login, a sender, a recipient or a message with a chosen reply code, and accepts as before otherwise.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert';
import type { AddressInfo } from 'node:net';
import imapkit from '../src/server.js';
import type { IMAPServer } from '../src/server.js';
import { SmtpScript } from '../src/smtp-script.js';
import { smtpSession } from './helpers/smtp.js';

const MESSAGE = 'From: ann@example.com\r\nSubject: hi\r\n\r\nHello\r\n.';

describe('Scripted SMTP replies', () => {
    let server: IMAPServer | null = null;
    afterEach(async () => {
        await server?.stop();
        server = null;
    });

    const start = async (options: Record<string, unknown> = {}) => {
        server = imapkit(Object.assign({ journal: true, rest: { port: 0 }, smtp: { port: 0, host: '127.0.0.1' } }, options));
        await server.start();
        return (server.smtpServer!.server.address() as AddressInfo).port;
    };
    const inbox = () => server!.control.listMailboxes().find(mailbox => mailbox.path === 'INBOX')!.messages;

    it('refuses one recipient with a temporary error and takes the others', async () => {
        const port = await start({ smtpScript: [{ stage: 'rcpt', match: 'GREYLISTED@', code: 451, message: 'Greylisted, try again' }] });
        const transcript = await smtpSession(port, [
            'EHLO test',
            'MAIL FROM:<ann@example.com>',
            'RCPT TO:<greylisted@example.com>',
            'RCPT TO:<bob@example.com>',
            'DATA',
            MESSAGE,
            'QUIT'
        ]);
        assert.match(transcript, /^451 Greylisted, try again\r$/m);
        assert.strictEqual(inbox(), 1);
        const [entry] = server!.control.journal({ type: 'smtp' }) as any[];
        assert.deepStrictEqual(entry.rcptTo, ['bob@example.com']);
        assert.strictEqual(entry.reply, 250);
        assert.deepStrictEqual(entry.rejected, [{ address: 'greylisted@example.com', code: 451 }]);
    });

    it('refuses a message after DATA, which is not delivered and is journaled with the code', async () => {
        const port = await start({ smtpScript: { stage: 'data', code: 554, times: 1 } });
        const commands = ['EHLO test', 'MAIL FROM:<ann@example.com>', 'RCPT TO:<bob@example.com>', 'DATA', MESSAGE, 'QUIT'];
        assert.match(await smtpSession(port, commands), /^554 Requested action not taken\r$/m);
        assert.strictEqual(inbox(), 0);
        // times: 1, so the next message goes through
        assert.match(await smtpSession(port, commands), /^250 /m);
        assert.strictEqual(inbox(), 1);
        assert.deepStrictEqual(
            server!.control.journal({ type: 'smtp' }).map(entry => (entry as any).reply),
            [554, 250]
        );
    });

    it('refuses a sender, and closes the connection with 421', async () => {
        const port = await start({
            smtpScript: [
                { stage: 'mail', match: 'spammer', code: 550, message: 'Sender refused' },
                { stage: 'connect', code: 421, times: 1 }
            ]
        });
        assert.match(await smtpSession(port, ['EHLO test']), /^421 Service not available, closing transmission channel/m);
        assert.match(await smtpSession(port, ['EHLO test', 'MAIL FROM:<spammer@example.com>', 'QUIT']), /^550 Sender refused\r$/m);
    });

    it('matches the user a client logged in as', async () => {
        const port = await start({
            users: { alice: { password: 'a' }, bob: { password: 'b' } },
            smtpScript: { stage: 'rcpt', user: 'bob', code: 452, message: 'Too many recipients' }
        });
        const auth = (user: string, password: string) => 'AUTH PLAIN ' + Buffer.from('\0' + user + '\0' + password).toString('base64');
        const send = (user: string, password: string) =>
            smtpSession(port, ['EHLO test', 'STARTTLS', 'EHLO test', auth(user, password), 'MAIL FROM:<x@example.com>', 'RCPT TO:<y@example.com>', 'QUIT']);
        assert.match(await send('alice', 'a'), /^250 Accepted\r$/m);
        assert.match(await send('bob', 'b'), /^452 Too many recipients\r$/m);
    });

    it('is managed over REST with hit counts', async () => {
        const port = await start();
        const base = 'http://127.0.0.1:' + (server!.restServer!.address() as AddressInfo).port;
        const post = (body: unknown) =>
            fetch(base + '/v1/smtp/rules', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

        const created = (await (await post({ stage: 'rcpt', code: 550 })).json()) as { id: number };
        assert.strictEqual((await post({ stage: 'rcpt', code: 200 })).status, 400);
        assert.strictEqual((await post({ stage: 'helo', code: 550 })).status, 400);

        await smtpSession(port, ['EHLO test', 'MAIL FROM:<a@example.com>', 'RCPT TO:<b@example.com>', 'QUIT']);
        const listed = (await (await fetch(base + '/v1/smtp/rules')).json()) as { id: number; hits: number }[];
        assert.deepStrictEqual(listed, [{ id: created.id, stage: 'rcpt', code: 550, hits: 1 }]);

        assert.strictEqual((await fetch(base + '/v1/smtp/rules/' + created.id, { method: 'DELETE' })).status, 200);
        assert.strictEqual((await fetch(base + '/v1/smtp/rules/' + created.id, { method: 'DELETE' })).status, 404);
        assert.deepStrictEqual(await (await fetch(base + '/v1/smtp/rules')).json(), []);
    });

    it('refuses a broken rule when the server is built', () => {
        assert.throws(
            () => imapkit({ smtpScript: { stage: 'data', code: 554, match: 'x' } as any }),
            /smtpScript: "match" only applies to the mail and rcpt stages/
        );
    });
});

describe('SmtpScript', () => {
    it('checks every field of a rule', () => {
        const script = new SmtpScript();
        assert.throws(() => script.add({ stage: 'rcpt', code: 451, extra: 1 } as any), /Unknown SMTP rule field extra/);
        assert.throws(() => script.add({ stage: 'rcpt', code: 451, message: 'two\r\nlines' }), /one line of text/);
        assert.throws(() => script.add({ stage: 'rcpt', code: 451, times: 0 }), /positive integer/);
        assert.throws(() => script.add({ stage: 'rcpt', code: 451, user: [5] as any }), /user name or pattern/);
        assert.throws(
            () =>
                script.add([
                    { stage: 'rcpt', code: 451 },
                    { stage: 'nope' as any, code: 451 }
                ]),
            /"stage" must be one of/
        );
        assert.deepStrictEqual(script.rules, [], 'a list with one bad rule adds none');
    });

    it('takes the first rule that matches, and a rule with times stops after it', () => {
        const script = new SmtpScript([
            { stage: 'rcpt', match: 'a@', code: 450, times: 2 },
            { stage: 'rcpt', code: 550 }
        ]);
        assert.strictEqual(script.check('rcpt', { address: 'A@example.com' })!.code, 450);
        assert.strictEqual(script.check('rcpt', { address: 'a@example.com' })!.code, 450);
        assert.strictEqual(script.check('rcpt', { address: 'a@example.com' })!.code, 550);
        assert.strictEqual(script.check('mail', { address: 'a@example.com' }), null);
        // a used up rule stays listed with its hits, as IMAP script rules do
        assert.deepStrictEqual(
            script.rules.map(rule => [rule.rule.code, rule.hits]),
            [
                [450, 2],
                [550, 1]
            ]
        );
    });
});
