/**
 * The synthetic email corpus (https://github.com/postalsys/synthetic-email-corpus) as storage, for
 * `imapkit --corpus` and `imapkit/lib/corpus`.
 *
 * A corpus release has two assets: the full .tar.gz archive and the messages pack (`.messages.zst`, only the
 * messages, the mutations and their manifests in one zstd stream, see pack.ts), which is smaller and loads about
 * twice as fast. The pack is used when the runtime has zstd (Node.js 22.15 and newer, Bun, Deno), the archive
 * otherwise. Either is downloaded once into the cache directory (resumable, checked against its SHA-256 digest
 * before it is used) and read from there without extracting anything to disk.
 *
 * Mailboxes come from the `category` and `spamDerived` fields of `manifest/corpus.jsonl`: personal, business and
 * transactional mail is in INBOX, the other categories in folders of their own, and every message that came from
 * a spam folder in Junk. A thread stays in the mailbox of its first message (the lowest corpus id, the one the
 * thread is named after). UIDs follow the corpus ids within a mailbox and are computed from the whole corpus, so a
 * message keeps its UID when a filter leaves others out. The internal date is the date of the Date header.
 *
 * The module uses node:fs, so it is not part of the package root and the browser bundle.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { formatDateTime, parseHeaderDate, toTimestamp } from './dates.js';
import { normalizeLineBreaks } from './mimeparser.js';
import { readPack, zstdAvailable } from './pack.js';
import { readTarGz } from './tar.js';

export const CORPUS_REPOSITORY = 'postalsys/synthetic-email-corpus';
export const CORPUS_ATTRIBUTION = 'Synthetic Email Corpus by Postal Systems, CC BY 4.0, https://github.com/' + CORPUS_REPOSITORY;

/** A downloadable file of a corpus release: where to get it and the digest to check it against */
export interface CorpusRelease {
    version: string;
    url: string;
    /** hex SHA-256 of the file */
    sha256: string;
    /** octets, for progress */
    size: number;
    /** `pack` for the messages pack, the full archive otherwise */
    kind?: 'pack' | 'archive' | undefined;
}

/** The release `imapkit --corpus` uses, changed together with the ImapKit release that adopts a new one: its archive */
export const PINNED_CORPUS: CorpusRelease = {
    version: 'v1.0.2',
    url: 'https://github.com/' + CORPUS_REPOSITORY + '/releases/download/v1.0.2/synthetic-email-corpus-v1.0.2.tar.gz',
    sha256: '6148083f38aec9aaa992053b53ca30bef74df4f8a8ae271013c4fc4ae714c770',
    size: 442291678,
    kind: 'archive'
};

/** ... and the messages pack of the same release */
export const PINNED_CORPUS_PACK: CorpusRelease = {
    version: 'v1.0.2',
    url: 'https://github.com/' + CORPUS_REPOSITORY + '/releases/download/v1.0.2/synthetic-email-corpus-v1.0.2.messages.zst',
    sha256: '6c548ce05fa665b658729a3059d5d6f0e7ee46a04e76ef5b1209d1eb03148e8e',
    size: 363521925,
    kind: 'pack'
};

/** Mailbox of each category, spam (spamDerived) goes to JUNK_FOLDER whatever its category */
export const CATEGORY_FOLDERS: Record<string, string> = {
    personal: 'INBOX',
    business: 'INBOX',
    transactional: 'INBOX',
    list: 'Lists',
    newsletter: 'Newsletters',
    alert: 'Alerts',
    invitation: 'Invitations',
    bounce: 'Bounces'
};
export const JUNK_FOLDER = 'Junk';
/** the deliberately broken variants, only loaded with the `mutations` option */
export const MUTATIONS_FOLDER = 'Broken';

/** One line of manifest/corpus.jsonl, only the fields used here are typed */
export interface CorpusEntry {
    id: string;
    file: string;
    category: string;
    language: string;
    spamDerived: boolean;
    thread: string | null;
    features: string[];
    [key: string]: unknown;
}

/** One line of manifest/mutations.jsonl */
export interface MutationEntry {
    id: string;
    base: string;
    mutation: string;
    file: string;
    [key: string]: unknown;
}

