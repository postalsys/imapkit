// Users for load tests: generated users (userTemplate), users files (CSV and JSON), the connection limit of a user
// (maxConnections) and UIDVALIDITY values per account

import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import imapkit from '../src/server.js';
import { expandUserTemplate, parseUserPattern, parseUsers, uidvalidityOffset } from '../src/users.js';
import { loadUsersFile } from '../src/users-file.js';
import { seededRandom } from '../src/random.js';
import { setupServer } from './helpers/index.js';
import { useSessions } from './helpers/session.js';

describe('User templates', () => {
    it('makes users from patterns', () => {
        const users = expandUserTemplate({ count: 3, user: 'user{n}', password: 'pass{n}', accessToken: 'token{n}' });
        assert.deepStrictEqual(Object.keys(users), ['user1', 'user2', 'user3']);
        assert.deepStrictEqual({ ...users.user2 }, { password: 'pass2', xoauth2: { accessToken: 'token2' } });
        assert.deepStrictEqual(Object.keys(expandUserTemplate({ count: 2, user: 'u{n}-{n}', start: 0 })), ['u0-0', 'u1-1']);
        assert.deepStrictEqual(Object.keys(expandUserTemplate({ count: 0, user: 'u{n}' })), []);
    });

    it('refuses broken templates', () => {
        const fails = (template: any, pattern: RegExp) => assert.throws(() => expandUserTemplate(template), pattern);
        fails(null, /userTemplate must be/);
        fails({ count: 2, user: 'fixed' }, /must be a pattern with \{n\}/);
        fails({ count: -1, user: 'u{n}' }, /count must be a whole number/);
        fails({ count: 1.5, user: 'u{n}' }, /count must be a whole number/);
        fails({ count: 1e9, user: 'u{n}' }, /count must be a whole number/);
        fails({ count: 1, user: 'u{n}', start: -1 }, /start must be a whole number/);
        fails({ count: 1, user: 'u{n}', password: 5 }, /password must be a string pattern/);
    });

    it('reads the command line pattern', () => {
        assert.deepStrictEqual(parseUserPattern('5'), { count: 5, user: 'user{n}', password: 'pass{n}' });
        assert.deepStrictEqual(parseUserPattern(2, 'a{n}:b{n}:c{n}'), { count: 2, user: 'a{n}', password: 'b{n}', accessToken: 'c{n}' });
        assert.deepStrictEqual(parseUserPattern(2, 'a{n}'), { count: 2, user: 'a{n}' });
    });
});

