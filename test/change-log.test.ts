// The change log (src/change-log.ts, the `changeLog` option): every change to the messages and mailboxes of an account
// in one sequence, whatever made it, with the EMAILID that a copy or a move keeps, the labels of a message (the
// mailboxes that hold its EMAILID), and the null answer for changes that were dropped. Read over the control API and
// REST, per account.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert';
import type { AddressInfo } from 'node:net';
import imapkit from '../src/server.js';
import type { IMAPServer } from '../src/server.js';
import { openSession } from './helpers/session.js';
import type { Session } from './helpers/session.js';

const run = (session: Session, line: string) => new Promise<string>(resolve => session.run(line, resolve as never));
const message = (n: number) => 'From: a@example.com\r\nMessage-ID: <m' + n + '@example.com>\r\nSubject: ' + n + '\r\n\r\nBody\r\n';

describe('Change log', () => {
    let server: IMAPServer | null = null;
    afterEach(async () => {
        await server?.stop();
        server = null;
    });

    const start = async (options: Record<string, unknown> = {}) => {
        server = imapkit(
            Object.assign(
                {
                    changeLog: true,
                    plugins: ['OBJECTID', 'MOVE', 'UIDPLUS'],
                    rest: { port: 0 },
                    users: { alice: { password: 'a' }, bob: { password: 'b' } },
                    userTemplate: undefined
                },
                options
            )
        );
        await server.start();
        return server;
    };
    const login = async (target: IMAPServer, user = 'alice', password = 'a') => {
        const client = await new Promise<Session>(resolve => openSession((target.address() as AddressInfo).port, resolve));
        assert.match(await run(client, `A1 LOGIN ${user} ${password}`), /A1 OK/);
        return client;
    };
    const changes = (target: IMAPServer, user: string, since = 0) => target.withStore(target.getStore(user), () => target.control.changes(since));
    const summary = (entries: any[] | null) =>
        (entries || []).map(entry =>
            [entry.type, entry.path, entry.oldPath, entry.uid, entry.flags && entry.flags.join(' ')].filter(v => v !== undefined && v !== '').join(' ')
        );

    it('records every message and mailbox change of an account in order, with the EMAILID a copy and a move keep', async () => {
        const target = await start();
        const client = await login(target);

        assert.match(await run(client, `A2 APPEND INBOX (\\Seen) {${message(1).length}}\r\n${message(1)}`), /A2 OK/);
        assert.match(await run(client, 'A3 CREATE Archive'), /A3 OK/);
        assert.match(await run(client, 'A4 SELECT INBOX'), /A4 OK/);
        assert.match(await run(client, 'A5 COPY 1 Archive'), /A5 OK/);
        assert.match(await run(client, 'A6 STORE 1 +FLAGS (\\Flagged)'), /A6 OK/);
        assert.match(await run(client, 'A7 MOVE 1 Archive'), /A7 OK/);
        assert.match(await run(client, 'A8 RENAME Archive Old'), /A8 OK/);
        target.withStore(target.getStore('alice'), () => target.control.addMessage('INBOX', { raw: message(2) }));

        const { current, changes: entries } = changes(target, 'alice');
        assert.deepStrictEqual(summary(entries), [
            'added INBOX 1 \\Seen',
            'mailboxCreated Archive',
            'added Archive 1 \\Seen',
            'flags INBOX 1 \\Seen \\Flagged',
            'added Archive 2 \\Seen \\Flagged',
            'removed INBOX 1',
            'mailboxRenamed Old Archive',
            'added INBOX 2'
        ]);
        assert.strictEqual(current, 8);
        assert.deepStrictEqual(
            entries!.map(entry => entry.id),
            [1, 2, 3, 4, 5, 6, 7, 8]
        );

        // the copy and the moved message are one message: one EMAILID in two mailboxes, its labels
        const emailId = entries![0].emailId as string;
        assert.match(emailId, /^M\d+$/);
        assert.strictEqual(entries![2].emailId, emailId);
        assert.strictEqual(entries![4].emailId, emailId);
        assert.strictEqual(entries![5].emailId, emailId);
        assert.notStrictEqual(entries![7].emailId, emailId);
        const labels = target.withStore(target.getStore('alice'), () => target.control.locateEmail(emailId));
        assert.deepStrictEqual(
            labels.map(({ path, uid }) => [path, uid]),
            [
                ['Old', 1],
                ['Old', 2]
            ]
        );

        // the copies after each change: a new message, a copy (a label added), the moved copy, the last INBOX copy gone
        assert.deepStrictEqual(
            entries!.map(entry => entry.copies),
            [1, undefined, 2, undefined, 3, 2, undefined, 1]
        );
        assert.deepStrictEqual(entries![3].previousFlags, ['\\Seen']);

        // after a change id: only the newer ones
        assert.deepStrictEqual(summary(changes(target, 'alice', 6).changes), ['mailboxRenamed Old Archive', 'added INBOX 2']);
        assert.deepStrictEqual(changes(target, 'alice', 8).changes, []);
        // the other account saw nothing
        assert.deepStrictEqual(changes(target, 'bob'), { current: 0, changes: [] });
    });

    it('answers null for changes that were dropped, and for an id it never gave', async () => {
        const target = await start({ changeLog: { max: 3 } });
        const client = await login(target);
        for (let n = 1; n <= 5; n++) {
            assert.match(await run(client, `A${n + 1} APPEND INBOX {${message(n).length}}\r\n${message(n)}`), /OK/);
        }
        const all = changes(target, 'alice');
        assert.strictEqual(all.current, 5);
        // entries 3 to 5 are kept, so the changes after 1 are not all known
        assert.strictEqual(all.changes, null);
        assert.strictEqual(changes(target, 'alice', 1).changes, null);
        assert.deepStrictEqual(
            changes(target, 'alice', 2).changes!.map(entry => entry.id),
            [3, 4, 5]
        );
        assert.strictEqual(changes(target, 'alice', 6).changes, null);
        assert.match(await run(client, 'A9 SELECT INBOX'), /OK/);
        assert.match(await run(client, 'A10 STORE 1:* +FLAGS (\\Deleted)'), /OK/);
        assert.match(await run(client, 'A11 EXPUNGE'), /OK/);
        assert.deepStrictEqual(
            changes(target, 'alice', 12).changes!.map(entry => entry.type),
            ['removed', 'removed', 'removed']
        );
    });

    it('is read per account over REST, and is off without the option', async () => {
        const target = await start();
        const client = await login(target, 'bob', 'b');
        assert.match(await run(client, `A2 APPEND INBOX {${message(1).length}}\r\n${message(1)}`), /OK/);
        const base = 'http://127.0.0.1:' + (target.restServer!.address() as AddressInfo).port;

        const read = (await (await fetch(base + '/v1/accounts/bob/changes?since=0')).json()) as any;
        assert.strictEqual(read.current, 1);
        assert.strictEqual(read.changes[0].type, 'added');
        const labels = (await (await fetch(base + '/v1/accounts/bob/emails/' + read.changes[0].emailId)).json()) as any[];
        assert.deepStrictEqual(
            labels.map(({ path }) => path),
            ['INBOX']
        );
        assert.strictEqual((await fetch(base + '/v1/accounts/bob/changes?since=x')).status, 400);
        assert.deepStrictEqual(((await (await fetch(base + '/v1/accounts/alice/changes')).json()) as any).current, 0);

        await target.stop();
        server = imapkit({ rest: { port: 0 } });
        await server.start();
        const off = await fetch('http://127.0.0.1:' + (server.restServer!.address() as AddressInfo).port + '/v1/changes');
        assert.strictEqual(off.status, 400);
    });
});
