/**
 * The XML of WebDAV request bodies (RFC 4918, CalDAV RFC 4791, CardDAV RFC 6352, sync RFC 6578): a small parser for
 * the fixed subset clients send (elements, attributes, namespaces, text, CDATA, comments) and the helpers that write
 * multistatus answers. No DTD is read: a DOCTYPE is refused, so no entity is ever defined or expanded (XXE), and only
 * the five predefined entities and character references are decoded.
 */

export const NS = {
    d: 'DAV:',
    c: 'urn:ietf:params:xml:ns:caldav',
    card: 'urn:ietf:params:xml:ns:carddav',
    cs: 'http://calendarserver.org/ns/',
    ical: 'http://apple.com/ns/ical/'
} as const;

const PREFIX_OF: Record<string, string> = Object.fromEntries(Object.entries(NS).map(([prefix, uri]) => [uri, prefix]));

export interface XmlElement {
    /** namespace URI, '' without one */
    ns: string;
    name: string;
    attrs: Record<string, string>;
    children: XmlElement[];
    text: string;
}

export class XmlError extends Error {}

const MAX_DEPTH = 32;
const MAX_ELEMENTS = 20000;
// per element, and namespace declarations per document: a DAV body has a handful of either
const MAX_ATTRIBUTES = 64;
const MAX_DECLARATIONS = 256;

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', apos: "'", quot: '"' };

function decode(text: string): string {
    return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (whole, ref: string) => {
        if (ref[0] === '#') {
            const code = ref[1] === 'x' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
            if (!Number.isInteger(code) || code < 1 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
                throw new XmlError('Invalid character reference');
            }
            return String.fromCodePoint(code);
        }
        if (!Object.hasOwn(ENTITIES, ref)) {
            throw new XmlError('Undefined entity: ' + ref);
        }
        return ENTITIES[ref];
    });
}