describe('Users files', () => {
    it('reads CSV with a header, comments, quotes and access tokens', () => {
        const users = parseUsers('user,password,accessToken\r\n# a comment\r\n\r\nalice,secret\r\n"bob, jr","pa""ss",tok\r\ncarol\r\n', 'csv');
        assert.deepStrictEqual(Object.keys(users), ['alice', 'bob, jr', 'carol']);
        assert.deepStrictEqual({ ...users['bob, jr'] }, { password: 'pa"ss', xoauth2: { accessToken: 'tok' } });
        assert.deepStrictEqual({ ...users.carol }, {});
    });

    it('names the line of a broken CSV file', () => {
        assert.throws(() => parseUsers('alice,a\nalice,b\n', 'csv'), /Line 2: user "alice" is listed twice/);
        assert.throws(() => parseUsers('alice,a,b,c\n', 'csv'), /Line 1: expected user,password\[,accessToken\]/);
        assert.throws(() => parseUsers('ok,1\n"open,2\n', 'csv'), /Line 2: Unterminated quote/);
        assert.throws(() => parseUsers(',nameless\n', 'csv'), /Line 1: the user name is missing/);
    });

    it('reads JSON objects and arrays', () => {
        const object = parseUsers(JSON.stringify({ alice: { password: 'a', maxConnections: 2 }, bob: { password: 'b', store: 'alice' } }), 'json');
        assert.deepStrictEqual(object.bob, { password: 'b', store: 'alice' });
        const array = parseUsers(JSON.stringify([{ user: 'alice', password: 'a', accessToken: 't' }]), 'json');
        assert.deepStrictEqual(array.alice, { password: 'a', xoauth2: { accessToken: 't' } });
        assert.throws(() => parseUsers('[1]', 'json'), /Entry 1 must be/);
        assert.throws(() => parseUsers('"x"', 'json'), /holds an object of users or an array/);
        assert.throws(() => parseUsers(JSON.stringify([{ user: 'a' }, { user: 'a' }]), 'json'), /Entry 2: user "a" is listed twice/);
    });

    // property based: any names and passwords, written as CSV the way a spreadsheet does, read back the same
    it('reads back what a CSV writer wrote (random round trips)', () => {
        const random = seededRandom(Number(process.env.USERS_SEED) || 4242);
        const alphabet = 'abcXYZ019 ,"\'_-.@äõ';
        const word = (min: number) => {
            let text = '';
            const length = min + Math.floor(random() * 12);
            for (let i = 0; i < length; i++) {
                text += alphabet[Math.floor(random() * alphabet.length)];
            }
            return text.trim() || 'x';
        };
        const quote = (value: string) => (/[",]/.test(value) || random() < 0.3 ? '"' + value.replace(/"/g, '""') + '"' : value);
        for (let round = 0; round < 200; round++) {
            const expected: Record<string, { password?: string; token?: string }> = {};
            const lines: string[] = [];
            const count = 1 + Math.floor(random() * 8);
            for (let i = 0; i < count; i++) {
                const name = word(1) + i;
                const password = random() < 0.9 ? word(1) : '';
                const token = random() < 0.5 ? word(1) : '';
                expected[name] = { password, token };
                lines.push(
                    [name, password]
                        .concat(token ? token : [])
                        .map(quote)
                        .join(',')
                );
            }
            const users = parseUsers(lines.join(random() < 0.5 ? '\n' : '\r\n'), 'csv');
            assert.deepStrictEqual(Object.keys(users), Object.keys(expected), 'round ' + round + ': ' + lines.join(' | '));
            for (const name of Object.keys(expected)) {
                assert.strictEqual(users[name].password, expected[name].password || undefined, name);
                assert.strictEqual(users[name].xoauth2 && users[name].xoauth2.accessToken, expected[name].token || undefined, name);
            }
        }
    });

    it('loads files by extension and names the file in errors', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'imapkit-users-'));
        try {
            fs.writeFileSync(path.join(dir, 'a.csv'), 'alice,a\n');
            fs.writeFileSync(path.join(dir, 'b.JSON'), '{"bob":{"password":"b"}}');
            fs.writeFileSync(path.join(dir, 'broken.json'), '{');
            assert.deepStrictEqual({ ...loadUsersFile(path.join(dir, 'a.csv')) }, { alice: { password: 'a' } });
            assert.deepStrictEqual({ ...loadUsersFile(path.join(dir, 'b.JSON')) }, { bob: { password: 'b' } });
            assert.throws(() => loadUsersFile(path.join(dir, 'broken.json')), /Users file .*broken\.json: /);
            assert.throws(() => loadUsersFile(path.join(dir, 'missing.csv')), /Users file .*missing\.csv: ENOENT/);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('Generated users on the server', () => {
    const ctx = setupServer(() => ({
        userTemplate: { count: 1000, user: 'user{n}', password: 'pass{n}' },
        users: { user7: { password: 'own' } },
        storage: { INBOX: { messages: ['Subject: hi\r\n\r\nhi\r\n'] } }
    }));

    it('logs in any generated user, users of the users option win', (t, done) => {
        ctx.run(['A1 LOGIN user1000 pass1000', 'A2 SELECT INBOX', 'A3 LOGOUT'], resp => {
            resp = resp.toString();
            assert.match(resp, /^A1 OK/m);
            assert.match(resp, /^\* 1 EXISTS\r$/m);
            assert.strictEqual(Object.keys(ctx.server.users).length, 1000);
            assert.strictEqual(ctx.server.users.user7.password, 'own');
            // only the store that was used is built
            assert.deepStrictEqual([...ctx.server.stores.keys()], ['user1000']);
            ctx.run(['A1 LOGIN user7 pass7', 'A2 LOGIN user1001 pass1001', 'A3 LOGOUT'], resp2 => {
                assert.match(resp2.toString(), /^A1 NO \[AUTHENTICATIONFAILED\]/m);
                assert.match(resp2.toString(), /^A2 NO \[AUTHENTICATIONFAILED\]/m);
                done();
            });
        });
    });

    it('has no default user with a template', () => {
        assert.strictEqual(ctx.server.getUser('testuser'), false);
        assert.deepStrictEqual(Object.keys(imapkit({ userTemplate: { count: 0, user: 'u{n}' } }).users), []);
    });
});

describe('Connection limit', () => {
    const ctx = setupServer(() => ({
        plugins: ['AUTH-PLAIN', 'SASL-IR'],
        maxConnections: 2,
        users: { alice: { password: 'a' }, bob: { password: 'b', maxConnections: 1 }, carol: { password: 'c', store: 'alice' } }
    }));
    const open = useSessions(ctx);
    const login = (session: Awaited<ReturnType<typeof open>>, user: string, password: string) => session.cmd('LOGIN ' + user + ' ' + password);

    it('refuses a login over the limit with NO [LIMIT] and counts per user', async () => {
        await open(undefined, false, ['alice', 'a']);
        await open(undefined, false, ['alice', 'a']);
        // carol shares the store of alice but has a limit of her own
        await open(undefined, false, ['carol', 'c']);
        const third = await open(undefined, false, null);
        assert.match(await login(third, 'alice', 'a'), /^T\d+ NO \[LIMIT\] Too many simultaneous connections/m);
        // the session stays in the Not Authenticated state, a login as another user works
        assert.match(await third.cmd('SELECT INBOX'), /^T\d+ BAD/m);
        assert.match(await login(third, 'carol', 'c'), /^T\d+ OK/m);
    });

    it('frees a slot when a session logs out', async () => {
        const first = await open(undefined, false, ['bob', 'b']);
        const next = await open(undefined, false, null);
        assert.match(await login(next, 'bob', 'b'), /^T\d+ NO \[LIMIT\]/m);
        await first.cmd('LOGOUT');
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.match(await login(next, 'bob', 'b'), /^T\d+ OK/m);
    });

    it('applies to AUTHENTICATE too', async () => {
        await open(undefined, false, ['bob', 'b']);
        const plain = Buffer.from('\0bob\0b').toString('base64');
        const session = await open(undefined, false, null);
        assert.match(await session.cmd('AUTHENTICATE PLAIN ' + plain), /^T\d+ NO \[LIMIT\]/m);
    });

    it('refuses invalid limits', () => {
        assert.throws(() => imapkit({ maxConnections: 0 }), /maxConnections must be a positive whole number/);
        assert.throws(() => imapkit({ users: { a: { maxConnections: 'x' as any } } }), /users\["a"\]\.maxConnections must be/);
    });
});

describe('UIDVALIDITY per account', () => {
    const storage = () => ({ INBOX: { uidvalidity: 100 }, '': { folders: { Sent: {} } } });

    it('gives every account other values, the same ones on every run', () => {
        const server = imapkit({ uidvalidity: 'perAccount', users: { alice: {}, bob: {} }, storage: storage() });
        const alice = server.getStore('alice').folderCache;
        const bob = server.getStore('bob').folderCache;
        assert.strictEqual(alice.INBOX.uidvalidity, 100 + uidvalidityOffset('alice'));
        assert.notStrictEqual(alice.INBOX.uidvalidity, bob.INBOX.uidvalidity);
        assert.notStrictEqual(alice.Sent.uidvalidity, bob.Sent.uidvalidity);
        const again = imapkit({ uidvalidity: 'perAccount', users: { alice: {} }, storage: storage() });
        assert.strictEqual(again.getStore('alice').folderCache.INBOX.uidvalidity, alice.INBOX.uidvalidity);
        // a new mailbox continues above the highest value of the account
        const created = server.withStore(server.getStore('alice'), () => server.createMailbox('New'));
        assert.ok(created.uidvalidity > Math.max(alice.INBOX.uidvalidity, alice.Sent.uidvalidity));
    });

    it('keeps the values of the storage by default and stays a 32-bit nz-number', () => {
        const server = imapkit({ users: { alice: {}, bob: {} }, storage: storage() });
        assert.strictEqual(server.getStore('alice').folderCache.INBOX.uidvalidity, 100);
        assert.strictEqual(server.getStore('bob').folderCache.INBOX.uidvalidity, 100);
        for (const name of ['', 'a', 'user1', 'user999999', 'ü']) {
            const offset = uidvalidityOffset(name);
            assert.ok(offset >= 1 && offset <= 999999999, name);
        }
        const high = imapkit({ uidvalidity: 'perAccount', users: { alice: {} }, storage: { INBOX: { uidvalidity: 0xfffffffe } } });
        const value = high.getStore('alice').folderCache.INBOX.uidvalidity;
        assert.ok(value >= 1 && value <= 0xfffffffe, String(value));
        assert.throws(() => imapkit({ uidvalidity: 'random' as any }), /uidvalidity must be "perAccount" or "same"/);
    });
});
