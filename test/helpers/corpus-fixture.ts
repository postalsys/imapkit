// Small synthetic email corpus archives for the corpus tests: the release layout (`v9.9.9/messages/...`,
// `v9.9.9/manifest/corpus.jsonl`) written as a .tar.gz, with pax and GNU long name entries for the tar reader

import zlib from 'node:zlib';

interface TarFile {
    name: string;
    data?: string | Buffer;
    /** '0' file (default), '5' directory, 'x' pax header, 'L' GNU long name */
    type?: string;
    mtime?: number;
}

function header(name: string, size: number, type: string, mtime: number): Buffer {
    const block = Buffer.alloc(512);
    block.write(name.slice(0, 100), 0, 'utf-8');
    block.write('0000644\0', 100);
    block.write('0000000\0', 108);
    block.write('0000000\0', 116);
    block.write(size.toString(8).padStart(11, '0') + '\0', 124);
    block.write(mtime.toString(8).padStart(11, '0') + '\0', 136);
    block.write(type, 156);
    block.write('ustar\0' + '00', 257, 'latin1');
    // the checksum is computed with the checksum field as spaces
    block.write('        ', 148);
    let sum = 0;
    for (const byte of block) {
        sum += byte;
    }
    block.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    return block;
}

/** a .tar.gz with the files in order */
export function tarGz(files: TarFile[]): Buffer {
    const blocks: Buffer[] = [];
    for (const file of files) {
        const data = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data || '', 'latin1');
        blocks.push(header(file.name, data.length, file.type || '0', file.mtime ?? 1700000000), data, Buffer.alloc((512 - (data.length % 512)) % 512));
    }
    blocks.push(Buffer.alloc(1024));
    return zlib.gzipSync(Buffer.concat(blocks));
}

/** a pax extended header record, `<length> path=<value>\n` with the length counting itself */
function paxRecord(key: string, value: string): string {
    const body = ` ${key}=${value}\n`;
    let length = body.length + 1;
    while (String(length).length + body.length !== length) {
        length = String(length).length + body.length;
    }
    return length + body;
}

export const message = (subject: string, date?: string): string =>
    (date ? 'Date: ' + date + '\r\n' : '') + 'Subject: ' + subject + '\r\nMessage-ID: <' + subject.replace(/\W/g, '') + '@example.com>\r\n\r\nHello\r\n';

/** manifest entries of the fixture, in the shape of manifest/corpus.jsonl */
export const ENTRIES = [
    // a thread that starts in INBOX keeps its list reply there
    { id: 'sc-000001', category: 'personal', language: 'en', spamDerived: false, thread: 'thr-sc-000001', features: ['ct:text/plain'] },
    { id: 'sc-000002', category: 'list', language: 'en', spamDerived: false, thread: 'thr-sc-000001', features: ['ct:text/plain', 'quirk:bare-cr'] },
    { id: 'sc-000003', category: 'list', language: 'et', spamDerived: false, thread: null, features: ['ct:text/plain', 'ew:koi8-r/B'] },
    // from a spam folder, whatever its category says
    { id: 'sc-000004', category: 'business', language: 'en', spamDerived: true, thread: null, features: ['quirk:bare-cr'] },
    // a thread that starts in Junk takes its personal reply along
    { id: 'sc-000005', category: 'spam', language: 'ru', spamDerived: true, thread: 'thr-sc-000005', features: [] },
    { id: 'sc-000006', category: 'personal', language: 'ru', spamDerived: false, thread: 'thr-sc-000005', features: [] },
    { id: 'sc-000007', category: 'bounce', language: 'none', spamDerived: false, thread: null, features: ['size:1'] },
    { id: 'sc-000008', category: 'newsletter', language: 'en', spamDerived: false, thread: null, features: [] }
].map(entry => ({ ...entry, file: 'messages/' + entry.id + '.eml' }));

export const DATES: Record<string, string> = {
    'sc-000001': 'Tue, 1 Mar 2005 16:58:00 +0200',
    'sc-000002': 'Wed, 2 Mar 2005 09:00:00 -0500',
    'sc-000003': 'Thu, 3 Mar 2005 10:00:00 GMT',
    'sc-000005': '5 Apr 2010 08:30:00 +0000',
    'sc-000006': '6 Apr 2010 08:30:00 +0000',
    'sc-000007': 'Fri, 1 Jan 2026 10:00:00 +0100'
};

