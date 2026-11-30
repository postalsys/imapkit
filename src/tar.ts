/**
 * Reads the regular files of a .tar.gz archive as a stream, without extracting anything: ustar entries with their
 * prefix, pax extended headers and GNU long names for long paths. Node-only (node:fs, node:zlib)
 */

import fs from 'node:fs';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream';

/** octal number of a tar header field, or a base-256 number (GNU, for sizes over 8 GB) */
function tarNumber(field: Buffer): number {
    if ((field[0] as number) & 0x80) {
        let value = 0;
        for (let i = 1; i < field.length; i++) {
            value = value * 256 + (field[i] as number);
        }
        return value;
    }
    const text = field.toString('latin1').replace(/\0.*$/s, '').trim();
    return text ? parseInt(text, 8) : 0;
}

function tarString(field: Buffer): string {
    const end = field.indexOf(0);
    return field.toString('utf-8', 0, end < 0 ? field.length : end);
}

/** the `path` record of a pax extended header ("<length> path=<value>\n" records) */
function paxPath(data: Buffer): string | undefined {
    const text = data.toString('utf-8');
    let pos = 0;
    while (pos < text.length) {
        const space = text.indexOf(' ', pos);
        const length = parseInt(text.slice(pos, space), 10);
        if (space < 0 || !length) {
            break;
        }
        const record = text.slice(space + 1, pos + length - 1);
        if (record.startsWith('path=')) {
            return record.slice(5);
        }
        pos += length;
    }
    return undefined;
}

/** entry types that describe the next entry instead of being files: pax, pax global, GNU long name */
const META_TYPES = 'xgL';
/** regular files (a NUL type, old style, reads as 0) and contiguous files */
const FILE_TYPES = '07';

/**
 * Reads the regular files of a .tar.gz archive. `want` decides which entries are read into memory, `onEntry` gets
 * them. Reading stops early once `done` returns true
 *
 * @param file Archive path
 * @param want Called with the path of every file, true to read it
 * @param onEntry Called with the path, the contents and the modification time (seconds) of every wanted file
 * @param done Called after every wanted file, true stops reading
 */
export async function readTarGz(
    file: string,
    want: (name: string) => boolean,
    onEntry: (name: string, data: Buffer, mtime: number) => void,
    done: () => boolean = () => false
): Promise<void> {
    // large chunks: fewer loop turns and fewer headers split between two chunks
    // pipeline passes a read error (a missing file) on to the loop below
    const stream = pipeline(fs.createReadStream(file, { highWaterMark: 256 * 1024 }), zlib.createGunzip({ chunkSize: 256 * 1024 }), () => {});
    let carry: Buffer | null = null;
    // what is being read: a header block, the data of an entry, or the padding after it
    let mode: 'header' | 'data' | 'pad' = 'header';
    let remaining = 0;
    let padding = 0;
    let chunks: Buffer[] | null = null;
    let entry = { name: '', type: '', mtime: 0 };
    // names from pax extended headers and GNU long name entries apply to the next entry
    let nextName: string | undefined;

    const finish = (): boolean => {
        // a single chunk is passed as it is, onEntry copies what it keeps
        const data = !chunks || !chunks.length ? Buffer.alloc(0) : chunks.length === 1 ? (chunks[0] as Buffer) : Buffer.concat(chunks);
        chunks = null;
        if (entry.type === 'x') {
            nextName = paxPath(data) ?? nextName;
            return false;
        }
        if (entry.type === 'L') {
            nextName = tarString(data);
            return false;
        }
        onEntry(entry.name, data, entry.mtime);
        return done();
    };

    try {
        for await (const chunk of stream) {
            const data: Buffer = carry ? Buffer.concat([carry, chunk as Buffer]) : (chunk as Buffer);
            carry = null;
            let pos = 0;
            while (pos < data.length) {
                if (mode === 'header') {
                    if (data.length - pos < 512) {
                        carry = Buffer.from(data.subarray(pos));
                        break;
                    }
                    const header = data.subarray(pos, pos + 512);
                    pos += 512;
                    if (header.every(byte => byte === 0)) {
                        // the end of archive blocks
                        continue;
                    }
                    const type = String.fromCharCode((header[156] as number) || 0x30);
                    const meta = META_TYPES.includes(type);
                    let name = '';
                    if (!meta) {
                        const prefix = header.toString('latin1', 257, 262) === 'ustar' ? tarString(header.subarray(345, 500)) : '';
                        const short = tarString(header.subarray(0, 100));
                        name = nextName || (prefix ? prefix + '/' + short : short);
                        nextName = undefined;
                    }
                    entry = { name, type, mtime: tarNumber(header.subarray(136, 148)) };
                    remaining = tarNumber(header.subarray(124, 136));
                    padding = (512 - (remaining % 512)) % 512;
                    const keep = type === 'x' || type === 'L' || (FILE_TYPES.includes(type) && want(name));
                    chunks = keep ? [] : null;
                    mode = 'data';
                    if (!remaining) {
                        mode = 'header';
                        if (keep && finish()) {
                            return;
                        }
                    }
                } else if (mode === 'data') {
                    const length = Math.min(remaining, data.length - pos);
                    if (chunks) {
                        chunks.push(data.subarray(pos, pos + length));
                    }
                    pos += length;
                    remaining -= length;
                    if (!remaining) {
                        mode = padding ? 'pad' : 'header';
                        if (chunks && finish()) {
                            return;
                        }
                    }
                } else {
                    const length = Math.min(padding, data.length - pos);
                    pos += length;
                    padding -= length;
                    if (!padding) {
                        mode = 'header';
                    }
                }
            }
        }
    } finally {
        stream.destroy();
    }
}
