// The structure of a message as IMAP describes it, for the control API (`getMessage(path, uid, { structure: true })`):
// the BODYSTRUCTURE a FETCH sends, and the same data as a tree of parts with their section numbers (RFC 3501 section
// 6.4.5), which tools show without parsing the IMAP list. Both come from createBodystructure(), so they never differ
// from what a client reads.

import imapHandler from 'imap-handler';
import bodystructure from './bodystructure.js';
import { getMessageData } from './mimeparser.js';
import type { Attribute, Message } from './types.js';

/** A part of a message: its section number, its type and what the BODYSTRUCTURE says about it */
export interface StructurePart {
    /** the section number of the part ("1", "2.1"), empty for a multipart that is the body of a message (the
     * message itself, or a message/rfc822 part, has the number) */
    part: string;
    /** content type and subtype, lower case ("text/plain") */
    type: string;
    /** the parameters of the content type ("charset", "boundary"), keys lower case */
    parameters: Record<string, string>;
    id: string | null;
    description: string | null;
    /** Content-Transfer-Encoding, lower case; null for a multipart */
    encoding: string | null;
    /** the size of the body in octets as encoded; null for a multipart */
    size: number | null;
    /** the lines of a text or message part */
    lines: number | null;
    /** the disposition type, lower case ("attachment", "inline") */
    disposition: string | null;
    /** the file name of the disposition, or the name parameter of the type */
    filename: string | null;
    /** the parts of a multipart, or the body of an embedded message */
    parts?: StructurePart[];
}

// a string field of the list (types, parameters, id, description, encoding, size, lines and disposition are strings
// or numbers there), NIL is null
const text = (value: Attribute): string | null => (typeof value === 'string' || typeof value === 'number' ? String(value) : null);
const number = (value: Attribute): number | null => {
    const found = text(value);
    return found === null ? null : Number(found);
};
// a parameter list: (key value key value ...) or NIL
function parameters(list: Attribute): Record<string, string> {
    // no prototype, so a parameter of any name, __proto__ too, is an own key
    const result: Record<string, string> = Object.create(null);
    if (Array.isArray(list)) {
        for (let i = 0; i + 1 < list.length; i += 2) {
            result[String(text(list[i])).toLowerCase()] = text(list[i + 1]) ?? '';
        }
    }
    return result;
}

// the disposition of extension data: (type (key value ...)) or NIL
function disposition(value: Attribute): { type: string | null; filename: string | null } {
    if (!Array.isArray(value)) {
        return { type: null, filename: null };
    }
    return { type: text(value[0])?.toLowerCase() ?? null, filename: parameters(value[1]).filename ?? null };
}

/**
 * Turns a BODYSTRUCTURE list into a tree of parts with their section numbers
 *
 * @param {Array} list The BODYSTRUCTURE of createBodystructure() with upper case keys
 * @param {String} prefix The section number of this part, or of the message whose body it is; empty at the top
 * @param {Boolean} [body] true for the body of a message: a multipart there has no number of its own, its parts are
 *   numbered under the message's, and a single part is section 1 of it (RFC 3501 section 6.4.5)
 * @return {Object} the part
 */
function structureTree(list: Attribute[], prefix: string, body = false): StructurePart {
    const child = (index: number) => (prefix ? prefix + '.' : '') + (index + 1);
    if (Array.isArray(list[0])) {
        // a multipart: its parts, then the subtype, the parameters and the extension data
        const count = list.findIndex(item => !Array.isArray(item));
        const found = disposition(list[count + 2]);
        return {
            part: body ? '' : prefix,
            type: 'multipart/' + String(text(list[count])).toLowerCase(),
            parameters: parameters(list[count + 1]),
            id: null,
            description: null,
            encoding: null,
            size: null,
            lines: null,
            disposition: found.type,
            filename: found.filename,
            parts: (list.slice(0, count) as Attribute[][]).map((part, index) => structureTree(part, child(index)))
        };
    }
    const section = body ? child(0) : prefix;
    const type = String(text(list[0])).toLowerCase() + '/' + String(text(list[1])).toLowerCase();
    const params = parameters(list[2]);
    const result: StructurePart = {
        part: section,
        type,
        parameters: params,
        id: text(list[3]),
        description: text(list[4]),
        encoding: text(list[5])?.toLowerCase() ?? null,
        size: number(list[6]),
        lines: null,
        disposition: null,
        filename: params.name ?? null
    };
    // the fields that follow the size: lines for text, envelope, body and lines for an embedded message (told by its
    // shape: a message part without a parsed message is described as a basic part)
    let next = 7;
    if (Array.isArray(list[7]) && Array.isArray(list[8])) {
        result.parts = [structureTree(list[8] as Attribute[], section, true)];
        result.lines = number(list[9]);
        next = 10;
    } else if (type.startsWith('text/')) {
        result.lines = number(list[7]);
        next = 8;
    }
    // extension data: md5, disposition, language, location
    const found = disposition(list[next + 1]);
    result.disposition = found.type;
    result.filename = found.filename ?? result.filename;
    return result;
}

/**
 * The BODYSTRUCTURE of a message with the options FETCH uses, for FETCH and for messageStructure()
 *
 * @param {Object} message A message of a mailbox
 * @param {Boolean} [messageGlobal] message/global parts encapsulate a message (RFC 6532), as in a session that
 *   enabled UTF8=ACCEPT or IMAP4rev2
 * @return {Array} the BODYSTRUCTURE list
 */
export function fetchBodystructure(message: Message, messageGlobal = false): Attribute[] {
    return bodystructure(getMessageData(message).tree, { upperCaseKeys: true, skipContentLocation: true, messageGlobal });
}

/**
 * The BODYSTRUCTURE of a message as a FETCH sends it, and as a tree of parts
 *
 * @param {Object} message A message of a mailbox
 * @return {Object} `{ bodystructure, structure }`
 */
export function messageStructure(message: Message): { bodystructure: string; structure: StructurePart } {
    const list = fetchBodystructure(message);
    return {
        // the compiler writes a leading space before the list
        bodystructure: imapHandler.compiler({ attributes: [list] } as never).slice(1),
        structure: structureTree(list, '', true)
    };
}
