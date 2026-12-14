// The Yahoo quirk presets (src/yahoo.ts): what imap.mail.yahoo.com did on the wire in December 2026, the response
// texts are the ones of that server

import { describe, it } from 'node:test';
import assert from 'node:assert';
import imapkit, { quirks } from '../src/index.js';
import { setupServer } from './helpers/index.js';
import { useSessions } from './helpers/session.js';
import { connectRaw } from './helpers/raw-client.js';
import type { Session } from './helpers/session.js';

const message = (n: number) => 'From: sender@example.com\r\nSubject: message ' + n + '\r\n\r\nBody ' + n + '\r\n';

// INBOX holds UIDs 1 to `count`, Draft one message
const storage = (count: number) => ({
    INBOX: { messages: Array.from({ length: count }, (value, i) => ({ raw: message(i + 1), uid: i + 1 })) },
    '': { folders: { Draft: { messages: [{ raw: message(1), uid: 1 }] }, Archive: {} } }
});

const YAHOO_FLAGS = '\\(\\\\Answered \\\\Deleted \\\\Draft \\\\Flagged \\\\Seen \\$Forwarded \\$Junk \\$NotJunk\\)';

// the untagged responses of a transcript, without the tagged one
const untagged = (output: string) => output.split('\r\n').filter(line => line.startsWith('* '));
// a notifyDelay that no test waits for
const NEVER = 3600000;

const idle = (session: Session) => new Promise<string>(resolve => session.run('I1 IDLE', resolve, '+'));
const expect = (session: Session, pattern: RegExp) => new Promise<string>(resolve => session.expect(pattern, resolve));
const done = (session: Session) => new Promise<string>(resolve => session.run('DONE', resolve, 'I1'));

