// Several accounts on one server: every user has a mail store of its own, built on first use, unless `users[name].store`
// puts it on the store of another user (a shared group). Changes in one store never reach the sessions or the mailboxes of
// another one.

import { describe, it } from 'node:test';
import assert from 'node:assert';
import imapkit from '../src/server.js';
import { setupServer } from './helpers/index.js';
import { useSessions } from './helpers/session.js';

const message = (n: number) => 'From: sender@example.com\r\nSubject: message ' + n + '\r\n\r\nBody ' + n + '\r\n';

const ALICE: [string, string] = ['alice', 'a'];
const BOB: [string, string] = ['bob', 'b'];
const CAROL: [string, string] = ['carol', 'c'];

function users() {
    return {
        alice: { password: 'a' },
        bob: { password: 'b' },
        // carol shares the store of alice
        carol: { password: 'c', store: 'alice' }
    };
}

function storage() {
    return {
        INBOX: { messages: [1, 2].map(n => ({ raw: message(n), uid: n })) },
        '': { folders: { Archive: {} } }
    };
}

const throwsCode = (fn: () => unknown, code: string) => assert.throws(fn, (err: any) => err.code === code);

describe('Accounts', () => {
    const ctx = setupServer(() => ({ plugins: ['IDLE', 'NOTIFY', 'UIDPLUS', 'LITERAL+'], users: users(), storage: storage() }));
    const open = useSessions(ctx);

    it('gives every user a copy of the storage option, built on first use', async () => {
        assert.strictEqual(ctx.server.stores.size, 0);
        assert.deepStrictEqual(
            ctx.server.control.listAccounts().map((account: any) => [account.user, account.built]),
            [
                ['alice', false],
                ['bob', false]
            ]
        );
        const alice = await open('INBOX', false, ALICE);
        assert.deepStrictEqual([...ctx.server.stores.keys()], ['alice']);
        await alice.cmd('CREATE Projects');
        await alice.cmd('STORE 1 +FLAGS (\\Seen)');
        const bob = await open('INBOX', false, BOB);
        assert.match(await bob.cmd('LIST "" *'), /^\* LIST \(\\HasNoChildren\) "\/" "Archive"\r$/m);
        assert.doesNotMatch(await bob.cmd('LIST "" *'), /Projects/);
        assert.match(await bob.cmd('FETCH 1 FLAGS'), /^\* 1 FETCH \(FLAGS \(\)\)\r$/m);
        assert.strictEqual(ctx.server.getStore('alice').folderCache.Projects.path, 'Projects');
        assert.strictEqual(ctx.server.getStore('bob').folderCache.Projects, undefined);
    });

    it('keeps notifications in the store of the change', async () => {
        const alice = await open('INBOX', false, ALICE);
        const bob = await open('INBOX', false, BOB);
        const carol = await open('INBOX', false, CAROL);
        await alice.cmd('APPEND INBOX {' + message(3).length + '+}\r\n' + message(3));
        await alice.cmd('STORE 1 +FLAGS (\\Flagged)');
        // carol shares the store of alice and hears about both changes
        const carolOutput = await carol.cmd('NOOP');
        assert.match(carolOutput, /^\* 3 EXISTS\r$/m);
        assert.match(carolOutput, /^\* 1 FETCH \(UID 1 FLAGS \(\\Flagged\)\)\r$/m);
        const bobOutput = await bob.cmd('NOOP');
        assert.doesNotMatch(bobOutput, /EXISTS|FETCH/);
        assert.strictEqual(ctx.server.getStore('bob').folderCache.INBOX.messages.length, 2);
    });

    it('sends IDLE updates only to sessions of the same store', async () => {
        const alice = await open('INBOX', false, ALICE);
        const bob = await open('INBOX', false, BOB);
        const waitFor = (pattern: RegExp) => new Promise<string>(resolve => bob.session.expect(pattern, resolve));
        bob.session.raw('I1 IDLE\r\n');
        await waitFor(/^\+ /m);
        await alice.cmd('APPEND INBOX {' + message(4).length + '+}\r\n' + message(4));
        await new Promise(resolve => setTimeout(resolve, 30));
        bob.session.raw('DONE\r\n');
        assert.doesNotMatch(await waitFor(/^I1 OK/m), /EXISTS/);
    });

    it('keeps NOTIFY events in the store of the change', async () => {
        const alice = await open(undefined, false, ALICE);
        const bob = await open(undefined, false, BOB);
        assert.match(await bob.cmd('NOTIFY SET (personal (MessageNew MessageExpunge MailboxName))'), /^T\d+ OK/m);
        assert.match(await alice.cmd('NOTIFY SET (personal (MessageNew MessageExpunge MailboxName))'), /^T\d+ OK/m);
        await alice.cmd('CREATE Fresh');
        await alice.cmd('APPEND Archive {' + message(5).length + '+}\r\n' + message(5));
        const bobOutput = await bob.cmd('NOOP');
        assert.doesNotMatch(bobOutput, /Fresh|Archive/);
    });

    it('lets sessions leave their store', async () => {
        const alice = await open(undefined, false, ALICE);
        const store = ctx.server.getStore('alice');
        assert.strictEqual(store.sessions.size, 1);
        assert.deepStrictEqual(
            ctx.server.control.sessions().map((session: any) => [session.user, session.store]),
            [['alice', 'alice']]
        );
        await alice.cmd('LOGOUT');
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.strictEqual(store.sessions.size, 0);
    });

    it('needs a scope for mailbox operations of the control API', () => {
        assert.throws(() => ctx.server.control.listMailboxes(), /No mail store in scope/);
        assert.throws(() => ctx.server.getMailbox('INBOX'), /No mail store in scope/);
        const alice = ctx.server.control.account('alice');
        alice.createMailbox('Reports');
        assert.deepStrictEqual(
            alice.listMailboxes().map((mailbox: any) => mailbox.path),
            ['Archive', 'INBOX', 'Reports']
        );
        // carol is in the group of alice
        assert.ok(ctx.server.control.account('carol').getMailbox('Reports'));
        throwsCode(() => ctx.server.control.account('bob').getMailbox('Reports'), 'NONEXISTENT');
        throwsCode(() => ctx.server.control.account('nobody'), 'NONEXISTENT');
        assert.strictEqual(ctx.server.withStore(ctx.server.getStore('bob'), () => ctx.server.getMailbox('INBOX'))!.messages.length, 2);
    });

    it('delivers control API changes to the sessions of the store', async () => {
        const alice = await open('INBOX', false, ALICE);
        const bob = await open('INBOX', false, BOB);
        ctx.server.control.account('bob').addMessage('INBOX', { raw: message(9) });
        assert.match(await bob.cmd('NOOP'), /^\* 3 EXISTS\r$/m);
        assert.doesNotMatch(await alice.cmd('NOOP'), /EXISTS/);
    });

    it('takes users and groups at runtime', async () => {
        const control = ctx.server.control;
        control.addUser('dave', { password: 'd', store: 'bob' });
        assert.deepStrictEqual(
            control.listUsers().find((user: any) => user.name === 'dave'),
            { name: 'dave', xoauth2: false, store: 'bob' }
        );
        control.account('bob').createMailbox('Shared');
        const dave = await open(undefined, false, ['dave', 'd']);
        assert.match(await dave.cmd('LIST "" Shared'), /^\* LIST .* "Shared"\r$/m);
        // bob owns the store of dave
        throwsCode(() => control.deleteUser('bob'), 'CANNOT');
        throwsCode(() => control.updateUser('bob', { store: 'alice' }), 'CANNOT');
        throwsCode(() => control.addUser('erin', { password: 'e', store: 'carol' }), 'INVALID');
        throwsCode(() => control.addUser('erin', { password: 'e', store: 'nobody' }), 'INVALID');
        // dave gets a store of its own from the next login on
        control.updateUser('dave', { store: null });
        const again = await open(undefined, false, ['dave', 'd']);
        assert.doesNotMatch(await again.cmd('LIST "" Shared'), /Shared/);
        control.deleteUser('dave');
        assert.strictEqual(ctx.server.stores.has('dave'), false);
    });
});