/** Where a corpus message is served */
export interface CorpusLocation {
    path: string;
    uid: number;
}

interface CorpusMessage {
    raw: string;
    uid: number;
    internaldate: string | Date;
}

interface CorpusMailbox {
    messages: CorpusMessage[];
    uidnext: number;
    'special-use'?: string;
}

/** The storage option, INBOX and the "" namespace with the other mailboxes */
export interface CorpusStorage {
    INBOX: CorpusMailbox;
    '': { separator: string; folders: Record<string, CorpusMailbox> };
}

export interface FetchOptions {
    /** fetch implementation, the global fetch by default */
    fetch?: typeof fetch | undefined;
    /** base URL of the GitHub API, for tests */
    apiBase?: string | undefined;
}

/**
 * The cache directory of downloaded corpus archives: IMAPKIT_CACHE_DIR, or the cache directory of the platform
 *
 * @param env Environment variables
 * @param platform Platform name
 * @returns Absolute path, not created
 */
export function cacheDir(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): string {
    if (env.IMAPKIT_CACHE_DIR) {
        return path.resolve(env.IMAPKIT_CACHE_DIR);
    }
    const home = os.homedir();
    if (platform === 'darwin') {
        return path.join(home, 'Library', 'Caches', 'imapkit');
    }
    if (platform === 'win32') {
        return path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'imapkit', 'Cache');
    }
    return path.join(env.XDG_CACHE_HOME || path.join(home, '.cache'), 'imapkit');
}

/** `1.0.2` and `v1.0.2` name the same release. A version becomes part of a file name, so it can not have a path */
export function normalizeVersion(version: string): string {
    const value = String(version).trim();
    if (!/^v?\d[\w.+-]*$/.test(value) || value.includes('..')) {
        throw new Error('Invalid corpus version "' + value + '", use a release version like ' + PINNED_CORPUS.version + ' or latest');
    }
    return /^\d/.test(value) ? 'v' + value : value;
}

// file names of the archives and packs in the cache, and of the parts of interrupted downloads
const ARCHIVE_NAME = /^synthetic-email-corpus-(v.+?)\.(tar\.gz|messages\.zst)(\.part)?$/;
const KIND_SUFFIX = { archive: '.tar.gz', pack: '.messages.zst' };

/** A cached corpus file */
export interface CachedCorpus {
    version: string;
    file: string;
    size: number;
    kind: 'pack' | 'archive';
}

/** path of the cached archive of a version, or with `kind: 'pack'` of its messages pack */
export function archivePath(version: string, dir: string = cacheDir(), kind: 'pack' | 'archive' = 'archive'): string {
    return path.join(dir, 'synthetic-email-corpus-' + normalizeVersion(version) + KIND_SUFFIX[kind]);
}

/** the archives and packs in the cache, and with `partial` the parts of interrupted downloads */
function cacheFiles(dir: string, partial: boolean): (CachedCorpus & { partial: boolean })[] {
    let names: string[];
    try {
        names = fs.readdirSync(dir);
    } catch {
        return [];
    }
    return names
        .map(name => ARCHIVE_NAME.exec(name))
        .filter((match): match is RegExpExecArray => !!match && (partial || !match[3]))
        .map(match => {
            const file = path.join(dir, match[0]);
            const kind = match[2] === 'tar.gz' ? 'archive' : 'pack';
            return { version: match[1] as string, file, size: fs.statSync(file).size, kind, partial: !!match[3] };
        });
}

/** The cached archives and packs, newest version first, a pack before the archive of the same version */
export function cachedVersions(dir: string = cacheDir()): CachedCorpus[] {
    const collator = new Intl.Collator('en', { numeric: true });
    return cacheFiles(dir, false)
        .map(({ version, file, size, kind }) => ({ version, file, size, kind }))
        .sort((a, b) => collator.compare(b.version, a.version) || (a.kind === 'pack' ? -1 : 1));
}

/**
 * Removes cached archives and the parts of interrupted downloads
 *
 * @param versions Versions to remove, all when empty
 * @param dir Cache directory
 * @returns The removed files and their total size
 */