describe('yahoo quirks', () => {
    it('are listed with the plugins they load', () => {
        const names = Object.keys(quirks).filter(name => name.startsWith('yahoo'));
        assert.deepStrictEqual(names, [
            'yahoo-quoted-sections',
            'yahoo-append-leak',
            'yahoo-fixed-flags',
            'yahoo-partial',
            'yahoo-expunge-on-delete',
            'yahoo-fetch-order',
            'yahoo-late-notifications',
            'yahoo-uidonly',
            'yahoo-capabilities',
            'yahoo'
        ]);
        // the combined preset turns every other one on
        assert.deepStrictEqual((quirks.yahoo.includes || []).slice().sort(), names.filter(name => name !== 'yahoo').sort());
    });

    it('refuse invalid settings', () => {
        assert.throws(() => imapkit({ quirks: 'yahoo-uidonly', messageLimit: 0 }), /Invalid messageLimit option/);
        assert.throws(() => imapkit({ quirks: 'yahoo-late-notifications', quirkOptions: { notifyDelay: -1 } }), /Invalid quirkOptions\.notifyDelay option/);
        // RFC 7888 section 5: LITERAL+ and LITERAL- are never advertised together
        assert.throws(() => imapkit({ plugins: ['LITERAL-'], quirks: 'yahoo-append-leak' }), /LITERAL\+ can not be enabled together with LITERAL-/);
    });

    describe('yahoo-append-leak', () => {
        const ctx = setupServer(() => ({ storage: storage(3), quirks: 'yahoo-append-leak' }));

        const body = 'From: a@example.com\r\nTo: b@example.com\r\nSubject: leak\r\n\r\nzz1 NOOP\r\nzz2 STATUS Draft (MESSAGES)\r\n';

        // sends input after login and returns what the server answered until `pattern` matched
        const exchange = async (input: string, pattern: RegExp) => {
            const client = await connectRaw(ctx.port);
            client.send('L1 LOGIN testuser testpass\r\n');
            const login = await client.waitFor(/^L1 OK[^\r\n]*\r\n/m);
            client.send(input);
            const output = (await client.waitFor(pattern)).slice(login.length);
            client.close();
            return output;
        };

        it('advertises LITERAL+', async () => {
            assert.ok(ctx.server.capabilities['LITERAL+']);
        });

        it('parses the lines of a refused non-synchronizing literal as commands', async () => {
            const events: { line: string; executed: boolean; quirk: string }[] = [];
            ctx.server.on('quirk', event => events.push(event));

            const output = await exchange('8 APPEND INBOX (custom) {' + body.length + '+}\r\n' + body + '\r\nL2 NOOP\r\n', /^L2 OK[^\r\n]*\r\n/m);
            assert.deepStrictEqual(output.split('\r\n').slice(0, -2), [
                '8 BAD [CLIENTBUG] APPEND Command arguments invalid',
                'From: BAD [CLIENTBUG] Command is not a valid IMAP command',
                'To: BAD [CLIENTBUG] Command is not a valid IMAP command',
                'Subject: BAD [CLIENTBUG] Command is not a valid IMAP command',
                '* BAD [CLIENTBUG] Command has no tag set',
                'zz1 OK Completed',
                '* STATUS Draft (MESSAGES 1)',
                'zz2 OK Status completed',
                // the CRLF that ends the APPEND command
                '* BAD [CLIENTBUG] Command has no tag set'
            ]);
            // the leak ends with the literal, the next line is a command again
            assert.match(output, /\r\nL2 OK [^\r\n]*\r\n$/);

            // a test can tell that message content ran as commands
            assert.ok(events.every(event => event.quirk === 'yahoo-append-leak'));
            assert.deepStrictEqual(
                events.filter(event => event.executed).map(event => event.line),
                ['zz1 NOOP', 'zz2 STATUS Draft (MESSAGES)']
            );
            assert.strictEqual(events.length, 7);
            // nothing was appended
            assert.strictEqual(ctx.server.getStore('testuser').folderCache.INBOX.messages.length, 3);
        });

        it('leaks a literal that arrives in pieces', async () => {
            const client = await connectRaw(ctx.port);
            client.send('L1 LOGIN testuser testpass\r\n');
            await client.waitFor(/^L1 OK/m);
            client.send('8 APPEND INBOX ($Custom) {' + body.length + '+}\r\n' + body.slice(0, 30));
            await client.waitFor(/^8 BAD \[CLIENTBUG\] APPEND Command arguments invalid\r\n/m);
            client.send(body.slice(30) + '\r\nL2 NOOP\r\n');
            const output = await client.waitFor(/^L2 OK/m);
            client.close();
            assert.match(
                output,
                /^zz1 OK Completed\r\n\* STATUS Draft \(MESSAGES 1\)\r\nzz2 OK [^\r\n]*\r\n\* BAD \[CLIENTBUG\] Command has no tag set\r\nL2 OK/m
            );
        });

        it('refuses a synchronizing literal without a continuation request, nothing leaks', async () => {
            const events: unknown[] = [];
            ctx.server.on('quirk', event => events.push(event));
            const output = await exchange('9 APPEND INBOX (\\Seen custom) {' + body.length + '}\r\n', /^9 [^\r\n]*\r\n/m);
            assert.strictEqual(output, '9 BAD [CLIENTBUG] APPEND Command arguments invalid\r\n');
            assert.strictEqual(events.length, 0);
        });

        it('accepts the flags of the fixed set', async () => {
            const flags = '(\\Answered \\Deleted \\Draft \\Flagged \\Seen $Forwarded $Junk $notjunk)';
            const output = await exchange('8 APPEND INBOX ' + flags + ' {' + body.length + '+}\r\n' + body + '\r\n', /^8 [^\r\n]*\r\n/m);
            assert.match(output, /^8 OK /);
            const withoutFlags = await exchange('8 APPEND INBOX {' + body.length + '+}\r\n' + body + '\r\n', /^8 [^\r\n]*\r\n/m);
            assert.match(withoutFlags, /^8 OK /);
            assert.strictEqual(ctx.server.getStore('testuser').folderCache.INBOX.messages.length, 5);
        });

        it('reads the literal of an APPEND to a missing mailbox', async () => {
            const output = await exchange('8 APPEND Missing (custom) {' + body.length + '+}\r\n' + body + '\r\nL2 NOOP\r\n', /^L2 OK[^\r\n]*\r\n/m);
            assert.match(output, /^8 NO \[TRYCREATE\] APPEND error - Folder does not exist or server encountered an error\r\nL2 OK /);
        });
    });

    describe('yahoo-fixed-flags', () => {
        const ctx = setupServer(() => ({ storage: storage(3), quirks: ['yahoo-fixed-flags'] }));
        const open = useSessions(ctx);

        it('lists the fixed flag set without \\*', async () => {
            const { cmd } = await open();
            const select = await cmd('SELECT INBOX');
            assert.match(select, new RegExp('^\\* FLAGS ' + YAHOO_FLAGS + '\\r$', 'm'));
            assert.match(select, new RegExp('^\\* OK \\[PERMANENTFLAGS ' + YAHOO_FLAGS + '\\] ', 'm'));
            const examine = await cmd('EXAMINE INBOX');
            assert.match(examine, new RegExp('^\\* FLAGS ' + YAHOO_FLAGS + '\\r$', 'm'));
            assert.match(examine, /^\* OK \[PERMANENTFLAGS \(\)\] No permanent flags permitted\r$/m);
        });

        it('keeps $NotJunk when STORE replaces the flags', async () => {
            const { cmd } = await open('INBOX');
            assert.match(await cmd('STORE 1 FLAGS (\\Seen)'), /^\* 1 FETCH \(FLAGS \(\\Seen \$NotJunk\)\)\r$/m);
            assert.match(await cmd('STORE 1 FLAGS (\\Seen $Junk)'), /^\* 1 FETCH \(FLAGS \(\\Seen \$Junk\)\)\r$/m);
            // only a STORE that replaces the flags adds it
            assert.match(await cmd('STORE 2 +FLAGS (\\Flagged)'), /^\* 2 FETCH \(FLAGS \(\\Flagged\)\)\r$/m);
            assert.match(await cmd('UID STORE 3 FLAGS.SILENT (\\Draft)'), /^T\d+ OK/m);
            assert.match(await cmd('FETCH 3 (FLAGS)'), /^\* 3 FETCH \(FLAGS \(\\Draft \$NotJunk\)\)\r$/m);
        });

        it('drops other keywords in STORE (an assumption, not seen on the server)', async () => {
            const { cmd } = await open('INBOX');
            assert.match(await cmd('STORE 1 +FLAGS (custom \\Flagged $Label1)'), /^\* 1 FETCH \(FLAGS \(\\Flagged\)\)\r\nT\d+ OK/m);
            assert.match(await cmd('UID STORE 2 +FLAGS custom'), /^T\d+ OK/m);
            assert.match(await cmd('FETCH 2 (FLAGS)'), /^\* 2 FETCH \(FLAGS \(\)\)\r$/m);
        });
    });

    describe('yahoo-partial', () => {
        const ctx = setupServer(() => ({ storage: storage(6), quirks: ['yahoo-partial'] }));
        const open = useSessions(ctx);

        it('advertises PARTIAL without ESEARCH', async () => {
            const { cmd } = await open();
            const capability = await cmd('CAPABILITY');
            assert.match(capability, /^\* CAPABILITY .*\bPARTIAL\b/m);
            assert.doesNotMatch(capability, /ESEARCH/);
        });

        it('answers SEARCH RETURN (PARTIAL) with a plain SEARCH response', async () => {
            const { cmd } = await open('INBOX');
            assert.match(await cmd('UID SEARCH RETURN (PARTIAL 1:5) UID 1:*'), /^\* SEARCH 1 2 3 4 5\r\nT\d+ OK/m);
            // the last three, in ascending order
            assert.match(await cmd('UID SEARCH RETURN (PARTIAL -1:-3) UID 1:*'), /^\* SEARCH 4 5 6\r\nT\d+ OK/m);
            assert.match(await cmd('UID SEARCH RETURN (PARTIAL 7:9) ALL'), /^\* SEARCH\r\nT\d+ OK/m);
            assert.match(await cmd('SEARCH RETURN (PARTIAL 2:3) ALL'), /^\* SEARCH 2 3\r\nT\d+ OK/m);
            assert.match(await cmd('UID SEARCH RETURN (PARTIAL 0:3) ALL'), /^T\d+ BAD /m);
        });

        it('pages over the messages of the UID key and applies the other keys to the page', async () => {
            const { cmd } = await open('INBOX');
            await cmd('STORE 1,3:6 +FLAGS.SILENT (\\Seen)');
            // the seen ones among the first three messages, not the first three seen messages
            assert.match(await cmd('UID SEARCH RETURN (PARTIAL 1:3) SEEN UID 1:*'), /^\* SEARCH 1 3\r\nT\d+ OK/m);
            assert.match(await cmd('UID SEARCH RETURN (PARTIAL 1:3) UID 2:* SEEN'), /^\* SEARCH 3 4\r\nT\d+ OK/m);
            assert.match(await cmd('UID SEARCH RETURN (PARTIAL -1:-5) UNSEEN UID 1:*'), /^\* SEARCH 2\r\nT\d+ OK/m);
            assert.match(await cmd('UID SEARCH RETURN (PARTIAL 1:3) UID 3:5'), /^\* SEARCH 3 4 5\r\nT\d+ OK/m);
            // without a UID key the page is cut from the whole mailbox
            assert.match(await cmd('UID SEARCH RETURN (PARTIAL 1:2) SEEN'), /^\* SEARCH 1\r\nT\d+ OK/m);
        });

        it('finds nothing with ALL or a second UID key next to the UID key', async () => {
            const { cmd } = await open('INBOX');
            for (const criteria of ['ALL UID 3:*', 'UID 3:* ALL', 'UID 3:* UID 1:*']) {
                assert.match(await cmd('UID SEARCH RETURN (PARTIAL 1:5) ' + criteria), /^\* SEARCH\r\nT\d+ OK/m, criteria);
            }
            for (const criteria of ['UID 3:*', 'UNSEEN UID 3:*', 'UID 3:* UNSEEN']) {
                assert.match(await cmd('UID SEARCH RETURN (PARTIAL 1:5) ' + criteria), /^\* SEARCH 3 4 5 6\r\nT\d+ OK/m, criteria);
            }
            // only a paged search does this
            assert.match(await cmd('UID SEARCH ALL UID 3:*'), /^\* SEARCH 3 4 5 6\r\nT\d+ OK/m);
        });

        it('ignores the other result options', async () => {
            const { cmd } = await open('INBOX');
            const output = await cmd('UID SEARCH RETURN (COUNT MIN MAX) ALL');
            assert.match(output, /^\* SEARCH 1 2 3 4 5 6\r\nT\d+ OK/m);
            assert.doesNotMatch(output, /ESEARCH/);
        });

        it('answers a FETCH with a PARTIAL range from the end newest first', async () => {
            const { cmd } = await open('INBOX');
            assert.deepStrictEqual(untagged(await cmd('UID FETCH 1:* (UID FLAGS) (PARTIAL 1:3)')), [
                '* 1 FETCH (UID 1 FLAGS ())',
                '* 2 FETCH (UID 2 FLAGS ())',
                '* 3 FETCH (UID 3 FLAGS ())'
            ]);
            assert.deepStrictEqual(untagged(await cmd('UID FETCH 1:* (UID FLAGS) (PARTIAL -1:-5)')), [
                '* 6 FETCH (UID 6 FLAGS ())',
                '* 5 FETCH (UID 5 FLAGS ())',
                '* 4 FETCH (UID 4 FLAGS ())',
                '* 3 FETCH (UID 3 FLAGS ())',
                '* 2 FETCH (UID 2 FLAGS ())'
            ]);
        });
    });

    describe('yahoo-expunge-on-delete', () => {
        const ctx = setupServer(() => ({ storage: storage(5), plugins: ['UIDPLUS'], quirks: ['yahoo-expunge-on-delete'] }));
        const open = useSessions(ctx);

        it('expunges a message when STORE sets \\Deleted', async () => {
            const { cmd } = await open('INBOX');
            assert.match(await cmd('UID STORE 3 +FLAGS (\\Deleted)'), /^\* 3 FETCH \(FLAGS \(\\Deleted\) UID 3\)\r\n\* 3 EXPUNGE\r\n\* 4 EXISTS\r\nT\d+ OK/m);
            // nothing is left to expunge
            assert.match(await cmd('UID EXPUNGE 3'), /^T\d+ OK [^\r\n]*\r\n$/);
            assert.match(await cmd('EXPUNGE'), /^T\d+ OK [^\r\n]*\r\n$/);
            assert.match(await cmd('UID SEARCH ALL'), /^\* SEARCH 1 2 4 5\r$/m);
        });

        it('expunges several messages, also with .SILENT and FLAGS', async () => {
            const { cmd } = await open('INBOX');
            assert.deepStrictEqual(untagged(await cmd('STORE 2,4 +FLAGS.SILENT (\\Deleted)')), ['* 2 EXPUNGE', '* 3 EXPUNGE', '* 3 EXISTS']);
            assert.deepStrictEqual(untagged(await cmd('STORE 1 FLAGS (\\Deleted \\Seen)')), [
                '* 1 FETCH (FLAGS (\\Deleted \\Seen))',
                '* 1 EXPUNGE',
                '* 2 EXISTS'
            ]);
            // other flags do not expunge
            assert.deepStrictEqual(untagged(await cmd('STORE 1 +FLAGS (\\Seen)')), ['* 1 FETCH (FLAGS (\\Seen))']);
        });

        it('tells other sessions with EXPUNGE', async () => {
            const first = await open('INBOX');
            const second = await open('INBOX');
            await first.cmd('STORE 1 +FLAGS (\\Deleted)');
            assert.match(await second.cmd('NOOP'), /^\* 1 EXPUNGE\r\n\* 4 EXISTS\r\nT\d+ OK/m);
        });
    });

    describe('yahoo-fetch-order', () => {
        const ctx = setupServer(() => ({ storage: storage(4), plugins: ['PARTIAL'], quirks: ['yahoo-fetch-order'] }));
        const open = useSessions(ctx);

        it('answers FETCH and STORE newest first', async () => {
            const { cmd } = await open('INBOX');
            const descending = ['* 4 FETCH (UID 4)', '* 3 FETCH (UID 3)', '* 2 FETCH (UID 2)', '* 1 FETCH (UID 1)'];
            assert.deepStrictEqual(untagged(await cmd('FETCH 1:* (UID)')), descending);
            assert.deepStrictEqual(untagged(await cmd('UID FETCH 1:* (UID)')), descending);
            assert.deepStrictEqual(untagged(await cmd('STORE 1:2 +FLAGS (\\Seen)')), ['* 2 FETCH (FLAGS (\\Seen))', '* 1 FETCH (FLAGS (\\Seen))']);
            assert.deepStrictEqual(untagged(await cmd('UID STORE 3:4 +FLAGS (\\Seen)')), [
                '* 4 FETCH (FLAGS (\\Seen) UID 4)',
                '* 3 FETCH (FLAGS (\\Seen) UID 3)'
            ]);
        });

        it('leaves the order of a FETCH with PARTIAL alone', async () => {
            const { cmd } = await open('INBOX');
            assert.deepStrictEqual(untagged(await cmd('UID FETCH 1:* (UID) (PARTIAL 1:2)')), ['* 1 FETCH (UID 1)', '* 2 FETCH (UID 2)']);
        });
    });

    describe('yahoo-late-notifications', () => {
        // the delay never ends by itself in these tests: they end it with control.flushLateNotifications(), so that
        // nothing depends on how fast the machine is
        const ctx = setupServer(() => ({
            storage: storage(6),
            plugins: ['IDLE', 'UIDPLUS'],
            quirks: ['yahoo-late-notifications'],
            quirkOptions: { notifyDelay: NEVER }
        }));
        const open = useSessions(ctx);

        it('never reports the expunges of another session', async () => {
            const first = await open('INBOX');
            const second = await open('INBOX');
            await second.cmd('STORE 2 +FLAGS (\\Deleted)');
            assert.match(await second.cmd('EXPUNGE'), /^\* 2 EXPUNGE\r\nT\d+ OK/m);
            // the flag change of the expunged message is not reported either
            ctx.server.control.flushLateNotifications();

            // not on NOOP
            assert.match(await first.cmd('NOOP'), /^T\d+ OK [^\r\n]*\r\n$/);
            // not in IDLE
            await idle(first.session);
            assert.match(await done(first.session), /^I1 OK [^\r\n]*\r\n$/);

            // the view keeps the stale numbers, UID commands work on the mailbox as it is
            assert.match(await first.cmd('STORE 6 +FLAGS (\\Seen)'), /^\* 6 FETCH \(FLAGS \(\\Seen\)\)\r$/m);
            assert.match(await first.cmd('UID SEARCH ALL'), /^\* SEARCH 1 3 4 5 6\r$/m);
            assert.deepStrictEqual(untagged(await first.cmd('UID FETCH 5:6 (UID)')), ['* 5 FETCH (UID 5)', '* 6 FETCH (UID 6)']);

            // its own expunges are reported, in the stale numbering
            await first.cmd('STORE 5 +FLAGS (\\Deleted)');
            assert.match(await first.cmd('EXPUNGE'), /^\* 5 EXPUNGE\r\nT\d+ OK/m);

            // until it selects the mailbox again
            assert.match(await first.cmd('SELECT INBOX'), /^\* 4 EXISTS\r$/m);
            assert.match(await first.cmd('STORE 4 +FLAGS (\\Flagged)'), /^\* 4 FETCH \(FLAGS \(\\Seen \\Flagged\)\)\r$/m);
        });

        it('reports new messages and flag changes in one burst once the delay is over', async () => {
            const first = await open('INBOX');
            const second = await open('INBOX');
            await second.cmd('STORE 2 +FLAGS (\\Deleted)');
            await second.cmd('EXPUNGE');

            await idle(first.session);
            // the flag change comes first, the burst still starts with EXISTS
            await second.cmd('UID STORE 4 +FLAGS (\\Flagged)');
            ctx.server.control.addMessage('INBOX', { raw: message(7) });
            assert.strictEqual(first.session.buffered(), '');
            const burst = expect(first.session, /^\* 7 FETCH /);
            // the sessions whose delay it ended: both, the new message did not come from either
            assert.strictEqual(ctx.server.control.flushLateNotifications(), 2);
            // one EXISTS with the stale count (the expunged message is still counted), then the changed and the new message
            assert.deepStrictEqual(untagged(await burst), ['* 7 EXISTS', '* 4 FETCH (UID 4 FLAGS (\\Flagged))', '* 7 FETCH (UID 7 FLAGS (\\Recent))']);
            assert.match(await done(first.session), /^I1 OK [^\r\n]*\r\n$/);
        });

        it('sends changes whose delays ended at different times as one burst, EXISTS first', async () => {
            const first = await open('INBOX');
            const second = await open('INBOX');
            await second.cmd('UID STORE 4 +FLAGS (\\Flagged)');
            ctx.server.control.flushLateNotifications();
            ctx.server.control.addMessage('INBOX', { raw: message(7) });
            ctx.server.control.flushLateNotifications();
            await second.cmd('UID STORE 2 +FLAGS (\\Seen)');
            ctx.server.control.flushLateNotifications();
            await idle(first.session);
            assert.deepStrictEqual(untagged(await expect(first.session, /^\* 7 FETCH /)), [
                '* 7 EXISTS',
                '* 2 FETCH (UID 2 FLAGS (\\Seen))',
                '* 4 FETCH (UID 4 FLAGS (\\Flagged))',
                '* 7 FETCH (UID 7 FLAGS (\\Recent))'
            ]);
            await done(first.session);
        });

        it('holds the notifications back between commands too', async () => {
            const first = await open('INBOX');
            const second = await open('INBOX');
            await second.cmd('STORE 1 +FLAGS (\\Flagged)');
            assert.match(await first.cmd('NOOP'), /^T\d+ OK [^\r\n]*\r\n$/);
            ctx.server.control.flushLateNotifications();
            assert.match(await first.cmd('NOOP'), /^\* 1 FETCH \(UID 1 FLAGS \(\\Flagged\)\)\r\nT\d+ OK/m);
        });

        it('drops a message that came and went before it was reported', async () => {
            const first = await open('INBOX');
            const second = await open('INBOX');
            // one while the delay runs, one after it
            ctx.server.control.addMessage('INBOX', { raw: message(7) });
            ctx.server.control.flushLateNotifications();
            ctx.server.control.addMessage('INBOX', { raw: message(8) });
            await second.cmd('UID STORE 7:8 +FLAGS (\\Deleted)');
            await second.cmd('EXPUNGE');
            ctx.server.control.flushLateNotifications();
            assert.match(await first.cmd('NOOP'), /^T\d+ OK [^\r\n]*\r\n$/);
            assert.match(await first.cmd('FETCH 1:* (UID)'), /^\* 6 FETCH \(UID 6\)\r\nT\d+ OK/m);
        });

        it('forgets what was held when the mailbox is selected again', async () => {
            const first = await open('INBOX');
            const second = await open('INBOX');
            await second.cmd('STORE 1 +FLAGS (\\Flagged)');
            assert.match(await first.cmd('SELECT INBOX'), /^T\d+ OK/m);
            assert.strictEqual(ctx.server.control.flushLateNotifications(), 0);
            assert.match(await first.cmd('NOOP'), /^T\d+ OK [^\r\n]*\r\n$/);
        });
    });

    describe('yahoo-late-notifications with a short delay', () => {
        const ctx = setupServer(() => ({
            storage: storage(6),
            plugins: ['IDLE'],
            quirks: ['yahoo-late-notifications'],
            quirkOptions: { notifyDelay: 50 }
        }));
        const open = useSessions(ctx);

        it('sends the burst by itself after notifyDelay', async () => {
            const first = await open('INBOX');
            const second = await open('INBOX');
            await idle(first.session);
            // a single change, so that the burst is the same however long the machine takes
            const started = performance.now();
            await second.cmd('STORE 1 +FLAGS (\\Flagged)');
            const burst = await expect(first.session, /^\* 1 FETCH /);
            // a lower bound only: a timer is never early by more than a millisecond or two
            assert.ok(performance.now() - started >= 40, 'the burst waits for notifyDelay');
            assert.deepStrictEqual(untagged(burst), ['* 1 FETCH (UID 1 FLAGS (\\Flagged))']);
            await done(first.session);
        });
    });

    describe('yahoo-uidonly', () => {
        const ctx = setupServer(() => ({
            storage: storage(8),
            // the preset loads UIDONLY and leaves the MESSAGELIMIT plugin out
            plugins: ['MESSAGELIMIT', 'PARTIAL', 'UIDPLUS', 'MOVE'],
            quirks: ['yahoo-uidonly', 'yahoo-partial'],
            messageLimit: 5
        }));
        const open = useSessions(ctx);

        const openUidonly = async () => {
            const session = await open();
            assert.match(await session.cmd('ENABLE UIDONLY'), /^\* ENABLED UIDONLY\r$/m);
            assert.match(await session.cmd('SELECT INBOX'), /^T\d+ OK/m);
            return session;
        };

        it('advertises MESSAGELIMIT only after login', async () => {
            const { cmd } = await open(undefined, false, null);
            const before = await cmd('CAPABILITY');
            assert.match(before, /\bUIDONLY\b/);
            assert.doesNotMatch(before, /MESSAGELIMIT/);
            await cmd('LOGIN testuser testpass');
            assert.match(await cmd('CAPABILITY'), /^\* CAPABILITY .*\bMESSAGELIMIT=5\b/m);
        });

        it('does not enforce the limit before ENABLE UIDONLY', async () => {
            const { cmd } = await open('INBOX');
            assert.match(await cmd('UID SEARCH ALL'), /^\* SEARCH 1 2 3 4 5 6 7 8\r\nT\d+ OK /m);
            const fetched = await cmd('UID FETCH 1:* (UID)');
            assert.strictEqual(untagged(fetched).length, 8);
            assert.match(fetched, /^T\d+ OK /m);
            // a PARTIAL range above the limit, and one that does not start at 1
            assert.strictEqual(untagged(await cmd('UID FETCH 1:* (UID) (PARTIAL 1:6)')).length, 6);
            assert.deepStrictEqual(untagged(await cmd('UID FETCH 1:* (UID) (PARTIAL 7:9)')), ['* 7 FETCH (UID 7)', '* 8 FETCH (UID 8)']);
            assert.match(await cmd('FETCH 1 (UID)'), /^\* 1 FETCH \(UID 1\)\r$/m);
            assert.match(await cmd('UID COPY 1:* Archive'), /^T\d+ OK \[COPYUID /m);
        });

        it('refuses message sequence numbers with its own responses', async () => {
            const { cmd } = await openUidonly();
            assert.match(await cmd('FETCH 1:* (UID)'), /^T\d+ BAD \[CLIENTBUG\] FETCH Message sequence number is not allowed in current mode\r\n$/);
            assert.match(
                await cmd('STORE 2 +FLAGS (\\Flagged)'),
                /^T\d+ BAD \[CLIENTBUG\] STORE Message sequence number based write is not supported on this mailbox\r\n$/
            );
            assert.match(await cmd('SEARCH ALL'), /^T\d+ BAD \[CLIENTBUG\] SEARCH Command is not supported on this IMAP server\r\n$/);
            assert.match(await cmd('UID SEARCH 1:2'), /^T\d+ NO \[SERVERBUG\] UID SEARCH Server error - Please try again later\r\n$/);
            // not seen on the server, the UIDONLY plugin answers (RFC 9586 section 3.2)
            assert.match(await cmd('COPY 1 Archive'), /^T\d+ BAD \[UIDREQUIRED\] /);
        });

        it('returns the newest messages and NO [LIMIT] above the limit', async () => {
            const { cmd } = await openUidonly();
            const fetched = await cmd('UID FETCH 1:* (FLAGS)');
            assert.deepStrictEqual(
                untagged(fetched),
                [4, 5, 6, 7, 8].map(uid => '* ' + uid + ' UIDFETCH (FLAGS () UID ' + uid + ')')
            );
            assert.match(fetched, /^T\d+ NO \[LIMIT\] UID FETCH has partial results\.\r$/m);
            // the highest UIDs in ascending order
            assert.match(await cmd('UID SEARCH ALL'), /^\* SEARCH 4 5 6 7 8\r\nT\d+ NO \[LIMIT\] UID SEARCH has partial results\.\r\n$/);
            // a set with several ranges works without PARTIAL
            const several = await cmd('UID FETCH 1,3,5:6 (UID)');
            assert.deepStrictEqual(
                untagged(several),
                [1, 3, 5, 6].map(uid => '* ' + uid + ' UIDFETCH (UID ' + uid + ')')
            );
            assert.match(several, /^T\d+ OK /m);
            assert.match(await cmd('UID SEARCH UID 1:5'), /^\* SEARCH 1 2 3 4 5\r\nT\d+ OK /m);
        });

        it('counts the mailbox instead of the matches when the search has ALL', async () => {
            const { cmd } = await openUidonly();
            assert.match(await cmd('UID SEARCH ALL UID 6:*'), /^\* SEARCH 6 7 8\r\nT\d+ NO \[LIMIT\] UID SEARCH has partial results\.\r\n$/);
            assert.match(await cmd('UID SEARCH UID 6:*'), /^\* SEARCH 6 7 8\r\nT\d+ OK /);
            // the limit counts messages, not the span of the UID range
            assert.match(await cmd('UID SEARCH UNSEEN UID 4:5000'), /^\* SEARCH 4 5 6 7 8\r\nT\d+ OK /);
        });

        it('takes the commands a client pages with', async () => {
            const { cmd } = await openUidonly();
            assert.match(await cmd('UID SEARCH RETURN (PARTIAL 1:5) UID 1:*'), /^\* SEARCH 1 2 3 4 5\r\nT\d+ OK /);
            assert.match(await cmd('UID SEARCH RETURN (PARTIAL 1:5) UID 6:*'), /^\* SEARCH 6 7 8\r\nT\d+ OK /);
            assert.match(await cmd('UID SEARCH RETURN (PARTIAL 1:5) UID 2:4'), /^\* SEARCH 2 3 4\r\nT\d+ OK /);
            assert.match(await cmd('UID SEARCH UNSEEN UID 1:5'), /^\* SEARCH 1 2 3 4 5\r\nT\d+ OK /);
            // writes with explicit UID sets of at most <limit> messages
            assert.match(await cmd('UID STORE 1,3,5,7:8 +FLAGS (\\Seen)'), /^T\d+ OK /m);
            assert.match(await cmd('UID COPY 1:2,4,6:7 Archive'), /^T\d+ OK \[COPYUID /m);
            assert.match(await cmd('UID MOVE 1:2 Archive'), /^\* VANISHED 1:2\r\nT\d+ OK /m);
            await cmd('UID STORE 4:8 +FLAGS.SILENT (\\Deleted)');
            assert.match(await cmd('UID EXPUNGE 4,6:8'), /^\* VANISHED 4,6:8\r\nT\d+ OK /m);
            assert.match(await cmd('UID SEARCH ALL'), /^\* SEARCH 3 5\r\nT\d+ OK /);
        });

        it('takes PARTIAL pages that start at 1 or -1', async () => {
            const { cmd } = await openUidonly();
            const example = 'Valid partial range starts with 1 and is below MESSAGELIMIT\\. Example: \\(PARTIAL 1:5\\) OR \\(PARTIAL -1:-5\\)\\r\\n$';
            assert.match(await cmd('UID FETCH 1:* (UID) (PARTIAL 6:10)'), new RegExp('^T\\d+ BAD \\[CLIENTBUG\\] UID FETCH ' + example));
            assert.match(await cmd('UID SEARCH RETURN (PARTIAL 6:10) ALL'), new RegExp('^T\\d+ BAD \\[CLIENTBUG\\] UID SEARCH ' + example));
            assert.match(await cmd('UID FETCH 1:* (UID) (PARTIAL -2:-5)'), new RegExp('^T\\d+ BAD \\[CLIENTBUG\\] UID FETCH ' + example));
            assert.match(await cmd('UID FETCH 1:* (UID) (PARTIAL 1:6)'), /^T\d+ BAD \[CLIENTBUG\] UID FETCH exceeds the maximum 5 message limit\r\n$/);
            assert.match(await cmd('UID SEARCH RETURN (PARTIAL -1:-6) ALL'), /^T\d+ BAD \[CLIENTBUG\] UID SEARCH exceeds the maximum 5 message limit\r\n$/);
            for (const set of ['1,3,5:8', '1:5,7:8']) {
                assert.match(
                    await cmd('UID FETCH ' + set + ' (UID) (PARTIAL 1:5)'),
                    /^T\d+ BAD \[CLIENTBUG\] UID FETCH Multiple sequence ranges are not valid for partial\r\n$/
                );
            }
        });

        it('pages with <next>:* and PARTIAL 1:<limit>', async () => {
            const { cmd } = await openUidonly();
            const page = (uids: number[]) => uids.map(uid => '* ' + uid + ' UIDFETCH (UID ' + uid + ')');
            const first = await cmd('UID FETCH 1:* (UID) (PARTIAL 1:5)');
            assert.deepStrictEqual(untagged(first), page([1, 2, 3, 4, 5]));
            assert.match(first, /^T\d+ OK /m);
            assert.deepStrictEqual(untagged(await cmd('UID FETCH 6:* (UID) (PARTIAL 1:5)')), page([6, 7, 8]));
            // past the end, n:* still returns the last message
            assert.deepStrictEqual(untagged(await cmd('UID FETCH 5000:* (UID) (PARTIAL 1:5)')), page([8]));
            // counted from the end: newest first
            assert.deepStrictEqual(untagged(await cmd('UID FETCH 1:* (UID) (PARTIAL -1:-2)')), page([8, 7]));
        });

        it('assumes that UID STORE, UID COPY and UID MOVE process the newest messages (not seen on the server)', async () => {
            const { cmd } = await openUidonly();
            const stored = await cmd('UID STORE 1:* +FLAGS (\\Seen)');
            assert.deepStrictEqual(
                untagged(stored),
                [4, 5, 6, 7, 8].map(uid => '* ' + uid + ' UIDFETCH (FLAGS (\\Seen) UID ' + uid + ')')
            );
            assert.match(stored, /^T\d+ NO \[LIMIT\] UID STORE has partial results\.\r$/m);
            assert.match(await cmd('UID COPY 1:* Archive'), /^T\d+ NO \[LIMIT\] UID COPY has partial results\.\r\n$/);
            assert.strictEqual(ctx.server.getStore('testuser').folderCache.Archive.messages.length, 5);
            assert.match(
                await cmd('UID MOVE 1:* Archive'),
                /^\* OK \[COPYUID \d+ [^\]]+\] [^\r\n]*\r\n\* VANISHED 4:8\r\nT\d+ NO \[LIMIT\] UID MOVE has partial results\.\r\n$/
            );
            assert.match(await cmd('UID SEARCH ALL'), /^\* SEARCH 1 2 3\r\nT\d+ OK /m);
        });

        it('keeps the UID in UIDFETCH responses', async () => {
            const { cmd } = await openUidonly();
            assert.match(await cmd('UID STORE 2 +FLAGS (\\Flagged)'), /^\* 2 UIDFETCH \(FLAGS \(\\Flagged\) UID 2\)\r\nT\d+ OK /m);
            assert.match(await cmd('UID MOVE 2 Archive'), /^\* OK \[COPYUID \d+ 2 1\] [^\r\n]*\r\n\* VANISHED 2\r\nT\d+ OK /m);
        });
    });

    describe('yahoo', () => {
        const ctx = setupServer(() => ({
            storage: storage(8),
            quirks: ['yahoo'],
            messageLimit: 5,
            // ended with control.flushLateNotifications()
            quirkOptions: { notifyDelay: NEVER }
        }));
        const open = useSessions(ctx);

        const CAPABILITIES =
            'IMAP4rev1 ID MOVE NAMESPACE XYMHIGHESTMODSEQ UIDPLUS LITERAL+ CHILDREN UNSELECT X-MSG-EXT OBJECTID IDLE ENABLE UIDONLY X-UIDONLY ' +
            'LIST-EXTENDED LIST-STATUS SPECIAL-USE PARTIAL APPENDLIMIT';

        const capabilities = (output: string) => (output.match(/^\* CAPABILITY ([^\r\n]*)/m) as RegExpMatchArray)[1].split(' ').sort();

        it('has the capabilities of the server', async () => {
            const { cmd } = await open(undefined, false, null);
            assert.deepStrictEqual(capabilities(await cmd('CAPABILITY')), CAPABILITIES.split(' ').sort());
            await cmd('LOGIN testuser testpass');
            // no ESEARCH, CONDSTORE or QRESYNC
            assert.deepStrictEqual(capabilities(await cmd('CAPABILITY')), (CAPABILITIES + ' MESSAGELIMIT=5').split(' ').sort());
        });

        it('sends COMPRESS=DEFLATE after login when the plugin is loaded', async () => {
            const server = imapkit({ plugins: ['COMPRESS'], quirks: ['yahoo'], appendLimit: 41697280 });
            const port = await server.start();
            const client = await connectRaw(port);
            client.send('A1 CAPABILITY\r\nA2 LOGIN testuser testpass\r\n');
            const before = await client.waitFor(/^A2 OK/m);
            client.send('A3 CAPABILITY\r\n');
            const after = (await client.waitFor(/^A3 OK/m)).slice(before.length);
            client.close();
            await server.stop();
            assert.doesNotMatch(before, /COMPRESS|MESSAGELIMIT/);
            assert.match(after, /\bMESSAGELIMIT=1000\b/);
            assert.match(after, /\bAPPENDLIMIT=41697280\b/);
            assert.match(after, /\bCOMPRESS=DEFLATE\b/);
        });

        it('runs a UIDONLY session the way the server does', async () => {
            const first = await open();
            await first.cmd('ENABLE UIDONLY');
            const select = await first.cmd('SELECT INBOX');
            assert.match(select, new RegExp('^\\* OK \\[PERMANENTFLAGS ' + YAHOO_FLAGS + '\\] ', 'm'));
            const second = await open('INBOX');

            // newest first, cut at the limit
            const fetched = await first.cmd('UID FETCH 1:* (UID FLAGS)');
            assert.deepStrictEqual(
                untagged(fetched),
                [8, 7, 6, 5, 4].map(uid => '* ' + uid + ' UIDFETCH (UID ' + uid + ' FLAGS ())')
            );
            assert.match(fetched, /^T\d+ NO \[LIMIT\] UID FETCH has partial results\.\r$/m);
            assert.deepStrictEqual(
                untagged(await first.cmd('UID FETCH 1:* (UID) (PARTIAL -1:-5)')),
                [8, 7, 6, 5, 4].map(uid => '* ' + uid + ' UIDFETCH (UID ' + uid + ')')
            );
            assert.match(await first.cmd('UID SEARCH RETURN (PARTIAL 1:5) UID 6:*'), /^\* SEARCH 6 7 8\r\nT\d+ OK /m);

            // a deleted message is gone at once
            assert.deepStrictEqual(untagged(await first.cmd('UID STORE 3 +FLAGS (\\Deleted)')), [
                '* 3 UIDFETCH (FLAGS (\\Deleted) UID 3)',
                '* VANISHED 3',
                '* 7 EXISTS'
            ]);

            // the other session's delete is never reported, its flag change and the new message arrive late
            await second.cmd('UID STORE 1 +FLAGS (\\Deleted)');
            await second.cmd('UID STORE 4 +FLAGS (\\Flagged)');
            ctx.server.control.addMessage('INBOX', { raw: message(9) });
            await idle(first.session);
            const burst = expect(first.session, /^\* 9 UIDFETCH /);
            ctx.server.control.flushLateNotifications();
            assert.deepStrictEqual(untagged(await burst), ['* 8 EXISTS', '* 4 UIDFETCH (UID 4 FLAGS (\\Flagged))', '* 9 UIDFETCH (UID 9 FLAGS (\\Recent))']);
            assert.match(await done(first.session), /^I1 OK /);
        });
    });
});