const NAME = /^[A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?/;

/** Parses a request body; throws XmlError on anything outside the subset */
export function parseXml(source: string): XmlElement {
    let pos = 0;
    let count = 0;
    const skipMisc = () => {
        for (;;) {
            const rest = source.slice(pos);
            const space = /^\s+/.exec(rest);
            if (space) {
                pos += space[0].length;
                continue;
            }
            if (rest.startsWith('<?')) {
                const end = source.indexOf('?>', pos);
                if (end < 0) {
                    throw new XmlError('Unterminated processing instruction');
                }
                pos = end + 2;
                continue;
            }
            if (rest.startsWith('<!--')) {
                const end = source.indexOf('-->', pos + 4);
                if (end < 0) {
                    throw new XmlError('Unterminated comment');
                }
                pos = end + 3;
                continue;
            }
            if (rest.startsWith('<!')) {
                // DOCTYPE and anything else that would define entities
                throw new XmlError('Document type declarations are not accepted');
            }
            return;
        }
    };

    let declarations = 0;
    const element = (scope: Record<string, string>, depth: number): XmlElement => {
        if (depth > MAX_DEPTH || ++count > MAX_ELEMENTS) {
            throw new XmlError('The document is nested too deeply or is too large');
        }
        if (source[pos] !== '<') {
            throw new XmlError('Expected an element');
        }
        pos++;
        const qname = NAME.exec(source.slice(pos));
        if (!qname) {
            throw new XmlError('Invalid element name');
        }
        pos += qname[0].length;
        const raw: Record<string, string> = Object.create(null);
        for (;;) {
            const space = /^\s*/.exec(source.slice(pos)) as RegExpExecArray;
            pos += space[0].length;
            if (source.startsWith('/>', pos) || source[pos] === '>') {
                break;
            }
            const attr = /^([A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?)\s*=\s*("([^"<]*)"|'([^'<]*)')/.exec(source.slice(pos));
            if (!attr || !space[0]) {
                throw new XmlError('Invalid attribute');
            }
            if (Object.keys(raw).length >= MAX_ATTRIBUTES) {
                throw new XmlError('Too many attributes');
            }
            raw[attr[1]] = decode(attr[3] ?? attr[4] ?? '');
            pos += attr[0].length;
        }
        // an element that declares no namespace shares its parent's scope, so a scope is copied only per declaring element
        const declared = Object.keys(raw).filter(name => name === 'xmlns' || name.startsWith('xmlns:'));
        declarations += declared.length;
        if (declarations > MAX_DECLARATIONS) {
            throw new XmlError('Too many namespace declarations');
        }
        const own: Record<string, string> = declared.length ? Object.assign(Object.create(null), scope) : scope;
        for (const name of declared) {
            own[name === 'xmlns' ? '' : name.slice(6)] = raw[name];
        }
        const resolve = (name: string, isAttr: boolean): { ns: string; local: string } => {
            const colon = name.indexOf(':');
            if (colon < 0) {
                return { ns: isAttr ? '' : own[''] || '', local: name };
            }
            const prefix = name.slice(0, colon);
            if (!Object.hasOwn(own, prefix)) {
                throw new XmlError('Undeclared namespace prefix: ' + prefix);
            }
            return { ns: own[prefix], local: name.slice(colon + 1) };
        };
        const { ns, local } = resolve(qname[0], false);
        const attrs: Record<string, string> = {};
        for (const [name, value] of Object.entries(raw)) {
            if (name !== 'xmlns' && !name.startsWith('xmlns:')) {
                attrs[resolve(name, true).local] = value;
            }
        }
        const node: XmlElement = { ns, name: local, attrs, children: [], text: '' };
        if (source.startsWith('/>', pos)) {
            pos += 2;
            return node;
        }
        pos++;
        for (;;) {
            if (pos >= source.length) {
                throw new XmlError('Unterminated element: ' + qname[0]);
            }
            if (source.startsWith('</', pos)) {
                const close = /^<\/([^\s>]+)\s*>/.exec(source.slice(pos));
                if (!close || close[1] !== qname[0]) {
                    throw new XmlError('Mismatched end tag for ' + qname[0]);
                }
                pos += close[0].length;
                return node;
            }
            if (source.startsWith('<![CDATA[', pos)) {
                const end = source.indexOf(']]>', pos);
                if (end < 0) {
                    throw new XmlError('Unterminated CDATA section');
                }
                node.text += source.slice(pos + 9, end);
                pos = end + 3;
            } else if (source.startsWith('<!--', pos)) {
                const end = source.indexOf('-->', pos + 4);
                if (end < 0) {
                    throw new XmlError('Unterminated comment');
                }
                pos = end + 3;
            } else if (source.startsWith('<?', pos)) {
                const end = source.indexOf('?>', pos);
                if (end < 0) {
                    throw new XmlError('Unterminated processing instruction');
                }
                pos = end + 2;
            } else if (source.startsWith('<!', pos)) {
                throw new XmlError('Declarations are not accepted inside elements');
            } else if (source[pos] === '<') {
                node.children.push(element(own, depth + 1));
            } else {
                const end = source.indexOf('<', pos);
                node.text += decode(source.slice(pos, end < 0 ? source.length : end));
                pos = end < 0 ? source.length : end;
            }
        }
    };

    skipMisc();
    const root = element(Object.assign(Object.create(null), { xml: 'http://www.w3.org/XML/1998/namespace' }), 0);
    skipMisc();
    if (pos !== source.length) {
        throw new XmlError('Content after the document element');
    }
    return root;
}

/** An element's name with the fixed prefix of its namespace (d:getetag), for a switch over known elements */
export const prefixed = (ns: string, name: string) => `${PREFIX_OF[ns] || '?'}:${name}`;

/** The first child with a namespace and name */
export const child = (node: XmlElement | undefined, ns: string, name: string): XmlElement | undefined =>
    node ? node.children.find(entry => entry.ns === ns && entry.name === name) : undefined;

export const childrenOf = (node: XmlElement | undefined, ns: string, name: string): XmlElement[] =>
    node ? node.children.filter(entry => entry.ns === ns && entry.name === name) : [];

export const escapeXml = (value: unknown): string =>
    String(value).replace(/[<>&'"]/g, char => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[char] as string);

/** A qualified name for an element of a namespace: the fixed prefix, or an inline default namespace */
export function qualified(ns: string, name: string): { open: string; close: string } {
    const prefix = PREFIX_OF[ns];
    if (prefix) {
        return { open: `${prefix}:${name}`, close: `${prefix}:${name}` };
    }
    return { open: `x:${name} xmlns:x="${escapeXml(ns)}"`, close: `x:${name}` };
}

/** An element with content (already XML), or an empty element */
export function el(ns: string, name: string, content = ''): string {
    const q = qualified(ns, name);
    return content ? `<${q.open}>${content}</${q.close}>` : `<${q.open}/>`;
}

export const NS_ATTRS = Object.entries(NS)
    .map(([prefix, uri]) => `xmlns:${prefix}="${uri}"`)
    .join(' ');

export const XML_DECL = '<?xml version="1.0" encoding="utf-8"?>\n';
