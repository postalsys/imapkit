// Load benchmark for many accounts: 1,000 generated users, 2,000 sessions over in-memory sockets (server.connect(),
// no file descriptors), half of them in IDLE, the other half fetching and changing flags, while messages arrive over
// SMTP for random users. Prints one JSON line with the time, memory and command counters.
//
//   npm run bench                     (BENCH_ACCOUNTS, BENCH_SESSIONS, BENCH_ROUNDS, BENCH_SMTP change the size)
//   BENCH_BUDGET=1 npm run bench      fails when it is slower or larger than the budget in BUDGET below
//
// The budget is about 1.5 times the baseline measured on the CI runner, see BUDGET. Raise it with the numbers of a few
// CI runs when the benchmark grows, not to make a slower change pass.

import imapkit from '../../src/server.js';
import type { MemorySocket } from '../../src/memory-socket.js';
import { smtpSession } from '../helpers/smtp.js';
import type { AddressInfo } from 'node:net';

const ACCOUNTS = Number(process.env.BENCH_ACCOUNTS) || 1000;
const SESSIONS = Number(process.env.BENCH_SESSIONS) || 2000;
const ROUNDS = Number(process.env.BENCH_ROUNDS) || 5;
const SMTP_MESSAGES = Number(process.env.BENCH_SMTP) || 200;

// about 1.5 times the baseline of the Node 24 CI runner (2.0 to 2.6 seconds, 93 to 95 MB heap in December 2026)
const BUDGET: { seconds: number; heapMB: number } | null = { seconds: 3.5, heapMB: 145 };

const message = (n: number) => 'From: load@example.com\r\nSubject: message ' + n + '\r\nMessage-ID: <m' + n + '@example.com>\r\n\r\nBody ' + n + '\r\n';

/** A tiny IMAP client over an in-memory socket: sends a command and resolves with the output up to its tagged response */
class Client {
    socket: MemorySocket;
    buffer = '';
    waiting: { tag: string; resolve: (output: string) => void } | null = null;
    counter = 0;

    constructor(socket: MemorySocket) {
        this.socket = socket;
        socket.setEncoding('binary');
        socket.on('data', (chunk: string) => {
            this.buffer += chunk;
            this.check();
        });
    }

    check(): void {
        if (!this.waiting) {
            return;
        }
        const marker = '\r\n' + this.waiting.tag + ' ';
        const at = ('\r\n' + this.buffer).indexOf(marker);
        if (at < 0) {
            return;
        }
        const end = this.buffer.indexOf('\r\n', at);
        if (end < 0) {
            return;
        }
        const output = this.buffer.slice(0, end + 2);
        this.buffer = this.buffer.slice(end + 2);
        const { resolve } = this.waiting;
        this.waiting = null;
        resolve(output);
    }

    /** waits for a line that starts with a prefix ("* OK" for the greeting, "+" for IDLE) */
    until(prefix: string): Promise<void> {
        return new Promise(resolve => {
            const look = () => {
                const at = ('\r\n' + this.buffer).indexOf('\r\n' + prefix);
                if (at >= 0 && this.buffer.indexOf('\r\n', at) >= 0) {
                    this.buffer = '';
                    this.socket.removeListener('data', look);
                    resolve();
                }
            };
            this.socket.on('data', look);
            look();
        });
    }

    command(line: string): Promise<string> {
        const tag = 'C' + ++this.counter;
        return new Promise(resolve => {
            this.waiting = { tag, resolve };
            this.socket.write(tag + ' ' + line + '\r\n');
            this.check();
        });
    }
}