export function removeCached(
    versions: string[] = [],
    dir: string = cacheDir()
): { removed: { version: string; kind: 'pack' | 'archive'; partial: boolean }[]; size: number } {
    const wanted = versions.map(normalizeVersion);
    const files = cacheFiles(dir, true).filter(item => !wanted.length || wanted.includes(item.version));
    files.forEach(item => fs.rmSync(item.file, { force: true }));
    return { removed: files.map(({ version, kind, partial }) => ({ version, kind, partial })), size: files.reduce((sum, item) => sum + item.size, 0) };
}

/**
 * Finds the file to download of a release: no version (or true) is the pinned release, `latest` and other
 * versions are looked up on GitHub. The messages pack when `pack` is true and the release has one, the archive
 * otherwise
 *
 * @param version Version, `latest`, or nothing for the pinned release
 * @param options fetch, API base URL and `pack` (default: true when this runtime has zstd)
 * @returns The file with its download URL and digest
 */
export async function resolveRelease(version?: string | boolean, options: FetchOptions & { pack?: boolean | undefined } = {}): Promise<CorpusRelease> {
    const pack = options.pack ?? zstdAvailable();
    const pinned = pack ? PINNED_CORPUS_PACK : PINNED_CORPUS;
    if (version === undefined || version === true || version === '' || version === false) {
        return pinned;
    }
    const wanted = version === 'latest' ? 'latest' : normalizeVersion(version);
    if (wanted === PINNED_CORPUS.version) {
        return pinned;
    }
    const doFetch = options.fetch || fetch;
    const api =
        (options.apiBase || 'https://api.github.com') + '/repos/' + CORPUS_REPOSITORY + '/releases/' + (wanted === 'latest' ? 'latest' : 'tags/' + wanted);
    const res = await doFetch(api, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'imapkit' } });
    if (!res.ok) {
        throw new Error(res.status === 404 ? 'Corpus release ' + wanted + ' does not exist' : 'GitHub API answered ' + res.status + ' for ' + api);
    }
    const release = (await res.json()) as { tag_name: string; assets: { name: string; browser_download_url: string; digest?: string | null; size: number }[] };
    const find = (suffix: string) => (release.assets || []).find(item => item.name.startsWith('synthetic-email-corpus-') && item.name.endsWith(suffix));
    // releases before v1.0.2 have no pack
    const packAsset = pack ? find(KIND_SUFFIX.pack) : undefined;
    const asset = packAsset || find(KIND_SUFFIX.archive);
    if (!asset) {
        throw new Error('Corpus release ' + release.tag_name + ' has no archive');
    }
    // the digest GitHub computed when the asset was uploaded, a download without one can not be checked
    const digest = /^sha256:([0-9a-f]{64})$/.exec(asset.digest || '');
    if (!digest) {
        throw new Error('Corpus release ' + release.tag_name + ' has no SHA-256 digest to check the download against');
    }
    return { version: release.tag_name, url: asset.browser_download_url, sha256: digest[1] as string, size: asset.size, kind: packAsset ? 'pack' : 'archive' };
}

/** Progress of a download, `received` counts the octets of an earlier interrupted download too */
export interface DownloadProgress {
    received: number;
    total: number;
}

/** SHA-256 of a file so far (the part an interrupted download left) */
async function hashFile(file: string, hash: crypto.Hash): Promise<number> {
    let size = 0;
    for await (const chunk of fs.createReadStream(file)) {
        hash.update(chunk as Buffer);
        size += (chunk as Buffer).length;
    }
    return size;
}

/**
 * Downloads a release into `file`. The data goes to `file.part` first, an interrupted download resumes from there
 * (HTTP Range), and the file gets its name only after its SHA-256 digest matched
 *
 * @param release Release to download
 * @param file Destination path
 * @param options fetch, and `onProgress` called for every chunk
 */