/**
 * The fixture archive of a version: the messages above (sc-000004 and sc-000008 without a Date header), one
 * mutation, a large asset that is skipped, and pax and GNU long name entries
 */
export function corpusArchive(version = 'v9.9.9'): Buffer {
    const top = version + '/';
    const files: TarFile[] = [{ name: top, type: '5' }];
    files.push({ name: top + 'README.md', data: '# corpus\n' });
    // an asset that is not read, larger than one gzip chunk so that reading it spans chunks
    files.push({ name: top + 'assets/v1/sc-000001/1.png', data: Buffer.alloc(200 * 1024, 7) });
    files.push({ name: top + 'manifest/corpus.jsonl', data: ENTRIES.map(entry => JSON.stringify(entry)).join('\n') + '\n' });
    files.push({
        name: top + 'manifest/mutations.jsonl',
        data: JSON.stringify({ id: 'sc-000003.nul-byte', base: 'sc-000003', mutation: 'nul-byte', file: 'mutations/sc-000003.nul-byte.eml' }) + '\n'
    });
    ENTRIES.forEach((entry, i) => {
        const data = message(entry.id, DATES[entry.id]);
        const name = top + entry.file;
        if (i === 1) {
            // the name comes from a pax header
            files.push({ name: 'PaxHeader/x', type: 'x', data: paxRecord('path', name) });
            files.push({ name: 'shortened', data, mtime: 1600000000 });
        } else if (i === 2) {
            // the name comes from a GNU long name entry
            files.push({ name: '././@LongLink', type: 'L', data: name + '\0' });
            files.push({ name: 'shortened-too', data });
        } else {
            files.push({ name, data, mtime: 1600000000 });
        }
    });
    files.push({ name: top + 'mutations/sc-000003.nul-byte.eml', data: message('broken') + '\0' });
    files.push({ name: top + 'empty.txt', data: '' });
    return tarGz(files);
}

// zstd is in Node.js 22.15 and newer, earlier 22.x releases do not have it
const zstd = zlib as unknown as { zstdCompressSync?: (data: Buffer) => Buffer };

/** true when the runtime can write and read messages packs */
export const HAS_ZSTD = typeof zstd.zstdCompressSync === 'function';

/**
 * A messages pack (the `.messages.zst` release asset) with the same manifests, messages and mutation as
 * corpusArchive(), in the layout of the corpus README: "SCPACK01", index length, JSON index, files
 */
export function corpusPack(version = 'v9.9.9', extra: { name: string; data: string }[] = []): Buffer {
    const files: { name: string; data: Buffer; mtime: number }[] = [
        { name: 'manifest/corpus.jsonl', data: Buffer.from(ENTRIES.map(entry => JSON.stringify(entry)).join('\n') + '\n'), mtime: 1700000000 },
        {
            name: 'manifest/mutations.jsonl',
            data: Buffer.from(
                JSON.stringify({ id: 'sc-000003.nul-byte', base: 'sc-000003', mutation: 'nul-byte', file: 'mutations/sc-000003.nul-byte.eml' }) + '\n'
            ),
            mtime: 1700000000
        },
        ...ENTRIES.map(entry => ({ name: entry.file, data: Buffer.from(message(entry.id, DATES[entry.id]), 'latin1'), mtime: 1600000000 })),
        { name: 'mutations/sc-000003.nul-byte.eml', data: Buffer.from(message('broken') + '\0', 'latin1'), mtime: 1700000000 },
        ...extra.map(item => ({ name: item.name, data: Buffer.from(item.data, 'latin1'), mtime: 1700000000 }))
    ];
    let offset = 0;
    const index = Buffer.from(
        JSON.stringify({
            version,
            files: files.map(file => {
                const entry = { name: file.name, offset, size: file.data.length, mtime: file.mtime };
                offset += file.data.length;
                return entry;
            })
        })
    );
    const length = Buffer.alloc(4);
    length.writeUInt32LE(index.length);
    return zstd.zstdCompressSync!(Buffer.concat([Buffer.from('SCPACK01', 'latin1'), length, index, ...files.map(file => file.data)]));
}