describe('Accounts options', () => {
    it('builds the only store right away', () => {
        const server = imapkit({ storage: storage() });
        assert.deepStrictEqual([...server.stores.keys()], ['testuser']);
        assert.strictEqual(server.store, server.getStore('testuser'));
        assert.strictEqual(server.getMailbox('INBOX')!.messages.length, 2);
        assert.throws(
            () =>
                imapkit({
                    storage: {
                        INBOX: {
                            messages: [
                                { raw: 'a', uid: 1 },
                                { raw: 'b', uid: 1 }
                            ]
                        }
                    }
                }),
            /Duplicate UID/
        );
    });

    it('treats a group of all users like a single store', () => {
        const server = imapkit({ users: { alice: { password: 'a' }, carol: { password: 'c', store: 'alice' } } });
        assert.strictEqual(server.soleOwner(), 'alice');
        assert.strictEqual(server.store.user, 'alice');
        assert.ok(server.control.listMailboxes().length);
    });

    it('takes the storage of a user', () => {
        const server = imapkit({
            storage: storage(),
            users: { alice: { password: 'a', storage: { INBOX: { messages: [message(7)] }, '': { folders: { Own: {} } } } }, bob: { password: 'b' } }
        });
        assert.deepStrictEqual(Object.keys(server.getStore('alice').folderCache).sort(), ['INBOX', 'Own']);
        assert.deepStrictEqual(Object.keys(server.getStore('bob').folderCache).sort(), ['Archive', 'INBOX']);
    });

    it('refuses broken store settings', () => {
        const build = (users: any) => () => imapkit({ users });
        assert.throws(build({ alice: { password: 'a', store: 'nobody' } }), /store must name another user/);
        assert.throws(build({ alice: { store: 'bob' }, bob: { store: 'carol' }, carol: {} }), /on the store of another user itself/);
        assert.throws(build({ alice: {}, bob: { store: 'alice', storage: {} } }), /can not have both store and storage/);
        assert.throws(build({ alice: { storage: { INBOX: { mesages: [] } } } }), /users\["alice"\]\.storage/);
        assert.throws(build({ alice: null }), /must be an object/);
        // a user on its own store is a user without the setting
        assert.strictEqual(imapkit({ users: { alice: { store: 'alice' } } }).users.alice.store, undefined);
    });

    it('drops the stores on reset', async () => {
        const server = imapkit({ users: users(), storage: storage() });
        server.control.account('alice').createMailbox('Temp');
        server.control.reset();
        assert.strictEqual(server.stores.size, 0);
        assert.throws(
            () => server.control.account('alice').getMailbox('Temp'),
            (err: any) => err.code === 'NONEXISTENT'
        );
    });

    it('keeps copies of the storage apart', () => {
        const server = imapkit({ users: users(), storage: storage() });
        const a = server.getStore('alice');
        const b = server.getStore('bob');
        assert.notStrictEqual(a.folderCache.INBOX, b.folderCache.INBOX);
        assert.notStrictEqual(a.folderCache.INBOX.messages[0], b.folderCache.INBOX.messages[0]);
        // the message source is shared, it is never changed in place
        assert.strictEqual(a.folderCache.INBOX.messages[0].raw, b.folderCache.INBOX.messages[0].raw);
        // the subscriptions belong to the store of the mailbox, whatever store is in scope
        server.withStore(b, () => {
            a.folderCache.Archive.subscribed = false;
        });
        assert.strictEqual(a.subscriptions.has('Archive'), false);
        assert.strictEqual(b.subscriptions.has('Archive'), true);
    });
});