export async function downloadRelease(
    release: CorpusRelease,
    file: string,
    options: FetchOptions & { onProgress?: ((progress: DownloadProgress) => void) | undefined } = {}
): Promise<void> {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const part = file + '.part';
    let hash = crypto.createHash('sha256');
    let received = fs.existsSync(part) ? await hashFile(part, hash) : 0;

    const doFetch = options.fetch || fetch;
    const headers: Record<string, string> = { 'user-agent': 'imapkit' };
    if (received) {
        headers.range = 'bytes=' + received + '-';
    }
    const res = await doFetch(release.url, { headers });
    if (!res.ok || !res.body) {
        throw new Error('Download of ' + release.url + ' failed with ' + res.status);
    }
    if (received && res.status !== 206) {
        // the server sent the whole file, start over
        received = 0;
        hash = crypto.createHash('sha256');
    }
    const output = fs.createWriteStream(part, { flags: received ? 'a' : 'w' });
    try {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
            hash.update(chunk);
            received += chunk.length;
            if (!output.write(chunk)) {
                await once(output, 'drain');
            }
            options.onProgress?.({ received, total: release.size || received });
        }
    } finally {
        output.end();
        await once(output, 'close');
    }
    const actual = hash.digest('hex');
    if (actual !== release.sha256) {
        fs.rmSync(part, { force: true });
        throw new Error('Downloaded corpus ' + release.version + ' does not match its SHA-256 digest (' + actual + ', expected ' + release.sha256 + ')');
    }
    fs.renameSync(part, file);
}

/** the cached pack or archive of a version, the pack first when it can be read, with `exact` only that one */
function cachedFile(version: string, dir: string, pack: boolean, exact = false): string | null {
    const kinds: ('pack' | 'archive')[] = pack ? (exact ? ['pack'] : ['pack', 'archive']) : ['archive'];
    for (const kind of kinds) {
        const file = archivePath(version, dir, kind);
        if (fs.existsSync(file)) {
            return file;
        }
    }
    return null;
}

/**
 * Returns the cached pack or archive of a corpus version, downloading it when neither is cached: the pack when the
 * runtime has zstd, the archive otherwise. A cached file is used without a network request, except for `latest`,
 * which has to ask GitHub which version that is
 *
 * @param version Version, `latest`, or nothing for the pinned release
 * @param options cache directory, fetch, `pack` (default: true when this runtime has zstd), `exact` (true:
 *   download the pack even when the archive is cached), `onDownload` called before a download starts, `onProgress`
 * @returns `{ version, file, downloaded }`
 */
export async function ensureCorpus(
    version?: string | boolean,
    options: FetchOptions & {
        dir?: string | undefined;
        pack?: boolean | undefined;
        exact?: boolean | undefined;
        onDownload?: ((release: CorpusRelease, file: string) => void) | undefined;
        onProgress?: ((progress: DownloadProgress) => void) | undefined;
    } = {}
): Promise<{ version: string; file: string; downloaded: boolean }> {
    const dir = options.dir || cacheDir();
    const pack = options.pack ?? zstdAvailable();
    if (version !== 'latest') {
        const name = typeof version === 'string' && version ? normalizeVersion(version) : PINNED_CORPUS.version;
        const cached = cachedFile(name, dir, pack, options.exact);
        if (cached) {
            return { version: name, file: cached, downloaded: false };
        }
    }
    const release = await resolveRelease(version, { ...options, pack });
    const cached = cachedFile(release.version, dir, pack, options.exact && release.kind === 'pack');
    if (cached) {
        return { version: release.version, file: cached, downloaded: false };
    }
    const file = archivePath(release.version, dir, release.kind || 'archive');
    options.onDownload?.(release, file);
    await downloadRelease(release, file, options);
    return { version: release.version, file, downloaded: true };
}

/**
 * Reads the files of a messages pack or a corpus archive by their path in the release (`messages/sc-000001.eml`;
 * the archive has them below a top directory, `v1.0.2/messages/...`), see readPack and readTarGz
 */
function readArchive(
    file: string,
    want: (name: string) => boolean,
    onEntry: (name: string, data: Buffer, mtime: number) => void,
    done?: () => boolean
): Promise<void> {
    if (file.endsWith(KIND_SUFFIX.pack)) {
        return readPack(file, want, onEntry, done);
    }
    const relative = (name: string) => name.slice(name.indexOf('/') + 1);
    return readTarGz(
        file,
        name => name.includes('/') && want(relative(name)),
        (name, data, mtime) => onEntry(relative(name), data, mtime),
        done
    );
}

