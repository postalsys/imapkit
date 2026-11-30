/**
 * Builds a storage object from mail files on disk, for `imapkit --maildir=<path>` and `imapkit/lib/maildir`.
 *
 * Two layouts are recognized:
 *
 * - Maildir++ (a directory with `cur` or `new`, or with `.Name` maildir folders): the messages of `new` and `cur`
 *   go to INBOX, every `.Name` / `.Name.Sub` subdirectory that is itself a maildir becomes the mailbox
 *   `Name` / `Name/Sub`.
 *   Flags come from the `:2,` info of the file name, messages in `new` are `\Recent`.
 * - A plain directory: its `*.eml` files go to INBOX, every subdirectory with `*.eml` files somewhere below it
 *   becomes a mailbox of the same name (recursively).
 *
 * The internal date of a message is the modification time of its file (as Dovecot does for maildir), and line
 * breaks are converted to CRLF. Files are read once, the server never writes to the directory. The module uses node:fs, so it is not part of the
 * package root and the browser bundle.
 */

import fs from 'node:fs';
import path from 'node:path';
import { encodeMailboxName } from './mailbox-name.js';
import { normalizeLineBreaks } from './mimeparser.js';

interface MaildirMessage {
    raw: string;
    flags: string[];
    internaldate: Date;
}

interface MaildirFolder {
    flags?: string[];
    messages?: MaildirMessage[];
    folders?: Record<string, MaildirFolder>;
    /** set on the namespace */
    separator?: string;
}

/** the storage option: INBOX and, with folders, the "" namespace */
export interface MaildirStorage {
    [namespace: string]: MaildirFolder;
    INBOX: MaildirFolder;
}

/** maildir info flags (https://cr.yp.to/proto/maildir.html), lowercase letters are keywords and are skipped */
const INFO_FLAGS: Record<string, string> = {
    D: '\\Draft',
    F: '\\Flagged',
    R: '\\Answered',
    S: '\\Seen',
    T: '\\Deleted'
};

// numbers in file names sort as numbers (`a9` before `a10`). One collator: localeCompare() with options sets up
// a new one for every comparison
const collator = new Intl.Collator('en', { numeric: true });

/** entries of a directory sorted by name, the hidden ones (`.Name`) only when asked for */
function entries(dir: string, hidden = false): fs.Dirent[] {
    return fs
        .readdirSync(dir, { withFileTypes: true })
        .filter(entry => hidden || !entry.name.startsWith('.'))
        .sort((a, b) => collator.compare(a.name, b.name));
}

function isDirectory(dir: string): boolean {
    try {
        return fs.statSync(dir).isDirectory();
    } catch {
        return false;
    }
}

function isMaildir(dir: string): boolean {
    return isDirectory(path.join(dir, 'cur')) || isDirectory(path.join(dir, 'new'));
}

/**
 * Reads a message as a binary string (one character per octet), the form the server keeps it in. Maildir files
 * usually have LF line breaks, the server serves CRLF, so they are converted here once: otherwise the parsed
 * form of every message would be kept next to the source
 */
function readMessage(file: string, flags: string[]): MaildirMessage {
    const fd = fs.openSync(file, 'r');
    try {
        return { raw: normalizeLineBreaks(fs.readFileSync(fd, 'latin1')), flags, internaldate: fs.fstatSync(fd).mtime };
    } finally {
        fs.closeSync(fd);
    }
}

/** flags of a maildir file name, `<unique>:2,<flags>` */
export function parseInfoFlags(name: string): string[] {
    const info = /:2,([^:]*)$/.exec(name);
    if (!info) {
        return [];
    }
    return [...new Set(info[1])].filter(letter => INFO_FLAGS[letter]).map(letter => INFO_FLAGS[letter] as string);
}

