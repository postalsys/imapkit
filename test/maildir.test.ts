// Loading storage from a Maildir++ directory or a directory of .eml files (src/maildir.ts, imapkit --maildir)

import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadMaildir, parseInfoFlags } from '../src/maildir.js';
import { setupServer } from './helpers/index.js';

/** writes files given as { 'relative/path': content } below a new temporary directory */
function fixture(files: Record<string, string>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'imapkit-maildir-'));
    for (const [name, content] of Object.entries(files)) {
        const file = path.join(dir, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        if (name.endsWith('/')) {
            continue;
        }
        fs.writeFileSync(file, content, 'latin1');
    }
    return dir;
}

const message = (subject: string): string => 'Subject: ' + subject + '\r\n\r\nHello\r\n';

describe('loadMaildir', () => {
    const dirs: string[] = [];
    const make = (files: Record<string, string>): string => {
        const dir = fixture(files);
        dirs.push(dir);
        return dir;
    };
    after(() => dirs.forEach(dir => fs.rmSync(dir, { recursive: true, force: true })));

    it('reads the flags of maildir file names', () => {
        assert.deepEqual(parseInfoFlags('1700000000.M1P1.host:2,FRS'), ['\\Flagged', '\\Answered', '\\Seen']);
        assert.deepEqual(parseInfoFlags('1700000000.M1P1.host:2,DTab'), ['\\Draft', '\\Deleted']);
        assert.deepEqual(parseInfoFlags('1700000000.M1P1.host:2,'), []);
        assert.deepEqual(parseInfoFlags('1700000000.M1P1.host'), []);
        assert.deepEqual(parseInfoFlags('1700000000.M1P1.host:2,SS'), ['\\Seen']);
    });

    it('loads a Maildir++ directory with flags, new messages and folders', () => {
        const dir = make({
            'cur/1.host:2,S': message('one'),
            'cur/2.host:2,FR': message('two'),
            'new/3.host': message('three'),
            'tmp/4.host': message('in delivery'),
            '.Sent/cur/1.host:2,S': message('sent'),
            '.Work.Projects/new/1.host': message('project'),
            '.Archive/cur/.hidden': message('hidden'),
            '.NotAMaildir/': ''
        });
        const mtime = new Date('2020-01-02T03:04:05Z');
        fs.utimesSync(path.join(dir, 'cur', '1.host:2,S'), mtime, mtime);

        const storage = loadMaildir(dir);
        const inbox = storage.INBOX.messages || [];
        assert.deepEqual(
            inbox.map(m => [m.raw.split('\r\n')[0], m.flags]),
            [
                ['Subject: one', ['\\Seen']],
                ['Subject: two', ['\\Flagged', '\\Answered']],
                ['Subject: three', ['\\Recent']]
            ]
        );
        assert.equal(inbox[0]?.internaldate.getTime(), mtime.getTime());

        const folders = storage['']?.folders || {};
        assert.equal(storage['']?.separator, '/');
        assert.deepEqual(Object.keys(folders).sort(), ['Archive', 'Sent', 'Work']);
        assert.deepEqual(folders.Archive?.messages, []);
        assert.equal(folders.Sent?.messages?.length, 1);
        // a parent that is not a maildir itself is a \Noselect name
        assert.deepEqual(folders.Work?.flags, ['\\Noselect']);
        assert.equal(folders.Work?.folders?.Projects?.messages?.[0]?.raw, message('project'));
    });

    it('loads a folder whose parent is a maildir too', () => {
        const dir = make({ '.A.B/cur/1.host:2,': message('b'), '.A/cur/1.host:2,': message('a') });
        const folders = loadMaildir(dir)['']?.folders || {};
        assert.equal(folders.A?.flags, undefined);
        assert.equal(folders.A?.messages?.length, 1);
        assert.equal(folders.A?.folders?.B?.messages?.length, 1);
    });

    it('loads a directory of .eml files, subdirectories as mailboxes', () => {
        const dir = make({
            'b.eml': message('b'),
            'a10.eml': message('a10'),
            'a9.EML': message('a9'),
            'README.md': 'not a message',
            'assets/images/x.png': 'not a message',
            'Empty/': '',
            '.hidden.eml': message('hidden'),
            'Work/x.eml': message('work'),
            'Work/Old/y.eml': message('old'),
            'Café & Co/z.eml': message('unicode')
        });
        const storage = loadMaildir(dir);
        assert.deepEqual(
            storage.INBOX.messages?.map(m => m.raw.split('\r\n')[0]),
            ['Subject: a9', 'Subject: a10', 'Subject: b']
        );
        const folders = storage['']?.folders || {};
        // storage names are modified UTF-7 (RFC 3501 section 5.1.3)
        assert.deepEqual(Object.keys(folders).sort(), ['Caf&AOk- &- Co', 'Work']);
        assert.equal(folders.Work?.folders?.Old?.messages?.length, 1);
    });

    it('keeps 8-bit octets as they are', () => {
        const raw = 'Subject: =?utf-8?q?x?=\r\n\r\n\xe4\xf6\xfc\x00\xff\r\n';
        const dir = make({ 'a.eml': raw });
        assert.equal(loadMaildir(dir).INBOX.messages?.[0]?.raw, raw);
    });

    it('converts LF line breaks to CRLF', () => {
        const dir = make({ 'cur/1.host:2,': 'Subject: lf\n\nline 1\nline 2\r\n' });
        assert.equal(loadMaildir(dir).INBOX.messages?.[0]?.raw, 'Subject: lf\r\n\r\nline 1\r\nline 2\r\n');
    });

    it('refuses a missing directory and a subdirectory named INBOX', () => {
        assert.throws(() => loadMaildir(path.join(os.tmpdir(), 'imapkit-no-such-dir-' + Date.now())), /Not a directory/);
        const dir = make({ 'inbox/a.eml': message('a') });
        assert.throws(() => loadMaildir(dir), /INBOX/);
    });
});

describe('server with maildir storage', () => {
    const dir = fixture({
        'cur/1.host:2,S': message('one'),
        'new/2.host': message('two'),
        '.Sent/cur/1.host:2,S': message('sent')
    });
    after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const ctx = setupServer(() => ({ storage: loadMaildir(dir) }));

    it('serves the messages, flags and folders', (t, done) => {
        ctx.run(['A1 LOGIN testuser testpass', 'A2 LIST "" "*"', 'A3 SELECT INBOX', 'A4 FETCH 1:* (FLAGS BODY.PEEK[HEADER.FIELDS (SUBJECT)])'], output => {
            const resp = output.toString('binary');
            assert.match(resp, /^\* LIST \([^)]*\) "\/" "Sent"\r$/m);
            assert.match(resp, /^\* 2 EXISTS\r$/m);
            assert.match(resp, /^\* 1 RECENT\r$/m);
            assert.match(resp, /^\* 1 FETCH \(FLAGS \(\\Seen\) /m);
            assert.match(resp, /^\* 2 FETCH \(FLAGS \(\\Recent\) /m);
            assert.match(resp, /Subject: two/);
            assert.match(resp, /^A4 OK/m);
            done();
        });
    });
});
