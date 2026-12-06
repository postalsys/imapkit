// Account isolation matrix: for every built-in plugin on its own, and for all of them together, one account (alice)
// runs a scenario that changes everything a plugin can change (mailboxes, messages, flags, subscriptions,
// annotations, quota, ACL, labels) while another account (bob) waits in IDLE with NOTIFY and every extension it can
// enable. Bob must not hear of any of it, and his mail store must stay as it was. Commands that a configuration does
// not support simply fail, the point is what reaches the other account.

import { describe, it } from 'node:test';
import assert from 'node:assert';
import imapkit from '../src/server.js';
import type { IMAPServer } from '../src/server.js';
import { plugins as registry } from '../src/plugins/index.js';
import { openSession } from './helpers/session.js';
import type { Session } from './helpers/session.js';
import type { AddressInfo } from 'node:net';

const message = (n: number) => 'From: sender@example.com\r\nMessage-ID: <m' + n + '@example.com>\r\nSubject: message ' + n + '\r\n\r\nBody ' + n + '\r\n';

const storage = () => ({
    INBOX: { messages: [1, 2, 3].map(n => ({ raw: message(n), uid: n })) },
    '': { folders: { Archive: { messages: [{ raw: message(10), uid: 1 }] } } }
});

// plaintext logins are refused with LOGINDISABLED, the scenario logs in over plaintext
const SKIPPED = new Set(['logindisabled']);

const CONFIGS: [string, string[]][] = Object.keys(registry)
    .filter(name => !SKIPPED.has(name))
    .map(name => [name, [name.toUpperCase()]] as [string, string[]]);
CONFIGS.push([
    'all together',
    Object.keys(registry)
        .filter(name => !SKIPPED.has(name) && !['literalminus', 'metadata-server', 'savelimit', 'xoauth2'].includes(name))
        .map(name => name.toUpperCase())
]);

const ALICE_SCENARIO = [
    'ENABLE CONDSTORE QRESYNC METADATA UTF8=ACCEPT',
    'CREATE Projects',
    'SUBSCRIBE Projects',
    'UNSUBSCRIBE Archive',
    'APPEND INBOX (\\Flagged) {' + message(4).length + '}\r\n' + message(4),
    'APPEND Archive {' + message(5).length + '}\r\n' + message(5),
    'SELECT INBOX',
    'STORE 1:* +FLAGS (\\Seen)',
    'STORE 1 +X-GM-LABELS (Work)',
    'COPY 1 Projects',
    'MOVE 2 Projects',
    'STORE 3 +FLAGS (\\Deleted)',
    'EXPUNGE',
    'SETMETADATA INBOX (/private/comment "alice" /shared/comment "alice")',
    'SETMETADATA "" (/private/comment "alice")',
    'SETQUOTA "User quota" (MESSAGE 50)',
    'SETACL INBOX bob lrs',
    'RENAME Projects Renamed',
    'DELETE Renamed',
    'CLOSE',
    'LOGOUT'
];

// what bob would hear about a change in his own store
const UNSOLICITED = /^\* (?:\d+ (?:EXISTS|EXPUNGE|FETCH|RECENT)|VANISHED|STATUS|LIST|LSUB|METADATA|ESEARCH|OK \[(?:HIGHESTMODSEQ|NOTIFICATIONOVERFLOW))/m;

const connect = (server: IMAPServer) => new Promise<Session>(resolve => openSession((server.address() as AddressInfo).port, resolve));

describe('Account isolation matrix', () => {
    for (const [name, list] of CONFIGS) {
        it('keeps accounts apart with ' + name, async () => {
            const server = imapkit({
                plugins: list,
                users: { alice: { password: 'a' }, bob: { password: 'b' } },
                storage: storage(),
                quota: { MESSAGE: 100 }
            });
            await server.start();
            const sessions: Session[] = [];
            try {
                let tag = 0;
                const open = async (user: string, password: string) => {
                    const session = await connect(server);
                    sessions.push(session);
                    const cmd = (line: string) => new Promise<string>(done => session.run('T' + ++tag + ' ' + line, done));
                    assert.match(await cmd('LOGIN ' + user + ' ' + password), /^T\d+ OK/m);
                    return { session, cmd };
                };

                const bob = await open('bob', 'b');
                await bob.cmd('ENABLE CONDSTORE QRESYNC METADATA');
                await bob.cmd(
                    'NOTIFY SET STATUS (selected (MessageNew MessageExpunge FlagChange)) (personal (MessageNew MessageExpunge MailboxName SubscriptionChange MailboxMetadataChange ServerMetadataChange))'
                );
                await bob.cmd('SELECT INBOX');
                const before = JSON.stringify(server.control.account('bob').snapshot());

                const idling = Object.hasOwn(server.capabilities, 'IDLE');
                let idleOutput = '';
                if (idling) {
                    await new Promise<void>(resolve => {
                        bob.session.raw('I1 IDLE\r\n');
                        bob.session.expect(/^\+ /, () => resolve());
                    });
                }

                const alice = await open('alice', 'a');
                for (const line of ALICE_SCENARIO) {
                    await alice.cmd(line);
                }
                // the scenario did change alice's store
                assert.notStrictEqual(JSON.stringify(server.control.account('alice').snapshot()), before);

                if (idling) {
                    await new Promise(resolve => setTimeout(resolve, 10));
                    idleOutput = await new Promise<string>(resolve => {
                        bob.session.expect(/^I1 /, resolve);
                        bob.session.raw('DONE\r\n');
                    });
                }
                const noop = await bob.cmd('NOOP');
                assert.doesNotMatch(idleOutput, UNSOLICITED, 'IDLE output of bob: ' + idleOutput);
                assert.doesNotMatch(noop, UNSOLICITED, 'NOOP output of bob: ' + noop);
                assert.strictEqual(JSON.stringify(server.control.account('bob').snapshot()), before);
            } finally {
                sessions.forEach(session => session.close());
                await server.stop();
            }
        });
    }
});
