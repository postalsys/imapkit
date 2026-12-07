// The structure of a message for the control API and the REST API (src/message-structure.ts): the BODYSTRUCTURE is
// the one FETCH sends, the tree gives every part its section number (RFC 3501 section 6.4.5)

import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import imapkit from '../src/server.js';
import { setupServer } from './helpers/index.js';

const fixture = (name: string) => fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'mime', name), 'binary');

describe('message structure', () => {
    const ctx = setupServer(() => ({
        storage: {
            INBOX: {
                messages: [
                    { raw: fixture('nested.eml'), uid: 1 },
                    { raw: 'From: a@example.com\r\nSubject: plain\r\n\r\nline one\r\nline two\r\n', uid: 2 }
                ]
            }
        }
    }));

    it('gives the BODYSTRUCTURE that FETCH sends', async () => {
        const info = ctx.server.control.getMessage('INBOX', 1, { structure: true });
        const fetched = await new Promise<string>(resolve => {
            ctx.run(['A1 LOGIN testuser testpass', 'A2 SELECT INBOX', 'A3 UID FETCH 1 (BODYSTRUCTURE)'], (resp: Buffer | string) =>
                resolve(resp.toString('binary'))
            );
        });
        const line = fetched.split('\r\n').find(text => text.startsWith('* 1 FETCH'))!;
        assert.ok(line.includes('BODYSTRUCTURE ' + info.bodystructure), line);
    });

    it('numbers the parts of a nested message as sections', () => {
        const { structure } = ctx.server.control.getMessage('INBOX', 1, { structure: true });
        const flat: [string, string][] = [];
        const walk = (part: { part: string; type: string; parts?: unknown[] }) => {
            flat.push([part.part, part.type]);
            ((part.parts || []) as (typeof part)[]).forEach(walk);
        };
        walk(structure!);
        assert.deepStrictEqual(flat, [
            ['', 'multipart/mixed'],
            ['1', 'text/plain'],
            ['2', 'message/rfc822'],
            ['', 'multipart/alternative'],
            ['2.1', 'text/plain'],
            ['2.2', 'text/html'],
            ['3', 'image/png']
        ]);
        const png = structure!.parts![2];
        assert.strictEqual(png.encoding, 'base64');
        assert.strictEqual(png.disposition, 'attachment');
        assert.strictEqual(png.filename, 'pixels.png');
        assert.strictEqual(png.id, '<pixels@example.com>');
        assert.strictEqual(structure!.parts![1].description, 'forwarded');
        assert.strictEqual(structure!.parts![0].parameters.charset, 'us-ascii');
        // the CRLF before a boundary belongs to the boundary (RFC 2046 section 5.1.1), so the body is one line
        assert.strictEqual(structure!.parts![0].lines, 1);
    });

    it('makes the body of a single part message section 1', () => {
        const { structure } = ctx.server.control.getMessage('INBOX', 2, { structure: true });
        assert.strictEqual(structure!.part, '1');
        assert.strictEqual(structure!.type, 'text/plain');
        assert.strictEqual(structure!.lines, 2);
        assert.strictEqual(structure!.size, 20);
    });

    it('leaves the structure out unless it is asked for', () => {
        const info = ctx.server.control.getMessage('INBOX', 2);
        assert.strictEqual(info.structure, undefined);
        assert.strictEqual(info.bodystructure, undefined);
    });

    it('serves it over the REST API with ?structure=true', async () => {
        const server = imapkit({ storage: { INBOX: { messages: [{ raw: 'Subject: x\r\n\r\ny\r\n', uid: 1 }] } }, rest: { port: 0 } });
        await server.start();
        try {
            const base = 'http://127.0.0.1:' + (server.restServer!.address() as { port: number }).port;
            const message = (await (await fetch(`${base}/v1/mailboxes/INBOX/messages/1?structure=true`)).json()) as {
                structure: { type: string };
                bodystructure: string;
            };
            assert.strictEqual(message.structure.type, 'text/plain');
            assert.match(message.bodystructure, /^\("TEXT" "PLAIN"/);
            const plain = (await (await fetch(`${base}/v1/mailboxes/INBOX/messages/1`)).json()) as { structure?: unknown };
            assert.strictEqual(plain.structure, undefined);
        } finally {
            await server.stop();
        }
    });
});