function readMaildirMessages(dir: string): MaildirMessage[] {
    const messages: MaildirMessage[] = [];
    for (const sub of ['cur', 'new']) {
        const subdir = path.join(dir, sub);
        if (!isDirectory(subdir)) {
            continue;
        }
        for (const entry of entries(subdir)) {
            if (entry.isFile()) {
                const flags = parseInfoFlags(entry.name);
                messages.push(readMessage(path.join(subdir, entry.name), sub === 'new' ? flags.concat('\\Recent') : flags));
            }
        }
    }
    return messages;
}

/** adds a folder at `names` below `folders`, missing parents become \Noselect names */
function addFolder(folders: Record<string, MaildirFolder>, names: string[], folder: MaildirFolder): void {
    let level = folders;
    names.slice(0, -1).forEach(name => {
        level[name] = level[name] || { flags: ['\\Noselect'] };
        const parent = level[name];
        parent.folders = parent.folders || {};
        level = parent.folders;
    });
    const name = names[names.length - 1] as string;
    // a parent added before as \Noselect keeps the children it already has
    folder.folders = Object.assign(level[name]?.folders || {}, folder.folders);
    level[name] = folder;
}

/** the `.Name` subdirectories of a Maildir++ root that are maildirs */
function maildirFolders(dir: string): string[] {
    return entries(dir, true)
        .filter(entry => entry.isDirectory() && /^\.[^.]/.test(entry.name) && isMaildir(path.join(dir, entry.name)))
        .map(entry => entry.name);
}

function loadMaildirPlusPlus(dir: string, subfolders: string[]): MaildirStorage {
    const storage: MaildirStorage = { INBOX: { messages: readMaildirMessages(dir) } };
    const folders: Record<string, MaildirFolder> = {};
    subfolders.forEach(name => {
        const names = name.slice(1).split('.');
        if (names.some(part => !part)) {
            throw new Error('Invalid maildir folder name ' + name);
        }
        addFolder(folders, names, { messages: readMaildirMessages(path.join(dir, name)) });
    });
    if (subfolders.length) {
        storage[''] = { separator: '/', folders };
    }
    return storage;
}

/** the *.eml files of a directory and its subdirectories as folders, subdirectories without any are left out */
function loadEmlDirectory(dir: string): { messages: MaildirMessage[]; folders?: Record<string, MaildirFolder> } {
    const messages: MaildirMessage[] = [];
    let folders: Record<string, MaildirFolder> | undefined;
    for (const entry of entries(dir)) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            const child = loadEmlDirectory(file);
            if (child.messages.length || child.folders) {
                folders = folders || {};
                // storage keeps modified UTF-7 names (RFC 3501 section 5.1.3)
                folders[encodeMailboxName(entry.name)] = child;
            }
        } else if (entry.isFile() && /\.eml$/i.test(entry.name)) {
            messages.push(readMessage(file, []));
        }
    }
    return folders ? { messages, folders } : { messages };
}

/**
 * Builds the storage object of a Maildir++ directory or of a directory of .eml files
 *
 * @param dir Directory to read
 * @returns Storage with INBOX and, for subfolders, the "" namespace with "/" as separator
 */
export function loadMaildir(dir: string): MaildirStorage {
    if (!isDirectory(dir)) {
        throw new Error('Not a directory: ' + dir);
    }
    // a Maildir++ root has cur and new, or at least maildir folders (an INBOX that was never delivered to)
    const subfolders = maildirFolders(dir);
    if (isMaildir(dir) || subfolders.length) {
        return loadMaildirPlusPlus(dir, subfolders);
    }
    const { messages, folders } = loadEmlDirectory(dir);
    const storage: MaildirStorage = { INBOX: { messages } };
    if (folders) {
        if (Object.keys(folders).some(name => name.toUpperCase() === 'INBOX')) {
            throw new Error('A subdirectory named INBOX conflicts with the INBOX of ' + dir);
        }
        storage[''] = { separator: '/', folders };
    }
    return storage;
}

export default loadMaildir;