/** keys of filter terms that match manifest fields, the others match feature tags (`quirk:bare-cr`) */
const FIELD_KEYS: Record<string, (entry: CorpusEntry, folder: string) => string[]> = {
    id: entry => [entry.id],
    category: entry => [entry.category],
    lang: entry => [entry.language],
    language: entry => [entry.language],
    thread: entry => (entry.thread ? [entry.thread, 'any'] : ['none']),
    spam: entry => [entry.spamDerived ? 'true' : 'false'],
    // mailbox names match in any case
    folder: (entry, folder) => [folder.toLowerCase()]
};
const FEATURE_KEYS = ['ct', 'cs', 'cte', 'ew', 'ext', 'size', 'quirk'];

/**
 * Builds a filter from terms like `category:spam`, `lang:et`, `quirk:bare-cr`. Terms with the same key are
 * alternatives, terms with different keys must all match
 *
 * @param terms Filter terms, comma separated strings are split
 * @returns Test function for manifest entries and their mailbox
 */
export function corpusFilter(terms: string | string[] | undefined): (entry: CorpusEntry, folder: string) => boolean {
    const groups = new Map<string, Set<string>>();
    ([] as string[])
        .concat(terms || [])
        .flatMap(term => String(term).split(','))
        .map(term => term.trim())
        .filter(Boolean)
        .forEach(term => {
            const split = term.indexOf(':');
            const key = term.slice(0, split).toLowerCase();
            const value = term.slice(split + 1);
            if (split < 1 || !value || !(Object.hasOwn(FIELD_KEYS, key) || FEATURE_KEYS.includes(key))) {
                throw new Error(
                    'Invalid corpus filter "' + term + '", use key:value with ' + Object.keys(FIELD_KEYS).concat(FEATURE_KEYS).join(', ') + ' as the key'
                );
            }
            const field = Object.hasOwn(FIELD_KEYS, key);
            (groups.get(key) || groups.set(key, new Set()).get(key)!).add(key === 'folder' ? value.toLowerCase() : field ? value : key + ':' + value);
        });
    return (entry, folder) =>
        [...groups].every(([key, values]) => {
            const have = Object.hasOwn(FIELD_KEYS, key) ? FIELD_KEYS[key]!(entry, folder) : entry.features || [];
            return have.some(value => values.has(value));
        });
}

/** mailbox of a message by itself, a thread uses the one of its first message */
function folderOf(entry: CorpusEntry): string {
    return entry.spamDerived ? JUNK_FOLDER : (Object.hasOwn(CATEGORY_FOLDERS, entry.category) && CATEGORY_FOLDERS[entry.category]) || 'INBOX';
}

const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Places every message of the manifest: its mailbox and UID. Computed from the whole manifest, so the result does
 * not depend on a filter
 *
 * @param entries Lines of manifest/corpus.jsonl
 * @param mutations Lines of manifest/mutations.jsonl, placed in MUTATIONS_FOLDER
 * @returns Location by corpus id (and mutation id)
 */
export function placeMessages(entries: CorpusEntry[], mutations: MutationEntry[] = []): Map<string, CorpusLocation> {
    const sorted = [...entries].sort(byId);
    // the first message of a thread decides where the thread goes
    const threadFolders = new Map<string, string>();
    sorted.forEach(entry => {
        if (entry.thread && !threadFolders.has(entry.thread)) {
            threadFolders.set(entry.thread, folderOf(entry));
        }
    });
    const uids = new Map<string, number>();
    const next = (folder: string) => {
        const uid = (uids.get(folder) || 0) + 1;
        uids.set(folder, uid);
        return uid;
    };
    const locations = new Map<string, CorpusLocation>();
    sorted.forEach(entry => {
        const folder = (entry.thread && threadFolders.get(entry.thread)) || folderOf(entry);
        locations.set(entry.id, { path: folder, uid: next(folder) });
    });
    [...mutations].sort(byId).forEach(entry => locations.set(entry.id, { path: MUTATIONS_FOLDER, uid: next(MUTATIONS_FOLDER) }));
    return locations;
}

