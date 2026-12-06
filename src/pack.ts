/**
 * Reads the messages pack of a Synthetic Email Corpus release (`synthetic-email-corpus-<version>.messages.zst`) as
 * a stream, with the interface of readTarGz. After decompressing, the pack holds "SCPACK01", a 4 byte little
 * endian index length, the JSON index `{ version, files: [{ name, offset, size, mtime }] }` and the files back to
 * back in index order. zstd is built into Node.js 22.15 and newer (and Bun and Deno), see zstdAvailable().
 * Node-only (node:fs, node:zlib)
 */

import fs from 'node:fs';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream';
import type { Transform } from 'node:stream';

const PACK_MAGIC = 'SCPACK01';

// zstd is in Node.js 22.15 and newer, earlier 22.x releases do not have it
const zstd = zlib as unknown as { createZstdDecompress?: (options?: { chunkSize?: number }) => Transform };

/** true when this runtime can decompress zstd */
export function zstdAvailable(): boolean {
    return typeof zstd.createZstdDecompress === 'function';
}

interface PackEntry {
    name: string;
    offset: number;
    size: number;
    mtime: number;
}

/**
 * Reads the files of a messages pack. `want` decides which files are read into memory, `onEntry` gets them, and
 * reading stops early once `done` returns true
 *
 * @param file Pack path
 * @param want Called with the path of every file, true to read it
 * @param onEntry Called with the path, the contents and the modification time (seconds) of every wanted file
 * @param done Called after every wanted file, true stops reading
 */
export async function readPack(
    file: string,
    want: (name: string) => boolean,
    onEntry: (name: string, data: Buffer, mtime: number) => void,
    done: () => boolean = () => false
): Promise<void> {
    if (!zstd.createZstdDecompress) {
        throw new Error('Reading ' + file + ' needs zstd, which Node.js has from version 22.15');
    }
    // pipeline passes a read error (a missing file) on to the loop below
    const stream = pipeline(fs.createReadStream(file, { highWaterMark: 256 * 1024 }), zstd.createZstdDecompress({ chunkSize: 256 * 1024 }), () => {});
    // the magic and the index length, then the index, then the files
    let head: Buffer = Buffer.alloc(0);
    let files: PackEntry[] | null = null;
    let current = 0;
    // where the current file starts in the data, the index offsets must follow it
    let position = 0;
    let remaining = 0;
    let chunks: Buffer[] | null = null;

    // moves to the next file, false when there is none
    const next = (): boolean => {
        while (files && current < files.length) {
            const entry = files[current] as PackEntry;
            if (entry.offset !== position) {
                throw new Error(file + ' is not a valid messages pack, ' + entry.name + ' is not where the index says');
            }
            position += entry.size;
            remaining = entry.size;
            chunks = want(entry.name) ? [] : null;
            if (remaining) {
                return true;
            }
            // an empty file
            if (chunks && finish()) {
                return false;
            }
            current++;
        }
        return false;
    };
    const finish = (): boolean => {
        const entry = (files as PackEntry[])[current] as PackEntry;
        const data = !chunks || !chunks.length ? Buffer.alloc(0) : chunks.length === 1 ? (chunks[0] as Buffer) : Buffer.concat(chunks);
        chunks = null;
        onEntry(entry.name, data, entry.mtime);
        return done();
    };

    try {
        for await (const chunk of stream) {
            let data = chunk as Buffer;
            if (!files) {
                head = Buffer.concat([head, data]);
                if (head.length < 12) {
                    continue;
                }
                if (head.toString('latin1', 0, 8) !== PACK_MAGIC) {
                    throw new Error(file + ' is not a messages pack');
                }
                const length = head.readUInt32LE(8);
                if (head.length < 12 + length) {
                    continue;
                }
                files = (JSON.parse(head.toString('utf-8', 12, 12 + length)) as { files: PackEntry[] }).files || [];
                data = head.subarray(12 + length);
                head = Buffer.alloc(0);
                if (!next()) {
                    return;
                }
            }
            let pos = 0;
            while (pos < data.length && current < files.length) {
                const length = Math.min(remaining, data.length - pos);
                if (chunks) {
                    (chunks as Buffer[]).push(data.subarray(pos, pos + length));
                }
                pos += length;
                remaining -= length;
                if (!remaining) {
                    if (chunks && finish()) {
                        return;
                    }
                    current++;
                    if (!next()) {
                        return;
                    }
                }
            }
        }
        if (!files) {
            throw new Error(file + ' is not a messages pack');
        }
    } finally {
        stream.destroy();
    }
}
