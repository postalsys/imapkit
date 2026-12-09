/**
 * Copies of the `storage` option and of the storage of users, with message sources as binary strings
 */

import { validateStorage } from './storage-schema.js';
import type { StorageMailbox, StorageNamespace } from './types.js';

/**
 * A message source as the server keeps it, a binary string (one character per octet)
 *
 * @param {*} raw Source from storage: a binary string, a unicode string, a Buffer or a Uint8Array
 * @return {String} Binary string
 */
export function binarySource(raw: unknown): string {
    if (raw instanceof Uint8Array) {
        return Buffer.from(raw).toString('binary');
    }
    const source = typeof raw === 'string' ? raw : raw ? String(raw) : '';
    // characters outside Latin-1 can only come from a unicode string, so encode it as UTF-8
    return /[\u0100-\uffff]/.test(source) ? Buffer.from(source, 'utf-8').toString('binary') : source;
}

/**
 * Checks a storage option and copies it, with message sources as binary strings that every later copy shares,
 * instead of the Buffers of the caller next to the strings made from them
 *
 * @param {Object} storage Storage option
 * @return {Object} the copy
 */
export function prepareStorage(storage: Record<string, StorageNamespace>): Record<string, StorageNamespace> {
    // a typo in a fixture fails here with the path of the problem
    validateStorage(storage);
    const copy = copyStorage(storage);
    Object.values(copy).forEach(prepareSources);
    return copy;
}

/**
 * Turns the message sources of a mailbox from storage and of its folders into binary strings, in place. A
 * message given as a string or a Uint8Array becomes a string, one given as an object keeps its other keys
 *
 * @param {Object} mailbox Mailbox or namespace from storage
 */
function prepareSources(mailbox: StorageMailbox): void {
    if (!mailbox || typeof mailbox !== 'object') {
        return;
    }
    if (Array.isArray(mailbox.messages)) {
        mailbox.messages = mailbox.messages.map(message =>
            typeof message === 'string' || message instanceof Uint8Array
                ? binarySource(message)
                : message && typeof message === 'object'
                  ? Object.assign(message, { raw: binarySource(message.raw) })
                  : message
        );
    }
    Object.values(mailbox.folders || {}).forEach(prepareSources);
}

/**
 * Copies the storage option for loadStorage(), which changes it in place. Like structuredClone, except that
 * strings are shared: they are immutable, and copying them would keep every message source twice, as the
 * option stays for control.reset(). Arrays and plain objects are copied, anything else (Dates, Buffers, Maps)
 * goes through structuredClone. An object that appears twice is copied once
 *
 * @param {*} value Storage or a part of it
 * @param {Map} [copies] Copies made so far
 * @return {*} Copy
 */
export function copyStorage<T>(value: T, copies = new Map<object, unknown>()): T {
    if (!value || typeof value !== 'object') {
        return value;
    }
    if (copies.has(value)) {
        return copies.get(value) as T;
    }
    const proto = Object.getPrototypeOf(value);
    let copy: unknown;
    if (Array.isArray(value)) {
        const list: unknown[] = [];
        copies.set(value, list);
        value.forEach(item => list.push(copyStorage(item, copies)));
        copy = list;
    } else if (proto === Object.prototype || proto === null) {
        const object: Record<string, unknown> = {};
        copies.set(value, object);
        for (const key of Object.keys(value)) {
            object[key] = copyStorage((value as Record<string, unknown>)[key], copies);
        }
        copy = object;
    } else {
        copy = structuredClone(value);
        copies.set(value, copy);
    }
    return copy as T;
}
