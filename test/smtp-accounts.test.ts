// The SMTP listener with several accounts: a client logs in with the IMAP credentials and the message goes to the INBOX
// of that account. A server where every user is on one store keeps the open 5.x behavior

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert';
import type { AddressInfo } from 'node:net';
import imapkit from '../src/server.js';
import type { IMAPServer } from '../src/server.js';
import { smtpSession } from './helpers/smtp.js';

const plain = (user: string, password: string) => Buffer.from('\0' + user + '\0' + password).toString('base64');
const mail = (subject: string) => ['MAIL FROM:<a@example.com>', 'RCPT TO:<b@example.com>', 'DATA', 'Subject: ' + subject + '\r\n\r\nHello\r\n.'];

describe('SMTP with several accounts', () => {
    let server: IMAPServer;
    afterEach(() => server.stop());

    const start = async (options: Record<string, unknown>) => {
        server = imapkit(Object.assign({ smtp: { port: 0, host: '127.0.0.1' } }, options));
        await server.start();
        return (server.smtpServer!.server.address() as AddressInfo).port;
    };
    const subjects = (user: string) =>
        server.control
            .account(user)
            .listMessages('INBOX', { raw: true })
            .map((message: any) => (message.raw as Buffer).toString().split('\r\n')[0]);

    it('delivers to the account that logged in', async () => {
        const port = await start({ users: { alice: { password: 'a' }, bob: { password: 'b' }, carol: { password: 'c', store: 'alice' } } });
        const transcript = await smtpSession(port, ['EHLO client', 'STARTTLS', 'EHLO client', 'AUTH PLAIN ' + plain('bob', 'b'), ...mail('to bob'), 'QUIT']);
        assert.match(transcript, /^235 /m);
        await smtpSession(port, ['EHLO client', 'STARTTLS', 'EHLO client', 'AUTH PLAIN ' + plain('carol', 'c'), ...mail('to alice'), 'QUIT']);
        assert.deepStrictEqual(subjects('bob'), ['Subject: to bob']);
        assert.deepStrictEqual(subjects('alice'), ['Subject: to alice']);
    });

    it('needs a valid login before MAIL', async () => {
        const port = await start({ users: { alice: { password: 'a' }, bob: { password: 'b' } } });
        const anonymous = await smtpSession(port, ['EHLO client', ...mail('nobody').slice(0, 1), 'QUIT']);
        assert.match(anonymous, /^530 Authentication required/m);
        const wrong = await smtpSession(port, ['EHLO client', 'STARTTLS', 'EHLO client', 'AUTH PLAIN ' + plain('alice', 'wrong'), 'QUIT']);
        assert.match(wrong, /^535 /m);
        const unknown = await smtpSession(port, ['EHLO client', 'STARTTLS', 'EHLO client', 'AUTH PLAIN ' + plain('nobody', 'a'), 'QUIT']);
        assert.match(unknown, /^535 /m);
        assert.deepStrictEqual(subjects('alice'), []);
        assert.deepStrictEqual(subjects('bob'), []);
    });

    it('builds only the store it delivers to', async () => {
        const port = await start({ users: { alice: { password: 'a' }, bob: { password: 'b' } } });
        const events: string[] = [];
        server.on('append', mailbox => events.push(mailbox.store.user));
        await smtpSession(port, ['EHLO client', 'STARTTLS', 'EHLO client', 'AUTH PLAIN ' + plain('alice', 'a'), ...mail('one'), 'QUIT']);
        assert.deepStrictEqual(events, ['alice']);
        assert.strictEqual(server.stores.has('bob'), false);
    });

    it('stays open on a server with one store', async () => {
        const port = await start({});
        const transcript = await smtpSession(port, ['EHLO client', ...mail('open'), 'QUIT']);
        assert.match(transcript, /^250 /m);
        assert.deepStrictEqual(subjects('testuser'), ['Subject: open']);
        // any user name and password work there, like in ImapKit 5
        await smtpSession(port, ['EHLO client', 'STARTTLS', 'EHLO client', 'AUTH PLAIN ' + plain('who', 'ever'), ...mail('any login'), 'QUIT']);
        assert.deepStrictEqual(subjects('testuser'), ['Subject: open', 'Subject: any login']);
    });
});