describe('Plugin data per account', () => {
    const ctx = setupServer(() => ({
        plugins: ['METADATA', 'ENABLE', 'OBJECTID', 'QUOTA', 'ACL', 'X-GM-EXT-1', 'LITERAL+'],
        users: { alice: { password: 'a', quota: { MESSAGE: 3 } }, bob: { password: 'b' }, carol: { password: 'c', store: 'alice' } },
        storage: { INBOX: { MAILBOXID: 'Fsame', messages: [{ raw: 'Message-ID: <secret@example.com>\r\n\r\nhi\r\n', uid: 1 }] } },
        quota: { MESSAGE: 10 },
        metadata: { '/shared/comment': 'server wide' }
    }));
    const open = useSessions(ctx);

    it('keeps /private server annotations per account and /shared ones for everybody', async () => {
        const alice = await open(undefined, false, ALICE);
        const bob = await open(undefined, false, BOB);
        await bob.cmd('ENABLE METADATA');
        assert.match(await alice.cmd('SETMETADATA "" (/private/comment "alice secret")'), /^T\d+ OK/m);
        assert.match(await bob.cmd('GETMETADATA "" /private/comment'), /^\* METADATA "" \(\/private\/comment NIL\)\r$/m);
        assert.match(await bob.cmd('SETMETADATA "" (/private/comment "bob")'), /^T\d+ OK/m);
        assert.match(await alice.cmd('GETMETADATA "" /private/comment'), /"alice secret"/);
        // a shared server entry is the same for every account, and its change reaches the sessions of every account
        assert.match(await bob.cmd('GETMETADATA "" /shared/comment'), /"server wide"/);
        assert.match(await alice.cmd('SETMETADATA "" (/shared/comment "changed")'), /^T\d+ OK/m);
        const output = await bob.cmd('GETMETADATA "" /shared/comment');
        assert.match(output, /^\* METADATA "" \/shared\/comment\r$/m);
        assert.match(output, /"changed"/);
    });

    it('keeps object ids, threads and counters per account', async () => {
        // the same MAILBOXID in the storage of every account is no conflict
        const alice = await open('INBOX', false, ALICE);
        const bob = await open('INBOX', false, BOB);
        assert.match(await alice.cmd('STATUS INBOX (MAILBOXID)'), /\(Fsame\)/);
        assert.match(await bob.cmd('STATUS INBOX (MAILBOXID)'), /\(Fsame\)/);
        // alice gets threads T2 and T3, a reply in bob's account to her T3 message starts bob's own T2
        const other = 'Message-ID: <other@example.com>\r\n\r\nother\r\n';
        const target = 'Message-ID: <alice-only@example.com>\r\n\r\nsecret\r\n';
        await alice.cmd('APPEND INBOX {' + other.length + '+}\r\n' + other);
        await alice.cmd('APPEND INBOX {' + target.length + '+}\r\n' + target);
        assert.match(await alice.cmd('FETCH 3 THREADID'), /THREADID \(T3\)/);
        const reply = 'References: <alice-only@example.com>\r\n\r\nprobe\r\n';
        await bob.cmd('APPEND INBOX {' + reply.length + '+}\r\n' + reply);
        assert.match(await bob.cmd('FETCH 2 THREADID'), /THREADID \(T2\)/);
        const ids = (session: string) => session.match(/X-GM-MSGID (\d+)/)![1];
        assert.strictEqual(ids(await alice.cmd('FETCH 1 X-GM-MSGID')), ids(await bob.cmd('FETCH 1 X-GM-MSGID')));
    });

    it('keeps quota limits per account', async () => {
        const alice = await open(undefined, false, ALICE);
        const bob = await open(undefined, false, BOB);
        assert.match(await alice.cmd('GETQUOTAROOT INBOX'), /^\* QUOTA "User quota" \(MESSAGE 1 3\)\r$/m);
        assert.match(await bob.cmd('GETQUOTAROOT INBOX'), /^\* QUOTA "User quota" \(MESSAGE 1 10\)\r$/m);
        assert.match(await bob.cmd('SETQUOTA "User quota" (MESSAGE 5)'), /^T\d+ OK/m);
        assert.match(await alice.cmd('GETQUOTA "User quota"'), /\(MESSAGE 1 3\)/);
        assert.throws(() => imapkit({ plugins: ['QUOTA'], users: { alice: { quota: { MESSAGE: -1 } } } }), /users\["alice"\]\.quota/);
    });

    it('makes the owner of a store the ACL owner', async () => {
        const alice = await open(undefined, false, ALICE);
        const bob = await open(undefined, false, BOB);
        const carol = await open(undefined, false, CAROL);
        assert.match(await alice.cmd('MYRIGHTS INBOX'), /^\* MYRIGHTS INBOX lrswipkxteacd\r$/m);
        assert.match(await bob.cmd('MYRIGHTS INBOX'), /^\* MYRIGHTS INBOX lrswipkxteacd\r$/m);
        // carol shares the store of alice, without an ACL entry she has no rights there
        assert.match(await carol.cmd('MYRIGHTS INBOX'), /^T\d+ NO/m);
        assert.match(await alice.cmd('SETACL INBOX carol lr'), /^T\d+ OK/m);
        assert.match(await carol.cmd('MYRIGHTS INBOX'), /^\* MYRIGHTS INBOX lr\r$/m);
        assert.match(await alice.cmd('GETACL INBOX'), /^\* ACL INBOX alice lrswipkxteacd carol lr\r$/m);
    });
});