/** the internal date of a message: its Date header in the zone of the header, the time of the archive entry without one */
function internalDate(raw: string, mtime: number): string | Date {
    const end = raw.indexOf('\r\n\r\n');
    const match = /^date:([^\r\n]*(?:\r\n[ \t][^\r\n]*)*)/im.exec(end < 0 ? raw : raw.slice(0, end));
    const date = match ? parseHeaderDate((match[1] as string).replace(/\r\n/g, ' ')) : null;
    if (!date || date.year > 9999) {
        return new Date(mtime * 1000);
    }
    return formatDateTime(date) || new Date(toTimestamp(date));
}

/** A corpus loaded from its archive */
export interface LoadedCorpus {
    version: string;
    /** the storage option for imapkit() */
    storage: CorpusStorage;
    /** messages by mailbox, of the storage */
    counts: Record<string, number>;
    /** every message of the corpus, also those a filter left out */
    entries: CorpusEntry[];
    /** where every message is served, also those a filter left out */
    locations: Map<string, CorpusLocation>;
    /** manifest entries with their location that match filter terms (see corpusFilter) */
    find(terms?: string | string[]): (CorpusEntry & CorpusLocation)[];
}

function parseJsonl<T>(data: Buffer): T[] {
    return data
        .toString('utf-8')
        .split('\n')
        .filter(line => line.trim())
        .map(line => JSON.parse(line) as T);
}

function requireManifest(file: string, entries: CorpusEntry[] | null): CorpusEntry[] {
    if (!entries) {
        throw new Error(file + ' is not a corpus archive, it has no manifest/corpus.jsonl');
    }
    return entries;
}

/**
 * Reads only the manifest of a corpus archive, enough to find messages and their locations
 *
 * @param file Archive path
 * @returns Manifest entries
 */
export async function readManifest(file: string): Promise<CorpusEntry[]> {
    let entries: CorpusEntry[] | null = null;
    await readArchive(
        file,
        name => name === 'manifest/corpus.jsonl',
        (name, data) => {
            entries = parseJsonl<CorpusEntry>(data);
        },
        () => entries !== null
    );
    return requireManifest(file, entries);
}

/** find() over manifest entries and their locations */
function finder(entries: CorpusEntry[], locations: Map<string, CorpusLocation>) {
    return (terms?: string | string[]) => {
        const matches = corpusFilter(terms);
        return entries
            .filter(entry => matches(entry, locations.get(entry.id)?.path || ''))
            .map(entry => Object.assign({}, entry, locations.get(entry.id)))
            .sort(byId);
    };
}

/**
 * Finds messages in a corpus archive by filter terms, without loading the messages
 *
 * @param file Archive path
 * @param terms Filter terms, see corpusFilter
 * @returns Matching manifest entries with their mailbox and UID
 */
export async function findInCorpus(file: string, terms?: string | string[]): Promise<(CorpusEntry & CorpusLocation)[]> {
    const entries = await readManifest(file);
    return finder(entries, placeMessages(entries))(terms);
}

/**
 * Loads a corpus archive as storage
 *
 * @param file Archive path (see ensureCorpus)
 * @param options `filter` terms (see corpusFilter), `mutations: true` adds the broken variants as MUTATIONS_FOLDER
 * @returns The storage and the manifest with every message's location
 */
