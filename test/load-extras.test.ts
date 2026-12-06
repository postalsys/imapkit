// Load test helpers: script rules for some accounts only, random faults that repeat per account, the counters of
// control.stats() and GET /v1/stats, and debug output for some users only

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert';
import { format } from 'node:util';
import imapkit from '../src/server.js';
import type { IMAPServer } from '../src/server.js';
import { Stats, BUCKETS } from '../src/stats.js';
import { userMatches } from '../src/users.js';
import { setupServer } from './helpers/index.js';
import { useSessions } from './helpers/session.js';

const userTemplate = { count: 30, user: 'user{n}', password: 'pass{n}' };
const credentials = (n: number): [string, string] => ['user' + n, 'pass' + n];

describe('Script rules per account', () => {
    const ctx = setupServer(() => ({
        userTemplate,
        script: [{ on: 'command', command: 'NOOP', user: ['user1*', 'user2?'], send: '$TAG NO [UNAVAILABLE] scripted\r\n' }]
    }));
    const open = useSessions(ctx);

    it('matches user name patterns', async () => {
        const answers: Record<string, boolean> = {};
        for (const n of [1, 2, 10, 19, 20, 25, 3]) {
            const session = await open(undefined, false, credentials(n));
            answers['user' + n] = /^T\d+ NO \[UNAVAILABLE\] scripted/m.test(await session.cmd('NOOP'));
        }
        assert.deepStrictEqual(answers, { user1: true, user2: false, user10: true, user19: true, user20: true, user25: true, user3: false });
    });

    it('refuses user matchers that are not names', () => {
        assert.throws(() => imapkit({ script: { on: 'command', user: 5 as any, drop: true } }), /"user" must be a user name or pattern/);
        assert.throws(() => imapkit({ script: { on: 'command', user: [''], drop: true } }), /"user" must be a user name or pattern/);
    });

    it('matches patterns as whole names, special characters are plain', () => {
        assert.ok(userMatches('user1*', 'user1'));
        assert.ok(userMatches(['a', 'b?'], 'bc'));
        assert.ok(!userMatches('user1', 'user10'));
        assert.ok(!userMatches('a.c', 'abc'));
        assert.ok(userMatches('a.c', 'a.c'));
        assert.ok(userMatches('(x)+', '(x)+'));
        assert.ok(userMatches('ü*', 'üser'));
    });
});

describe('Random faults per account', () => {
    let server: IMAPServer | null = null;
    afterEach(async () => {
        await server?.stop();
        server = null;
    });

    // which NOOPs of each user a rule with chance answers, the users take turns in the given order
    const run = async (order: number[], seed = 7) => {
        server = imapkit({ userTemplate, scriptSeed: seed, script: { on: 'command', command: 'NOOP', chance: 0.5, send: '$TAG NO scripted\r\n' } });
        await server.start();
        const results: Record<string, boolean[]> = {};
        const open = useSessions({ server } as any);
        const sessions = new Map<number, Awaited<ReturnType<typeof open>>>();
        for (const n of new Set(order)) {
            sessions.set(n, await open(undefined, false, credentials(n)));
        }
        for (const n of order) {
            const output = await sessions.get(n)!.cmd('NOOP');
            (results['user' + n] = results['user' + n] || []).push(/^T\d+ NO scripted/m.test(output));
        }
        for (const session of sessions.values()) {
            session.session.close();
        }
        return results;
    };

    it('gives every account the same faults whatever order the sessions run in', async () => {
        const first = await run([1, 2, 3, 1, 2, 3, 1, 2, 3, 1, 2, 3]);
        await server!.stop();
        const shuffled = await run([3, 3, 3, 3, 1, 2, 2, 1, 2, 1, 2, 1]);
        assert.deepStrictEqual(shuffled, first);
        const all = Object.values(first).flat();
        assert.ok(all.includes(true) && all.includes(false), JSON.stringify(first));
        // the accounts do not share one sequence
        assert.notDeepStrictEqual(first.user1, first.user2);
    });
});

