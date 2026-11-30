// The synthetic email corpus as storage (src/corpus.ts): download, cache, reading the archive and the mailboxes

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import {
    PINNED_CORPUS,
    PINNED_CORPUS_PACK,
    archivePath,
    cacheDir,
    cachedVersions,
    corpusFilter,
    downloadRelease,
    ensureCorpus,
    findInCorpus,
    loadCorpus,
    loadCorpusArchive,
    normalizeVersion,
    resolveRelease
} from '../src/corpus.js';
import type { CorpusRelease, DownloadProgress } from '../src/corpus.js';
import { readTarGz } from '../src/tar.js';
import { setupServer } from './helpers/index.js';
import { corpusArchive, corpusPack, ENTRIES, HAS_ZSTD, message } from './helpers/corpus-fixture.js';
import { readPack, zstdAvailable } from '../src/pack.js';

const ARCHIVE = corpusArchive();
const SHA256 = crypto.createHash('sha256').update(ARCHIVE).digest('hex');
// messages packs need zstd (Node.js 22.15 and newer, Bun, Deno), older runtimes use the archive
const PACK = HAS_ZSTD ? corpusPack() : Buffer.alloc(0);
const PACK_SHA256 = crypto.createHash('sha256').update(PACK).digest('hex');
const noZstd = !HAS_ZSTD && 'this runtime has no zstd';

function tempDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'imapkit-corpus-'));
}

/** a cache directory with the fixture archive as a version */
function cacheWith(version = 'v9.9.9'): string {
    const dir = tempDir();
    fs.writeFileSync(archivePath(version, dir), ARCHIVE);
    return dir;
}