export async function loadCorpusArchive(
    file: string,
    options: { filter?: string | string[] | undefined; mutations?: boolean | undefined; version?: string | undefined } = {}
): Promise<LoadedCorpus> {
    const matches = corpusFilter(options.filter);
    let entries: CorpusEntry[] | null = null;
    let mutations: MutationEntry[] | null = options.mutations ? null : [];
    // the message files to load, known once the manifests are read. A release archive has them before the
    // messages, so the other messages are skipped without decoding them, and reading stops after the last one
    let selected: Set<string> | null = null;
    let locations: Map<string, CorpusLocation> = new Map();
    const sources = new Map<string, { raw: string; mtime: number }>();
    const isMessage = (name: string) => /^messages\/[^/]+\.eml$/.test(name) || (!!options.mutations && /^mutations\/[^/]+\.eml$/.test(name));

    const select = () => {
        locations = placeMessages(entries!, mutations!);
        const byIdEntry = new Map(entries!.map(entry => [entry.id, entry]));
        selected = new Set();
        for (const entry of entries!) {
            if (matches(entry, locations.get(entry.id)!.path)) {
                selected.add(entry.file);
            }
        }
        for (const mutation of mutations!) {
            // a filter applies to a mutation through the message it was made from
            const base = byIdEntry.get(mutation.base);
            if (base && matches(base, MUTATIONS_FOLDER)) {
                selected.add(mutation.file);
            }
        }
        for (const name of sources.keys()) {
            if (!selected.has(name)) {
                sources.delete(name);
            }
        }
    };

    await readArchive(
        file,
        name =>
            name === 'manifest/corpus.jsonl' ||
            (!!options.mutations && name === 'manifest/mutations.jsonl') ||
            (isMessage(name) && (!selected || selected.has(name))),
        (name, data, mtime) => {
            if (name === 'manifest/corpus.jsonl') {
                entries = parseJsonl<CorpusEntry>(data);
            } else if (name === 'manifest/mutations.jsonl') {
                mutations = parseJsonl<MutationEntry>(data);
            } else {
                sources.set(name, { raw: normalizeLineBreaks(data.toString('latin1')), mtime });
            }
            if (!selected && entries && mutations) {
                select();
            }
        },
        () => !!selected && sources.size === selected.size
    );
    const manifest = requireManifest(file, entries);
    mutations = mutations || [];
    if (!selected) {
        select();
    }

    const folders: Record<string, CorpusMailbox> = {};
    const mailbox = (folder: string): CorpusMailbox => (folders[folder] = folders[folder] || { messages: [], uidnext: 1 });
    // every mailbox exists, also when a filter leaves it empty, so the tree does not depend on the filter
    ['INBOX', ...new Set(Object.values(CATEGORY_FOLDERS)), JUNK_FOLDER].forEach(mailbox);
    if (options.mutations) {
        mailbox(MUTATIONS_FOLDER);
    }
    const fileOf = new Map<string, string>([...manifest, ...mutations].map(entry => [entry.id, entry.file]));
    // locations are in UID order within every mailbox
    for (const [id, location] of locations) {
        const target = mailbox(location.path);
        // UIDNEXT counts the messages a filter left out too, so UIDs do not depend on the filter
        target.uidnext = location.uid + 1;
        const source = sources.get(fileOf.get(id)!);
        if (source) {
            target.messages.push({ raw: source.raw, uid: location.uid, internaldate: internalDate(source.raw, source.mtime) });
        }
    }

    const { INBOX: inbox, ...others } = folders;
    (others[JUNK_FOLDER] as CorpusMailbox)['special-use'] = '\\Junk';
    return {
        version: options.version || ARCHIVE_NAME.exec(path.basename(file))?.[1] || '',
        storage: { INBOX: inbox as CorpusMailbox, '': { separator: '/', folders: others } },
        counts: Object.fromEntries(Object.entries(folders).map(([name, folder]) => [name, folder.messages.length])),
        entries: manifest,
        locations,
        find: finder(manifest, locations)
    };
}

/**
 * Downloads the corpus when needed and loads it as storage: `imapkit({ storage: (await loadCorpus()).storage })`
 *
 * @param options version (`latest`, `v1.0.2`, nothing for the pinned one), filter, mutations, cache directory and
 *   the download callbacks of ensureCorpus
 * @returns The loaded corpus
 */
export async function loadCorpus(
    options: Parameters<typeof ensureCorpus>[1] & {
        version?: string | boolean | undefined;
        filter?: string | string[] | undefined;
        mutations?: boolean | undefined;
    } = {}
): Promise<LoadedCorpus> {
    const { version, file } = await ensureCorpus(options.version, options);
    return loadCorpusArchive(file, { filter: options.filter, mutations: options.mutations, version });
}

export default loadCorpus;