async function main() {
    const started = performance.now();
    const server = imapkit({
        userTemplate: { count: ACCOUNTS, user: 'user{n}', password: 'pass{n}' },
        plugins: ['IDLE', 'UIDPLUS', 'CONDSTORE', 'ENABLE'],
        storage: { INBOX: { messages: Array.from({ length: 20 }, (_, i) => message(i + 1)) }, '': { folders: { Archive: {} } } },
        smtp: { port: 0, host: '127.0.0.1' }
    });
    await server.start(0, '127.0.0.1');
    const smtpPort = (server.smtpServer!.server.address() as AddressInfo).port;

    // log in every session, sessions take turns over the accounts
    const clients: Client[] = [];
    const login = performance.now();
    await Promise.all(
        Array.from({ length: SESSIONS }, async (_, i) => {
            const client = new Client(server.connect());
            clients.push(client);
            await client.until('* OK');
            const n = (i % ACCOUNTS) + 1;
            await client.command('LOGIN user' + n + ' pass' + n);
            await client.command('SELECT INBOX');
        })
    );
    const loginSeconds = (performance.now() - login) / 1000;

    // half of the sessions wait in IDLE, the others work
    const idlers = clients.filter((_, i) => i % 2 === 0);
    const workers = clients.filter((_, i) => i % 2 === 1);
    await Promise.all(
        idlers.map(client => {
            client.socket.write('IDLE1 IDLE\r\n');
            return client.until('+');
        })
    );

    const work = performance.now();
    // messages arrive over SMTP, 20 connections at a time
    let smtpSeconds = 0;
    const smtp = (async () => {
        const started = performance.now();
        const send = async (i: number) => {
            const n = ((i * 7) % ACCOUNTS) + 1;
            const plain = Buffer.from('\0user' + n + '\0pass' + n).toString('base64');
            await smtpSession(smtpPort, [
                'EHLO bench',
                'STARTTLS',
                'EHLO bench',
                'AUTH PLAIN ' + plain,
                'MAIL FROM:<load@example.com>',
                'RCPT TO:<user' + n + '@example.com>',
                'DATA',
                message(1000 + i) + '.',
                'QUIT'
            ]);
        };
        let next = 0;
        await Promise.all(
            Array.from({ length: 20 }, async () => {
                while (next < SMTP_MESSAGES) {
                    await send(next++);
                }
            })
        );
        smtpSeconds = (performance.now() - started) / 1000;
    })();
    await Promise.all(
        workers.map(async client => {
            for (let round = 0; round < ROUNDS; round++) {
                await client.command('FETCH 1:* (UID FLAGS)');
                await client.command('STORE ' + (round + 1) + ' +FLAGS.SILENT (\\Seen)');
                await client.command('UID SEARCH UNSEEN');
                await client.command('STATUS Archive (MESSAGES UIDNEXT)');
                await client.command('NOOP');
            }
        })
    );
    await smtp;
    const workSeconds = (performance.now() - work) / 1000;

    const stats: any = server.control.stats({ accounts: false });
    const heapMB = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
    const result = {
        accounts: ACCOUNTS,
        sessions: SESSIONS,
        storesBuilt: server.stores.size,
        smtpMessages: SMTP_MESSAGES,
        seconds: Math.round((performance.now() - started) / 10) / 100,
        loginSeconds: Math.round(loginSeconds * 100) / 100,
        workSeconds: Math.round(workSeconds * 100) / 100,
        smtpSeconds: Math.round(smtpSeconds * 100) / 100,
        commandsPerSecond: Math.round(stats.commands.total / workSeconds),
        heapMB,
        commands: stats.commands,
        latency: stats.latency
    };
    console.log(JSON.stringify(result));

    clients.forEach(client => client.socket.destroy());
    await server.stop();

    if (stats.commands.BAD || stats.commands.NO) {
        console.error('Commands failed: ' + JSON.stringify(stats.commands));
        process.exitCode = 1;
    }
    if (process.env.BENCH_BUDGET && BUDGET) {
        if (result.seconds > BUDGET.seconds || result.heapMB > BUDGET.heapMB) {
            console.error('Over the budget of ' + JSON.stringify(BUDGET));
            process.exitCode = 1;
        }
    }
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});