describe('corpus archive', () => {
    const dir = cacheWith();
    const file = archivePath('v9.9.9', dir);
    after(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('reads the files of a tar archive, also names from pax and GNU long name entries', async () => {
        const names: string[] = [];
        const read: Record<string, string> = {};
        await readTarGz(
            file,
            name => {
                names.push(name);
                return name.endsWith('.eml') || name === 'v9.9.9/empty.txt';
            },
            (name, data) => {
                read[name] = data.toString('latin1');
            }
        );
        assert.ok(names.includes('v9.9.9/assets/v1/sc-000001/1.png'));
        assert.ok(names.includes('v9.9.9/messages/sc-000002.eml'), 'pax path');
        assert.ok(names.includes('v9.9.9/messages/sc-000003.eml'), 'GNU long name');
        assert.ok(!names.some(name => /PaxHeader|LongLink|shortened/.test(name)));
        assert.equal(read['v9.9.9/messages/sc-000002.eml'], message('sc-000002', 'Wed, 2 Mar 2005 09:00:00 -0500'));
        assert.equal(read['v9.9.9/empty.txt'], '');
        assert.equal(Object.keys(read).length, 10);
    });

    it('stops reading once done', async () => {
        const read: string[] = [];
        await readTarGz(
            file,
            name => name.endsWith('.eml'),
            name => read.push(name),
            () => read.length === 2
        );
        assert.deepEqual(read, ['v9.9.9/messages/sc-000001.eml', 'v9.9.9/messages/sc-000002.eml']);
    });

    it('puts messages in mailboxes by category and spam origin, threads stay together', async () => {
        const corpus = await loadCorpusArchive(file);
        assert.equal(corpus.version, 'v9.9.9');
        assert.deepEqual(corpus.counts, { INBOX: 2, Lists: 1, Newsletters: 1, Alerts: 0, Invitations: 0, Bounces: 1, Junk: 3 });
        const ids = (messages: { raw: string }[]) => messages.map(m => /Subject: (\S+)/.exec(m.raw)?.[1]);
        assert.deepEqual(ids(corpus.storage.INBOX.messages), ['sc-000001', 'sc-000002']);
        const folders = corpus.storage[''].folders;
        assert.equal(corpus.storage[''].separator, '/');
        assert.deepEqual(ids(folders.Junk!.messages), ['sc-000004', 'sc-000005', 'sc-000006']);
        assert.equal(folders.Junk!['special-use'], '\\Junk');
        assert.deepEqual(
            folders.Junk!.messages.map(m => m.uid),
            [1, 2, 3]
        );
        assert.equal(folders.Alerts!.uidnext, 1);
    });

    it('takes the internal date from the Date header, with its zone', async () => {
        const corpus = await loadCorpusArchive(file);
        const folders = corpus.storage[''].folders;
        assert.equal(corpus.storage.INBOX.messages[0]!.internaldate, '01-Mar-2005 16:58:00 +0200');
        assert.equal(folders.Bounces!.messages[0]!.internaldate, '01-Jan-2026 10:00:00 +0100');
        // a zone name gives a Date, no Date header the time of the archive entry
        assert.equal((folders.Lists!.messages[0]!.internaldate as Date).toISOString(), '2005-03-03T10:00:00.000Z');
        assert.equal((folders.Newsletters!.messages[0]!.internaldate as Date).getTime(), 1600000000 * 1000);
    });

    it('keeps UIDs and mailboxes when a filter leaves messages out', async () => {
        const corpus = await loadCorpusArchive(file, { filter: 'quirk:bare-cr' });
        assert.deepEqual(corpus.counts, { INBOX: 1, Lists: 0, Newsletters: 0, Alerts: 0, Invitations: 0, Bounces: 0, Junk: 1 });
        assert.deepEqual(
            corpus.storage.INBOX.messages.map(m => m.uid),
            [2]
        );
        assert.equal(corpus.storage.INBOX.uidnext, 3);
        assert.equal(corpus.storage[''].folders.Junk!.uidnext, 4);
    });

    it('decodes only the messages a filter keeps', async () => {
        const corpus = await loadCorpusArchive(file, { filter: 'id:sc-000001' });
        assert.deepEqual(corpus.counts.INBOX, 1);
        assert.equal(corpus.storage.INBOX.uidnext, 3);
        assert.equal(corpus.entries.length, 8);
    });

    it('adds the mutations only when asked', async () => {
        const without = await loadCorpusArchive(file);
        assert.equal(without.storage[''].folders.Broken, undefined);
        const corpus = await loadCorpusArchive(file, { mutations: true });
        assert.equal(corpus.counts.Broken, 1);
        assert.match(corpus.storage[''].folders.Broken!.messages[0]!.raw, /\0$/);
        // a filter applies to a mutation through the message it was made from
        const filtered = await loadCorpusArchive(file, { mutations: true, filter: 'lang:en' });
        assert.equal(filtered.counts.Broken, 0);
        const broken = await loadCorpusArchive(file, { mutations: true, filter: 'folder:broken' });
        assert.equal(broken.counts.Broken, 1);
        assert.equal(broken.counts.INBOX, 0);
    });

    it('finds messages and their locations', async () => {
        const matches = await findInCorpus(file, ['category:list,category:spam', 'lang:et,lang:ru']);
        assert.deepEqual(
            matches.map(m => [m.id, m.path, m.uid]),
            [
                ['sc-000003', 'Lists', 1],
                ['sc-000005', 'Junk', 2]
            ]
        );
        const loaded = await loadCorpusArchive(file, { filter: 'lang:none' });
        // find covers messages the filter left out
        assert.deepEqual(
            loaded.find('thread:any').map(m => m.id),
            ['sc-000001', 'sc-000002', 'sc-000005', 'sc-000006']
        );
        assert.deepEqual(
            loaded.find('spam:true thread:none'.split(' ')).map(m => m.id),
            ['sc-000004']
        );
        assert.equal(loaded.find().length, ENTRIES.length);
    });

    it('refuses invalid filter terms and archives without a manifest', async () => {
        assert.throws(() => corpusFilter('colour:red'), /Invalid corpus filter "colour:red"/);
        assert.throws(() => corpusFilter('category'), /Invalid corpus filter/);
        assert.throws(() => corpusFilter('category:'), /Invalid corpus filter/);
        assert.throws(() => corpusFilter('constructor:x'), /Invalid corpus filter/);
        assert.throws(() => corpusFilter('__proto__:x'), /Invalid corpus filter/);
        const other = path.join(dir, 'other.tar.gz');
        fs.writeFileSync(other, (await import('./helpers/corpus-fixture.js')).tarGz([{ name: 'x/readme.txt', data: 'hi' }]));
        await assert.rejects(loadCorpusArchive(other), /no manifest\/corpus.jsonl/);
        await assert.rejects(findInCorpus(other), /no manifest\/corpus.jsonl/);
    });
});

describe('corpus cache', () => {
    it('uses the cache directory of the platform', () => {
        const home = os.homedir();
        assert.equal(cacheDir({ IMAPKIT_CACHE_DIR: 'rel/cache' }, 'linux'), path.resolve('rel/cache'));
        assert.equal(cacheDir({}, 'darwin'), path.join(home, 'Library', 'Caches', 'imapkit'));
        assert.equal(cacheDir({ XDG_CACHE_HOME: '/xdg' }, 'linux'), path.join('/xdg', 'imapkit'));
        assert.equal(cacheDir({}, 'linux'), path.join(home, '.cache', 'imapkit'));
        assert.equal(cacheDir({ LOCALAPPDATA: 'C:\\Local' }, 'win32'), path.join('C:\\Local', 'imapkit', 'Cache'));
    });

    it('lists cached versions, newest first', () => {
        const dir = tempDir();
        try {
            assert.deepEqual(cachedVersions(path.join(dir, 'missing')), []);
            for (const version of ['v1.0.2', 'v1.0.10', 'v1.0.9']) {
                fs.writeFileSync(archivePath(version, dir), 'x');
            }
            fs.writeFileSync(archivePath('v2.0.0', dir) + '.part', 'x');
            assert.deepEqual(
                cachedVersions(dir).map(item => item.version),
                ['v1.0.10', 'v1.0.9', 'v1.0.2']
            );
            assert.equal(normalizeVersion('1.0.2'), 'v1.0.2');
            assert.equal(normalizeVersion(' v1.0.2 '), 'v1.0.2');
            // a version is part of a file name
            for (const version of ['../x', 'v1/../../x', 'v1.0.2/x', 'latest', '']) {
                assert.throws(() => normalizeVersion(version), /Invalid corpus version/);
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('corpus download', () => {
    let server: http.Server;
    let base = '';
    const requests: { url: string; range?: string | undefined }[] = [];
    // what the test server does with the archive: ignore Range headers, send other content
    const behavior = { ignoreRange: false, body: ARCHIVE, digest: ('sha256:' + SHA256) as string | null };

    before(
        () =>
            new Promise<void>(resolve => {
                server = http.createServer((req, res) => {
                    requests.push({ url: req.url || '', range: req.headers.range });
                    const url = req.url || '';
                    if (url.startsWith('/repos/')) {
                        const tag = /releases\/(?:tags\/)?(.+)$/.exec(url)?.[1];
                        if (tag === 'v0.0.0') {
                            res.writeHead(404).end('{}');
                            return;
                        }
                        const version = tag === 'latest' ? 'v9.9.9' : tag;
                        res.writeHead(200, { 'content-type': 'application/json' }).end(
                            JSON.stringify({
                                tag_name: version,
                                assets: [
                                    { name: 'other.txt', browser_download_url: base + '/other', size: 1, digest: null },
                                    // v6.6.6 is a release from before the packs
                                    ...(version === 'v6.6.6'
                                        ? []
                                        : [
                                              {
                                                  name: 'synthetic-email-corpus-' + version + '.messages.zst',
                                                  browser_download_url: base + '/pack/' + version,
                                                  size: PACK.length,
                                                  digest: 'sha256:' + PACK_SHA256
                                              }
                                          ]),
                                    {
                                        name: 'synthetic-email-corpus-' + version + '.tar.gz',
                                        browser_download_url: base + '/download/' + version,
                                        size: behavior.body.length,
                                        digest: version === 'v8.8.8' ? null : behavior.digest
                                    }
                                ]
                            })
                        );
                        return;
                    }
                    const body = url.startsWith('/pack/') ? PACK : behavior.body;
                    const range = /^bytes=(\d+)-$/.exec(req.headers.range || '');
                    if (range && !behavior.ignoreRange) {
                        res.writeHead(206).end(body.subarray(Number(range[1])));
                    } else {
                        res.writeHead(200).end(body);
                    }
                });
                server.listen(0, '127.0.0.1', () => {
                    base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
                    resolve();
                });
            })
    );
    after(() => new Promise<void>(resolve => server.close(() => resolve())));

    const release = (): CorpusRelease => ({ version: 'v9.9.9', url: base + '/download/v9.9.9', sha256: SHA256, size: ARCHIVE.length, kind: 'archive' });

    it('resolves the pinned release without a request, others through the GitHub API', async () => {
        requests.length = 0;
        assert.equal(await resolveRelease(undefined, { pack: false }), PINNED_CORPUS);
        assert.equal(await resolveRelease(true, { pack: true }), PINNED_CORPUS_PACK);
        assert.equal(await resolveRelease('1.0.2', { apiBase: base, pack: false }), PINNED_CORPUS);
        // the pack when this runtime can read it
        assert.equal(await resolveRelease(), zstdAvailable() ? PINNED_CORPUS_PACK : PINNED_CORPUS);
        assert.equal(requests.length, 0);
        assert.deepEqual(await resolveRelease('latest', { apiBase: base, pack: false }), release());
        assert.deepEqual(await resolveRelease('latest', { apiBase: base, pack: true }), {
            version: 'v9.9.9',
            url: base + '/pack/v9.9.9',
            sha256: PACK_SHA256,
            size: PACK.length,
            kind: 'pack'
        });
        // a release without a pack
        assert.equal((await resolveRelease('6.6.6', { apiBase: base, pack: true })).kind, 'archive');
        assert.equal((await resolveRelease('7.7.7', { apiBase: base })).version, 'v7.7.7');
        assert.equal(requests.at(-1)!.url, '/repos/postalsys/synthetic-email-corpus/releases/tags/v7.7.7');
        await assert.rejects(resolveRelease('v0.0.0', { apiBase: base }), /Corpus release v0.0.0 does not exist/);
        await assert.rejects(resolveRelease('v8.8.8', { apiBase: base, pack: false }), /has no SHA-256 digest/);
    });

    it('downloads, checks the digest and reports progress', async () => {
        const dir = tempDir();
        try {
            const progress: DownloadProgress[] = [];
            const file = archivePath('v9.9.9', dir);
            await downloadRelease(release(), file, { onProgress: p => progress.push(p) });
            assert.ok(fs.readFileSync(file).equals(ARCHIVE));
            assert.ok(!fs.existsSync(file + '.part'));
            assert.deepEqual(progress.at(-1), { received: ARCHIVE.length, total: ARCHIVE.length });
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('resumes an interrupted download, or starts over when the server ignores the range', async () => {
        for (const ignoreRange of [false, true]) {
            const dir = tempDir();
            try {
                behavior.ignoreRange = ignoreRange;
                requests.length = 0;
                const file = archivePath('v9.9.9', dir);
                fs.writeFileSync(file + '.part', ARCHIVE.subarray(0, 1000));
                await downloadRelease(release(), file);
                assert.equal(requests[0]!.range, 'bytes=1000-');
                assert.ok(fs.readFileSync(file).equals(ARCHIVE), ignoreRange ? 'restarted' : 'resumed');
            } finally {
                behavior.ignoreRange = false;
                fs.rmSync(dir, { recursive: true, force: true });
            }
        }
    });

    it('throws away a download that does not match its digest', async () => {
        const dir = tempDir();
        try {
            const file = archivePath('v9.9.9', dir);
            await assert.rejects(downloadRelease({ ...release(), sha256: '0'.repeat(64) }, file), /does not match its SHA-256 digest/);
            assert.ok(!fs.existsSync(file));
            assert.ok(!fs.existsSync(file + '.part'));
            await assert.rejects(downloadRelease({ ...release(), url: base + '/repos/v0.0.0/releases/v0.0.0' }, file), /failed with 404/);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('uses a cached archive without a request, latest asks GitHub first', async () => {
        const dir = cacheWith();
        try {
            requests.length = 0;
            assert.deepEqual(await ensureCorpus('9.9.9', { dir, apiBase: base }), { version: 'v9.9.9', file: archivePath('v9.9.9', dir), downloaded: false });
            assert.equal(requests.length, 0);
            assert.equal((await ensureCorpus('latest', { dir, apiBase: base })).downloaded, false);
            assert.equal(requests.length, 1);

            const started: string[] = [];
            const fresh = await ensureCorpus('v7.7.7', { dir, apiBase: base, pack: false, onDownload: r => started.push(r.version) });
            assert.equal(fresh.downloaded, true);
            assert.deepEqual(started, ['v7.7.7']);
            const loaded = await loadCorpus({ version: 'v7.7.7', dir, apiBase: base, pack: false, filter: 'id:sc-000007' });
            assert.equal(loaded.version, 'v7.7.7');
            assert.equal(loaded.counts.Bounces, 1);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('downloads the messages pack when the runtime has zstd, and prefers a cached pack', { skip: noZstd }, async () => {
        const dir = cacheWith();
        try {
            const fresh = await ensureCorpus('v7.7.7', { dir, apiBase: base, pack: true });
            assert.deepEqual(fresh, { version: 'v7.7.7', file: archivePath('v7.7.7', dir, 'pack'), downloaded: true });
            assert.ok(fs.readFileSync(fresh.file).equals(PACK));
            // a cached archive is used while there is no pack, without a request
            requests.length = 0;
            assert.equal((await ensureCorpus('v9.9.9', { dir, apiBase: base, pack: true })).file, archivePath('v9.9.9', dir));
            fs.copyFileSync(fresh.file, archivePath('v9.9.9', dir, 'pack'));
            assert.equal((await ensureCorpus('v9.9.9', { dir, apiBase: base, pack: true })).file, archivePath('v9.9.9', dir, 'pack'));
            assert.equal((await ensureCorpus('v9.9.9', { dir, apiBase: base, pack: false })).file, archivePath('v9.9.9', dir));
            assert.equal(requests.length, 0);
            // exact (imapkit corpus pull) downloads the pack although the archive is cached
            const pulled = await ensureCorpus('v8.0.0', { dir: cacheWith('v8.0.0'), apiBase: base, pack: true, exact: true });
            assert.equal(pulled.downloaded, true);
            assert.match(pulled.file, /synthetic-email-corpus-v8\.0\.0\.messages\.zst$/);
            fs.rmSync(path.dirname(pulled.file), { recursive: true, force: true });
            assert.deepEqual(
                cachedVersions(dir).map(item => [item.version, item.kind]),
                [
                    ['v9.9.9', 'pack'],
                    ['v9.9.9', 'archive'],
                    ['v7.7.7', 'pack']
                ]
            );
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('messages pack', { skip: noZstd }, () => {
    const dir = tempDir();
    const file = archivePath('v9.9.9', dir, 'pack');
    after(() => fs.rmSync(dir, { recursive: true, force: true }));
    before(() => {
        fs.writeFileSync(file, PACK);
        fs.writeFileSync(archivePath('v9.9.9', dir), ARCHIVE);
    });

    it('reads the files in index order, stops once done', async () => {
        const read: Record<string, string> = {};
        const names: string[] = [];
        await readPack(
            file,
            name => {
                names.push(name);
                return name.startsWith('messages/');
            },
            (name, data) => {
                read[name] = data.toString('latin1');
            }
        );
        assert.deepEqual(names.slice(0, 3), ['manifest/corpus.jsonl', 'manifest/mutations.jsonl', 'messages/sc-000001.eml']);
        assert.equal(Object.keys(read).length, ENTRIES.length);
        assert.equal(read['messages/sc-000002.eml'], message('sc-000002', 'Wed, 2 Mar 2005 09:00:00 -0500'));
        const some: string[] = [];
        await readPack(
            file,
            name => name.endsWith('.eml'),
            name => some.push(name),
            () => some.length === 2
        );
        assert.deepEqual(some, ['messages/sc-000001.eml', 'messages/sc-000002.eml']);
    });

    it('loads the same storage as the archive', async () => {
        for (const options of [{}, { mutations: true }, { filter: 'lang:ru', mutations: true }]) {
            const fromPack = await loadCorpusArchive(file, options);
            const fromArchive = await loadCorpusArchive(archivePath('v9.9.9', dir), options);
            assert.equal(fromPack.version, 'v9.9.9');
            assert.deepEqual(fromPack.counts, fromArchive.counts);
            assert.deepEqual(fromPack.storage, fromArchive.storage);
        }
    });

    it('reads files that span many read chunks', async () => {
        const large = path.join(dir, 'synthetic-email-corpus-v9.9.7.messages.zst');
        // a large file in the middle and an index of many entries, both span chunks of the stream
        const filler = Array.from({ length: 3000 }, (_, i) => ({ name: 'oracle/x-' + i + '-' + 'y'.repeat(60) + '.json', data: String(i) }));
        const big = 'X'.repeat(700 * 1024) + 'end';
        fs.writeFileSync(
            large,
            corpusPack('v9.9.7', [...filler, { name: 'messages/zz-large.eml', data: big }, { name: 'messages/zz-after.eml', data: 'after' }])
        );
        const read: Record<string, string> = {};
        await readPack(
            large,
            name => name.startsWith('messages/zz-'),
            (name, data) => {
                read[name] = data.toString('latin1');
            }
        );
        assert.equal(read['messages/zz-large.eml'], big);
        assert.equal(read['messages/zz-after.eml'], 'after');
    });

    it('rejects a missing file and an index that does not match the data', async () => {
        await assert.rejects(
            readPack(
                path.join(dir, 'missing.messages.zst'),
                () => true,
                () => {}
            ),
            /ENOENT/
        );
        await assert.rejects(
            readTarGz(
                path.join(dir, 'missing.tar.gz'),
                () => true,
                () => {}
            ),
            /ENOENT/
        );
        const zstd = (await import('node:zlib')) as unknown as { zstdCompressSync: (data: Buffer) => Buffer };
        const index = Buffer.from(
            JSON.stringify({
                version: 'v1',
                files: [
                    { name: 'a', offset: 0, size: 1, mtime: 0 },
                    { name: 'b', offset: 5, size: 1, mtime: 0 }
                ]
            })
        );
        const length = Buffer.alloc(4);
        length.writeUInt32LE(index.length);
        const bad = path.join(dir, 'bad.messages.zst');
        fs.writeFileSync(bad, zstd.zstdCompressSync(Buffer.concat([Buffer.from('SCPACK01'), length, index, Buffer.from('ab')])));
        await assert.rejects(
            readPack(
                bad,
                () => true,
                () => {}
            ),
            /b is not where the index says/
        );
    });

    it('reads an empty file and refuses what is not a pack', async () => {
        const withEmpty = path.join(dir, 'synthetic-email-corpus-v9.9.8.messages.zst');
        fs.writeFileSync(withEmpty, corpusPack('v9.9.8', [{ name: 'messages/zz-empty.eml', data: '' }]));
        const seen: [string, number][] = [];
        await readPack(
            withEmpty,
            name => name.endsWith('empty.eml'),
            (name, data) => seen.push([name, data.length])
        );
        assert.deepEqual(seen, [['messages/zz-empty.eml', 0]]);

        const other = path.join(dir, 'other.messages.zst');
        const zstd = (await import('node:zlib')) as unknown as { zstdCompressSync: (data: Buffer) => Buffer };
        fs.writeFileSync(other, zstd.zstdCompressSync(Buffer.from('NOTAPACK and more text after it')));
        await assert.rejects(
            readPack(
                other,
                () => true,
                () => {}
            ),
            /is not a messages pack/
        );
        fs.writeFileSync(other, zstd.zstdCompressSync(Buffer.from('short')));
        await assert.rejects(
            readPack(
                other,
                () => true,
                () => {}
            ),
            /is not a messages pack/
        );
    });
});

describe('messages pack without zstd', { skip: zstdAvailable() && 'this runtime has zstd' }, () => {
    it('explains that zstd is missing', async () => {
        await assert.rejects(
            readPack(
                'x.messages.zst',
                () => true,
                () => {}
            ),
            /needs zstd/
        );
    });
});

describe('server with the corpus', () => {
    const dir = cacheWith();
    after(() => fs.rmSync(dir, { recursive: true, force: true }));
    let storage: unknown;
    before(async () => {
        storage = (await loadCorpusArchive(archivePath('v9.9.9', dir))).storage;
    });
    const ctx = setupServer(() => ({ plugins: ['SPECIAL-USE'], storage: storage as never }));

    it('serves the mailboxes, Junk with its special-use attribute', (t, done) => {
        ctx.run(['A1 LOGIN testuser testpass', 'A2 LIST "" "*"', 'A3 SELECT Junk', 'A4 UID FETCH 3 (INTERNALDATE)'], output => {
            const resp = output.toString('binary');
            assert.match(resp, /^\* LIST \(\\HasNoChildren \\Junk\) "\/" "?Junk"?\r$/m);
            assert.match(resp, /^\* LIST \(\\HasNoChildren\) "\/" "?Alerts"?\r$/m);
            assert.match(resp, /^\* 3 EXISTS\r$/m);
            assert.match(resp, /^\* 3 FETCH \(INTERNALDATE "06-Apr-2010 08:30:00 \+0000" UID 3\)\r$/m);
            assert.match(resp, /^A4 OK/m);
            done();
        });
    });
});