describe('Account management', () => {
    const ctx = setupServer(() => ({ plugins: ['IDLE', 'LITERAL+'], users: users(), storage: storage() }));
    const open = useSessions(ctx);
    const closed = (session: any) => new Promise<string>(resolve => session.session.whenClosed(resolve));

    it('renames a user with its store and its group', async () => {
        const control = ctx.server.control;
        control.account('alice').createMailbox('Kept');
        const store = ctx.server.getStore('alice');
        const alice = await open('INBOX', false, ALICE);
        const carol = await open('INBOX', false, CAROL);
        const bob = await open('INBOX', false, BOB);
        const aliceClosed = closed(alice);
        assert.deepStrictEqual(control.renameUser('alice', 'alicia'), { name: 'alicia', sessions: 1 });
        assert.match(await aliceClosed, /^\* BYE \S* ?User was renamed\r$/m);
        // the store moved to the new name, carol follows it and stays logged in, bob is untouched
        assert.strictEqual(ctx.server.getStore('alicia'), store);
        assert.strictEqual(store.user, 'alicia');
        assert.strictEqual(ctx.server.stores.has('alice'), false);
        assert.strictEqual(ctx.server.users.carol.store, 'alicia');
        assert.match(await carol.cmd('NOOP'), /^T\d+ OK/m);
        assert.match(await bob.cmd('NOOP'), /^T\d+ OK/m);
        assert.deepStrictEqual(
            control.listAccounts().map(account => [account.user, account.members]),
            [
                ['alicia', ['carol']],
                ['bob', []]
            ]
        );
        const again = await open(undefined, false, ['alicia', 'a']);
        assert.match(await again.cmd('LIST "" Kept'), /^\* LIST .* "?Kept"?\r$/m);
        const old = await open(undefined, false, null);
        assert.match(await old.cmd('LOGIN alice a'), /^T\d+ NO/m);
    });

    it('keeps the sessions of a renamed user on request', async () => {
        const bob = await open('INBOX', false, BOB);
        assert.deepStrictEqual(ctx.server.control.renameUser('bob', 'robert', { disconnect: false }), { name: 'robert', sessions: 0 });
        assert.match(await bob.cmd('NOOP'), /^T\d+ OK/m);
        assert.deepStrictEqual(
            ctx.server.control.sessions().map(session => [session.user, session.store]),
            [['robert', 'robert']]
        );
    });

    it('refuses invalid renames', () => {
        const control = ctx.server.control;
        throwsCode(() => control.renameUser('nobody', 'x'), 'NONEXISTENT');
        throwsCode(() => control.renameUser('alice', 'bob'), 'ALREADYEXISTS');
        throwsCode(() => control.renameUser('alice', 'alice'), 'ALREADYEXISTS');
        throwsCode(() => control.renameUser('alice', ''), 'INVALID');
        throwsCode(() => control.renameUser('alice', 5 as unknown as string), 'INVALID');
        assert.ok(ctx.server.users.alice);
    });

    it('renames a member of a group and a user without a built store', () => {
        const control = ctx.server.control;
        control.renameUser('carol', 'caroline');
        assert.strictEqual(ctx.server.users.caroline.store, 'alice');
        control.renameUser('bob', 'robert');
        assert.strictEqual(ctx.server.stores.size, 0);
        assert.deepStrictEqual(
            control.listAccounts().map(account => [account.user, account.members, account.built]),
            [
                ['alice', ['caroline'], false],
                ['robert', [], false]
            ]
        );
    });

    it('adds a user with mailboxes of its own', async () => {
        const control = ctx.server.control;
        control.addUser('dave', { password: 'd', storage: { INBOX: { messages: [message(1), message(2), message(3)] }, '': { folders: { Own: {} } } } });
        assert.strictEqual(ctx.server.stores.has('dave'), false);
        const dave = await open('INBOX', false, ['dave', 'd']);
        assert.match(await dave.cmd('LIST "" *'), /^\* LIST .* "?Own"?\r$/m);
        assert.match(await dave.cmd('STATUS INBOX (MESSAGES)'), /\(MESSAGES 3\)/);
        // the others keep the storage option
        assert.deepStrictEqual(Object.keys(ctx.server.getStore('bob').folderCache).sort(), ['Archive', 'INBOX']);
        throwsCode(() => control.addUser('erin', { password: 'e', storage: { INBOX: { mesages: [] } } as any }), 'INVALID');
        assert.throws(
            () => control.addUser('erin', { storage: { INBOX: { mesages: [] } } as any }),
            /storage: Invalid storage at "INBOX": unknown key "mesages"/
        );
        throwsCode(() => control.addUser('erin', { password: 'e', store: 'bob', storage: {} }), 'INVALID');
        assert.strictEqual(ctx.server.users.erin, undefined);
    });

    it('counts the messages of built stores', async () => {
        const control = ctx.server.control;
        const counts = () => control.listAccounts().map(account => [account.user, account.built, account.messages]);
        assert.deepStrictEqual(counts(), [
            ['alice', false, null],
            ['bob', false, null]
        ]);
        // listing builds nothing
        assert.strictEqual(ctx.server.stores.size, 0);
        control.account('alice').addMessage('Archive', { raw: message(5) });
        assert.deepStrictEqual(counts(), [
            ['alice', true, 3],
            ['bob', false, null]
        ]);
    });

    it('deletes many users at once', async () => {
        const control = ctx.server.control;
        control.addUser('dave', { password: 'd' });
        const alice = await open('INBOX', false, ALICE);
        const carol = await open('INBOX', false, CAROL);
        const bob = await open('INBOX', false, BOB);
        const dave = await open(undefined, false, ['dave', 'd']);
        // alice owns the store of carol, who stays
        throwsCode(() => control.deleteUsers(['alice', 'bob']), 'CANNOT');
        throwsCode(() => control.deleteUsers(['bob', 'nobody']), 'NONEXISTENT');
        throwsCode(() => control.deleteUsers('bob' as unknown as string[]), 'INVALID');
        assert.ok(ctx.server.users.bob);
        const aliceClosed = closed(alice);
        const carolClosed = closed(carol);
        assert.deepStrictEqual(control.deleteUsers(['alice', 'carol', 'alice']), { deleted: ['alice', 'carol'], sessions: 2 });
        assert.match(await aliceClosed, /^\* BYE .*User was deleted\r$/m);
        assert.match(await carolClosed, /^\* BYE .*User was deleted\r$/m);
        assert.strictEqual(ctx.server.stores.has('alice'), false);
        assert.match(await bob.cmd('NOOP'), /^T\d+ OK/m);
        assert.deepStrictEqual(control.deleteUsers(['bob', 'dave'], { disconnect: false }), { deleted: ['bob', 'dave'], sessions: 0 });
        assert.match(await dave.cmd('NOOP'), /^T\d+ OK/m);
        assert.deepStrictEqual(Object.keys(ctx.server.users), []);
        assert.deepStrictEqual(control.deleteUsers([]), { deleted: [], sessions: 0 });
    });

    it('deletes 10,000 users in linear time', async () => {
        const control = ctx.server.control;
        const names: string[] = [];
        for (let i = 0; i < 10000; i++) {
            const name = 'user' + i;
            // every tenth user is on the store of the user before it, deleted in the same call
            control.addUser(name, i % 10 === 9 ? { password: 'p', store: 'user' + (i - 1) } : { password: 'p' });
            names.push(name);
        }
        control.account('user0').createMailbox('Built');
        const sessions = await Promise.all([0, 9, 500].map(i => open('INBOX', false, ['user' + i, 'p'])));
        const done = sessions.map(closed);
        // a naive implementation scans every user for each deleted one, this one lists the users once
        let scans = 0;
        const users = ctx.server.users;
        ctx.server.users = new Proxy(users, {
            ownKeys: target => {
                scans++;
                return Reflect.ownKeys(target);
            }
        });
        const started = performance.now();
        const result = control.deleteUsers(names);
        const elapsed = performance.now() - started;
        ctx.server.users = users;
        assert.strictEqual(result.deleted.length, 10000);
        assert.strictEqual(result.sessions, 3);
        assert.ok(scans <= 1, 'users listed ' + scans + ' times');
        assert.ok(elapsed < 2000, 'took ' + elapsed + ' ms');
        assert.strictEqual(ctx.server.stores.has('user0'), false);
        await Promise.all(done);
        assert.deepStrictEqual(Object.keys(users).sort(), ['alice', 'bob', 'carol']);
    });
});
