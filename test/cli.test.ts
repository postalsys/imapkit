// The imapkit command (bin/imapkit.js), which runs the built package in dist/

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { corpusArchive, corpusPack } from './helpers/corpus-fixture.js';
import { zstdAvailable } from '../src/pack.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const bin = path.join(__dirname, '..', 'bin', 'imapkit.js');
const built = fs.existsSync(path.join(__dirname, '..', 'dist', 'esm', 'index.js'));

describe('imapkit command', { skip: !built && 'run npm run build first' }, () => {
    it('lists the plugins in --help', () => {
        const output = execFileSync(process.execPath, [bin, '--help'], { encoding: 'utf-8' });
        assert.match(output, /^ IDLE\s+Adds IDLE \[RFC2177\] capability$/m);
        assert.match(output, /^ X-GM-EXT-1\s+/m);
        assert.doesNotMatch(output, /__PLUGINS__|__VERSION__/);
    });

    /** a free port for the server */
    function freePort(): Promise<number> {
        return new Promise<number>(resolve => {
            const probe = net.createServer().listen(0, () => {
                const address = probe.address() as net.AddressInfo;
                probe.close(() => resolve(address.port));
            });
        });
    }

    /** resolves once the command printed a line that matches, by default once it listens */
    function listening(child: ReturnType<typeof spawn>, pattern = /listening on port/): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            let output = '';
            child.stdout?.on('data', chunk => {
                output += chunk;
                if (pattern.test(output)) {
                    resolve();
                }
            });
            child.once('exit', code => reject(new Error('imapkit exited with ' + code)));
        });
    }

    /**
     * Sends tagged commands one at a time after the greeting, each once the previous one is answered, and resolves
     * with everything received until the tagged response of the last one
     */
    function commands(port: number, lines: string[]): Promise<string> {
        return new Promise<string>((resolve, reject) => {
            const socket = net.connect(port, 'localhost');
            let received = '';
            let sent = 0;
            const tagOf = (line: string) => line.split(' ')[0];
            socket.on('data', chunk => {
                received += chunk.toString('binary');
                const answered = sent ? new RegExp('^' + tagOf(lines[sent - 1] as string) + ' ', 'm').test(received) : /^\* (OK|PREAUTH)/.test(received);
                if (!answered) {
                    return;
                }
                if (sent === lines.length) {
                    socket.end();
                    return resolve(received);
                }
                socket.write(lines[sent++] + '\r\n');
            });
            socket.on('error', reject);
        });
    }

    /** sends A1 CAPABILITY after the greeting and resolves with everything received until the tagged response */
    function capability(port: number): Promise<string> {
        return commands(port, ['A1 CAPABILITY']);
    }

    it('starts a server that answers IMAP', async () => {
        const port = await freePort();
        const child = spawn(process.execPath, [bin, '-p', String(port), '--plugin=IDLE,MOVE'], { stdio: ['ignore', 'pipe', 'inherit'] });
        try {
            await listening(child);
            const transcript = await capability(port);
            assert.match(transcript, /^\* CAPABILITY .*\bIDLE\b.*\bMOVE\b/m);
            assert.match(transcript, /^A1 OK/m);
        } finally {
            child.kill();
        }
    });

    it('prints the port it listens on, also for -p 0', async () => {
        const child = spawn(process.execPath, [bin, '-p', '0'], { stdio: ['ignore', 'pipe', 'inherit'] });
        try {
            const port = await new Promise<number>((resolve, reject) => {
                let output = '';
                child.stdout?.on('data', chunk => {
                    output += chunk;
                    const match = output.match(/listening on port (\d+)/);
                    if (match) {
                        resolve(Number(match[1]));
                    }
                });
                child.once('exit', code => reject(new Error('imapkit exited with ' + code)));
            });
            assert.ok(port > 0);
            assert.match(await capability(port), /^A1 OK/m);
        } finally {
            child.kill();
        }
    });

    it('generates users and reads a users file', async () => {
        const port = await freePort();
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'imapkit-users-'));
        const file = path.join(dir, 'users.csv');
        fs.writeFileSync(file, 'user,password\nalice,secret\n');
        const child = spawn(
            process.execPath,
            [bin, '-p', String(port), '--users=50', '--user-pattern=load{n}:pw{n}', '--users-file=' + file, '--max-connections=1', '--uidvalidity=per-account'],
            { stdio: ['ignore', 'pipe', 'inherit'] }
        );
        try {
            await listening(child, /51 users in 51 accounts/);
            const transcript = await commands(port, ['A1 LOGIN load50 pw50', 'A2 STATUS INBOX (UIDVALIDITY)', 'A3 LOGOUT']);
            assert.match(transcript, /^A1 OK/m);
            const other = await commands(port, ['A1 LOGIN alice secret', 'A2 STATUS INBOX (UIDVALIDITY)', 'A3 LOGOUT']);
            assert.match(other, /^A1 OK/m);
            const uidvalidity = (output: string) => (output.match(/UIDVALIDITY (\d+)/) as RegExpMatchArray)[1];
            assert.notStrictEqual(uidvalidity(transcript), uidvalidity(other));
        } finally {
            child.kill();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('loads script rules with --script', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'imapkit-script-'));
        const file = path.join(dir, 'script.json');
        fs.writeFileSync(
            file,
            JSON.stringify([
                { on: 'greeting', send: '* PREAUTH scripted\r\n' },
                { on: 'response', command: 'CAPABILITY', untagged: false, send: '$TAG NO [UNAVAILABLE] scripted\r\n' }
            ])
        );
        const port = await freePort();
        const child = spawn(process.execPath, [bin, '-p', String(port), '--script=' + file], { stdio: ['ignore', 'pipe', 'inherit'] });
        try {
            await listening(child);
            const transcript = await capability(port);
            assert.match(transcript, /^\* PREAUTH scripted\r\n/);
            assert.match(transcript, /^A1 NO \[UNAVAILABLE\] scripted\r\n/m);
        } finally {
            child.kill();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('loads the mailboxes of a directory with --maildir', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'imapkit-maildir-'));
        fs.mkdirSync(path.join(dir, 'Work'));
        fs.writeFileSync(path.join(dir, 'a.eml'), 'Subject: a\r\n\r\nA\r\n');
        fs.writeFileSync(path.join(dir, 'b.eml'), 'Subject: b\r\n\r\nB\r\n');
        fs.writeFileSync(path.join(dir, 'Work', 'c.eml'), 'Subject: c\r\n\r\nC\r\n');
        const port = await freePort();
        const child = spawn(process.execPath, [bin, '-p', String(port), '--maildir=' + dir], { stdio: ['ignore', 'pipe', 'inherit'] });
        try {
            await listening(child);
            const transcript = await commands(port, ['A1 LOGIN testuser testpass', 'A2 STATUS INBOX (MESSAGES)', 'A3 STATUS Work (MESSAGES)']);
            assert.match(transcript, /^\* STATUS "?INBOX"? \(MESSAGES 2\)\r$/m);
            assert.match(transcript, /^\* STATUS "?Work"? \(MESSAGES 1\)\r$/m);
        } finally {
            child.kill();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('refuses --storage together with --maildir or --corpus', () => {
        for (const args of [
            ['--storage=x.json', '--maildir=x'],
            ['--maildir=x', '--corpus']
        ]) {
            assert.throws(
                () => execFileSync(process.execPath, [bin, '-p', '0', ...args], { encoding: 'utf-8', stdio: 'pipe' }),
                (err: { stderr: string }) => /use only one of --storage, --maildir and --corpus/.test(err.stderr)
            );
        }
    });

    describe('corpus', () => {
        // a cache with the fixture archive under the pinned version name, a cached archive is used without a download
        const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'imapkit-corpus-cli-'));
        const env = { ...process.env, IMAPKIT_CACHE_DIR: cache };
        const run = (args: string[]) => execFileSync(process.execPath, [bin, ...args], { encoding: 'utf-8', stdio: 'pipe', env });
        const fails = (args: string[], status: number, pattern: RegExp) =>
            assert.throws(
                () => run(args),
                (err: { status: number; stderr: string; stdout: string }) => err.status === status && pattern.test(err.stderr + err.stdout)
            );
        const restore = () => fs.writeFileSync(path.join(cache, 'synthetic-email-corpus-v1.0.2.tar.gz'), corpusArchive('v1.0.2'));
        restore();

        it('serves the corpus with --corpus', async () => {
            const port = await freePort();
            const child = spawn(process.execPath, [bin, '-p', String(port), '--corpus', '--corpus-filter=lang:en,lang:ru'], {
                stdio: ['ignore', 'pipe', 'pipe'],
                env
            });
            let stderr = '';
            child.stderr?.on('data', chunk => (stderr += chunk));
            try {
                await listening(child, /CC BY 4\.0/);
                const transcript = await commands(port, ['A1 LOGIN testuser testpass', 'A2 STATUS Junk (MESSAGES UIDNEXT)', 'A3 STATUS INBOX (MESSAGES)']);
                assert.match(transcript, /^\* STATUS "?Junk"? \(MESSAGES 3 UIDNEXT 4\)\r$/m);
                assert.match(transcript, /^\* STATUS "?INBOX"? \(MESSAGES 2\)\r$/m);
                assert.match(stderr, /^Loading corpus v1\.0\.2 \(lang:en lang:ru\) \.\.\.$/m);
                // the cache has only the archive, a runtime with zstd could use the faster pack
                if (zstdAvailable()) {
                    assert.match(stderr, /^Tip: imapkit corpus pull downloads the messages pack/m);
                }
            } finally {
                child.kill();
            }
        });

        it('takes the corpus from the config file and IMAPKIT_CORPUS', async () => {
            const config = path.join(cache, 'config.json');
            fs.writeFileSync(config, JSON.stringify({ corpus: { version: 'v1.0.2', mutations: true } }));
            for (const [args, extraEnv] of [
                [['--config=' + config], {}],
                [[], { IMAPKIT_CORPUS: 'true', IMAPKIT_CORPUS_MUTATIONS: 'true' }]
            ] as [string[], Record<string, string>][]) {
                const port = await freePort();
                const child = spawn(process.execPath, [bin, '-p', String(port), ...args], {
                    stdio: ['ignore', 'pipe', 'ignore'],
                    env: { ...env, ...extraEnv }
                });
                try {
                    await listening(child, /CC BY 4\.0/);
                    const transcript = await commands(port, ['A1 LOGIN testuser testpass', 'A2 STATUS Broken (MESSAGES)']);
                    assert.match(transcript, /^\* STATUS "?Broken"? \(MESSAGES 1\)\r$/m);
                } finally {
                    child.kill();
                }
            }
        });

        it('serves from a cached messages pack', { skip: !zstdAvailable() && 'this runtime has no zstd' }, async () => {
            const packFile = path.join(cache, 'synthetic-email-corpus-v1.0.2.messages.zst');
            fs.writeFileSync(packFile, corpusPack('v1.0.2'));
            const port = await freePort();
            const child = spawn(process.execPath, [bin, '-p', String(port), '--corpus'], { stdio: ['ignore', 'pipe', 'pipe'], env });
            let stderr = '';
            child.stderr?.on('data', chunk => (stderr += chunk));
            try {
                await listening(child, /CC BY 4\.0/);
                const transcript = await commands(port, ['A1 LOGIN testuser testpass', 'A2 STATUS Junk (MESSAGES)']);
                assert.match(transcript, /^\* STATUS "?Junk"? \(MESSAGES 3\)\r$/m);
                assert.doesNotMatch(stderr, /Tip:/);
                assert.match(run(['corpus', 'list']), /^v1\.0\.2 +pack +.*\.messages\.zst\nv1\.0\.2 +archive /m);
            } finally {
                child.kill();
                fs.rmSync(packFile, { force: true });
            }
        });

        it('lists, finds and cleans with imapkit corpus', () => {
            assert.match(run(['corpus', 'list']), /^v1\.0\.2 +archive +\d+ MB +yes +\S+synthetic-email-corpus-v1\.0\.2\.tar\.gz$/m);
            assert.equal(JSON.parse(run(['corpus', 'list', '--json']))[0].pinned, true);
            // pull wants the pack when the runtime can read it, a cached fixture pack keeps the test off the network
            const packFile = path.join(cache, 'synthetic-email-corpus-v1.0.2.messages.zst');
            if (zstdAvailable()) {
                fs.writeFileSync(packFile, corpusPack('v1.0.2'));
            }
            assert.match(run(['corpus', 'pull']), zstdAvailable() ? /^v1\.0\.2 is cached at .*\.messages\.zst$/m : /^v1\.0\.2 is cached at .*\.tar\.gz$/m);
            fs.rmSync(packFile, { force: true });

            const found = JSON.parse(run(['corpus', 'find', 'quirk:bare-cr', '--json']));
            assert.deepEqual(
                found.map((item: { id: string; path: string; uid: number }) => [item.id, item.path, item.uid]),
                [
                    ['sc-000002', 'INBOX', 2],
                    ['sc-000004', 'Junk', 1]
                ]
            );
            const table = execFileSync(process.execPath, [bin, 'corpus', 'find', 'thread:any', '--limit=1'], { encoding: 'utf-8', env, stdio: 'pipe' });
            assert.match(table, /^ID +MAILBOX +UID +CATEGORY +LANG +THREAD\n/);
            assert.match(table, /^sc-000001 +INBOX +1 +personal +en +thr-sc-000001$/m);
            assert.equal(table.trim().split('\n').length, 2);

            assert.match(run(['corpus', 'clean', '9.9.9']), /^Nothing to remove/);
            assert.match(run(['corpus', 'clean']), /^Removed v1\.0\.2 archive, \d+ MB$/m);
            assert.match(run(['corpus', 'list']), /^No corpus is cached in /);
            restore();
        });

        it('refuses wrong usage with status 2', () => {
            fails(['corpus', 'bogus'], 2, /Unknown command "imapkit corpus bogus"/);
            fails(['corpus', 'find'], 2, /needs at least one key:value term/);
            fails(['corpus', 'find', 'x:y'], 1, /Invalid corpus filter "x:y"/);
            fails(['corpus', 'find', 'lang:en', '--limit=x'], 2, /--limit must be a number/);
            fails(['corpus', 'pull', 'a', 'b'], 2, /takes one version/);
            fails(['bogus'], 2, /Unknown argument "bogus"/);
            assert.match(run(['corpus']), /^Usage: imapkit corpus <command>/);
        });

        it('draws download progress as a bar on a terminal and as lines in a log', async () => {
            // a variable path: bin/ is plain JavaScript without type declarations
            const cliModule = '../bin/corpus.js';
            const { progressReporter } = await import(cliModule);
            const release = { version: 'v1.0.2', size: 400 * 1024 * 1024 };
            for (const isTTY of [true, false]) {
                let output = '';
                const stream = { isTTY, columns: 80, write: (text: string) => (output += text) };
                const reporter = progressReporter(stream);
                reporter.start(release, '/cache/x.tar.gz');
                for (const received of [0, 100, 200, 300, 400]) {
                    reporter.progress({ received: received * 1024 * 1024, total: release.size });
                }
                reporter.done();
                assert.match(output, /^Downloading synthetic-email-corpus v1\.0\.2 \(400 MB\) to \/cache\/x\.tar\.gz\n/);
                assert.match(output, /Downloaded and verified in \d+\.\ds\n$/);
                if (isTTY) {
                    // the bar is redrawn in place, the last one is full
                    assert.ok(output.includes('\r\u001b[2K  ##########'), 'redrawn in place');
                    assert.ok(output.includes(' 400 MB/400 MB  100%'), 'full bar');
                    assert.ok(!output.includes(' 25% ('));
                } else {
                    assert.ok(!output.includes('\u001b') && !output.includes('\r'));
                    assert.deepEqual(output.match(/^ {2}\d+% .*$/gm), ['  25% (100 MB of 400 MB)', '  50% (200 MB of 400 MB)', '  75% (300 MB of 400 MB)']);
                }
            }
        });

        it('cleans up', () => fs.rmSync(cache, { recursive: true, force: true }));
    });

    it('refuses a --maildir that is not a directory', () => {
        assert.throws(
            () =>
                execFileSync(process.execPath, [bin, '-p', '0', '--maildir=' + path.join(os.tmpdir(), 'imapkit-no-such-dir')], {
                    encoding: 'utf-8',
                    stdio: 'pipe'
                }),
            (err: { stderr: string }) => /Failed to start ImapKit: Not a directory/.test(err.stderr)
        );
    });

    it('leaves plugins out with --quirk', async () => {
        const port = await freePort();
        const child = spawn(process.execPath, [bin, '-p', String(port), '--plugin=IDLE,MOVE', '--quirk=no-move'], { stdio: ['ignore', 'pipe', 'inherit'] });
        try {
            await listening(child);
            const transcript = await capability(port);
            assert.match(transcript, /^\* CAPABILITY .*\bIDLE\b/m);
            assert.doesNotMatch(transcript, /\bMOVE\b/);
        } finally {
            child.kill();
        }
    });

    it('refuses an unknown quirk', () => {
        assert.throws(
            () => execFileSync(process.execPath, [bin, '-p', '0', '--quirk=nope'], { encoding: 'utf-8', stdio: 'pipe' }),
            /Failed to start ImapKit: Unknown quirk "nope"/
        );
    });

    it('listens for implicit TLS connections with --tls-port', async () => {
        const [port, tlsPort] = [await freePort(), await freePort()];
        const child = spawn(process.execPath, [bin, '-p', String(port), '--tls-port=' + tlsPort], { stdio: ['ignore', 'pipe', 'inherit'] });
        try {
            await listening(child, new RegExp('listening for TLS connections on port ' + tlsPort));
            const greeting = await new Promise<string>((resolve, reject) => {
                const socket = tls.connect({ port: tlsPort, host: '127.0.0.1', rejectUnauthorized: false }, () => undefined);
                socket.once('data', chunk => {
                    socket.end();
                    resolve(chunk.toString());
                });
                socket.on('error', reject);
            });
            assert.match(greeting, /^\* OK ImapKit ready/);
        } finally {
            child.kill();
        }
    });

    it('starts the OAuth provider with --oauth-port and --oauth-consent', async () => {
        const [port, oauthPort] = [await freePort(), await freePort()];
        const child = spawn(process.execPath, [bin, '-p', String(port), '--oauth-port=' + oauthPort, '--oauth-consent=deny'], {
            stdio: ['ignore', 'pipe', 'inherit']
        });
        let output = '';
        child.stdout?.on('data', chunk => (output += chunk));
        try {
            await listening(child, /Load the XOAUTH2 or OAUTHBEARER plugin/);
            assert.match(
                output,
                new RegExp(
                    'OAuth provider listening on http://127\\.0\\.0\\.1:' +
                        oauthPort +
                        ' \\(clients: imapkit, imapkit-approve, imapkit-deny; default consent: deny\\)'
                )
            );
            const doc = (await (await fetch('http://127.0.0.1:' + oauthPort + '/.well-known/openid-configuration')).json()) as any;
            assert.strictEqual(doc.issuer, 'http://127.0.0.1:' + oauthPort);
        } finally {
            child.kill();
        }
    });

    it('starts the REST API with --rest-port', async () => {
        const [port, restPort] = [await freePort(), await freePort()];
        const child = spawn(process.execPath, [bin, '-p', String(port), '--rest-port=' + restPort, '--rest-token=sekret'], {
            stdio: ['ignore', 'pipe', 'inherit']
        });
        try {
            await listening(child, /REST API listening on 127\.0\.0\.1:\d+/);
            const res = await fetch('http://127.0.0.1:' + restPort + '/v1/users', { headers: { Authorization: 'Bearer sekret' } });
            assert.deepStrictEqual(await res.json(), [{ name: 'testuser', xoauth2: true, store: 'testuser' }]);
        } finally {
            child.kill();
        }
    });
});