describe('Stats', () => {
    it('reports percentiles as bucket bounds', () => {
        const stats = new Stats();
        assert.deepStrictEqual(stats.report().latency, { count: 0, avg: 0, max: 0, p50: 0, p95: 0, p99: 0 });
        for (let i = 0; i < 98; i++) {
            stats.command('OK', 0.1);
        }
        stats.command('NO', 30);
        stats.command('BAD', 9000);
        const report = stats.report();
        assert.deepStrictEqual(report.commands, { total: 100, OK: 98, NO: 1, BAD: 1 });
        // the upper bound of the bucket of the fastest commands
        assert.strictEqual(report.latency.p50, 0.25);
        assert.strictEqual(report.latency.p95, 0.25);
        assert.strictEqual(report.latency.p99, 50);
        assert.strictEqual(report.latency.max, 9000);
        assert.strictEqual(stats.percentile(1), 9000);
        assert.strictEqual(BUCKETS[BUCKETS.length - 1], Infinity);
    });

    describe('on the server', () => {
        const ctx = setupServer(() => ({ userTemplate: { count: 3, user: 'user{n}', password: 'pass{n}' }, rest: { port: 0 } }));
        const open = useSessions(ctx);

        it('counts commands, bytes and logins per account and for the server', async () => {
            const one = await open('INBOX', false, credentials(1));
            await one.cmd('NOOP');
            await one.cmd('STATUS INBOX (MESSAGES)');
            const two = await open(undefined, false, credentials(2));
            await two.cmd('BOGUS');
            const stats: any = ctx.server.control.stats();
            assert.strictEqual(stats.sessions, 2);
            assert.strictEqual(stats.connections, 2);
            assert.strictEqual(stats.logins, 2);
            assert.deepStrictEqual(stats.commands, { total: 6, OK: 5, NO: 0, BAD: 1 });
            assert.ok(stats.bytes.in > 0 && stats.bytes.out > stats.bytes.in);
            // BOGUS never ran, so it has no latency
            assert.strictEqual(stats.latency.count, 5);
            assert.deepStrictEqual(
                stats.accounts.map((account: any) => [account.user, account.sessions, account.commands.total, account.logins]),
                [
                    ['user1', 1, 4, 1],
                    ['user2', 1, 2, 1]
                ]
            );
            assert.strictEqual(ctx.server.control.stats({ accounts: false }).accounts, undefined);

            const base = 'http://127.0.0.1:' + (await ctx.server.startRest());
            const rest: any = await (await fetch(base + '/v1/stats?accounts=false')).json();
            assert.strictEqual(rest.commands.total, 6);
            assert.strictEqual(rest.accounts, undefined);
            const account: any = await (await fetch(base + '/v1/accounts/user2/stats')).json();
            assert.deepStrictEqual([account.user, account.commands], ['user2', { total: 2, OK: 1, NO: 0, BAD: 1 }]);
            assert.strictEqual((await fetch(base + '/v1/accounts/nobody/stats')).status, 404);

            ctx.server.control.reset();
            assert.strictEqual((ctx.server.control.stats() as any).commands.total, 0);
        });
    });
});

describe('Debug output per user', () => {
    const ctx = setupServer(() => ({ userTemplate: { count: 2, user: 'user{n}', password: 'pass{n}' }, debug: true, debugUser: 'user2' }));
    const open = useSessions(ctx);

    it('writes only the traffic of matching users', async t => {
        const lines: string[] = [];
        t.mock.method(console, 'log', (...args: unknown[]) => lines.push(format(...args)));
        const one = await open(undefined, false, credentials(1));
        await one.cmd('NOOP');
        const two = await open(undefined, false, credentials(2));
        await two.cmd('NOOP');
        t.mock.restoreAll();
        const output = lines.join('\n');
        // the NOOP of user2 and its answer, nothing of user1 or of the logins before the user was known
        assert.match(output, /^RECV: T\d+ NOOP$/m);
        assert.match(output, /^SEND: T\d+ OK Completed$/m);
        assert.strictEqual((output.match(/NOOP/g) || []).length, 1, output);
        assert.doesNotMatch(output, /LOGIN/);
    });
});
