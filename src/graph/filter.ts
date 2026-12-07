/**
 * The OData `$filter` of a Graph message listing, the subset mail clients send: comparisons (eq, ne, gt, ge, lt, le)
 * of a message property with a literal, `contains(property, 'text')`, `categories/any(c:c eq 'name')`, joined with
 * and, or, not and parentheses. Literals are 'strings' (a quote doubled inside), true, false, null, numbers and
 * date-times. A property that is not one of the filterable message properties is an error, as on Graph.
 */

export class FilterError extends Error {}

const PROPERTIES = new Set([
    'id',
    'receivedDateTime',
    'sentDateTime',
    'isRead',
    'isDraft',
    'hasAttachments',
    'importance',
    'subject',
    'conversationId',
    'internetMessageId',
    'parentFolderId',
    'categories',
    'flag/flagStatus',
    'from/emailAddress/address',
    'from/emailAddress/name',
    'sender/emailAddress/address',
    'body/content',
    'bodyPreview'
]);

const OPERATORS = new Set(['eq', 'ne', 'gt', 'ge', 'lt', 'le']);
const DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

type Literal = string | number | boolean | null;
type Node =
    | { type: 'and' | 'or'; left: Node; right: Node }
    | { type: 'not'; operand: Node }
    | { type: 'compare'; property: string; operator: string; value: Literal; date: boolean }
    | { type: 'contains'; property: string; value: string }
    | { type: 'any'; property: string; value: Literal };

function tokenize(filter: string): string[] {
    const tokens: string[] = [];
    const text = filter.trim();
    const pattern = /\s*(?:('(?:[^']|'')*')|([(),:])|([^\s(),:']+(?::\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?))/y;
    let position = 0;
    while (position < text.length) {
        pattern.lastIndex = position;
        const match = pattern.exec(text);
        if (!match) {
            throw new FilterError('Invalid filter clause: syntax error at position ' + position);
        }
        tokens.push(match[1] || match[2] || match[3]);
        position = pattern.lastIndex;
    }
    return tokens;
}

function literal(token: string | undefined): { value: Literal; date: boolean } {
    if (token === undefined) {
        throw new FilterError('Invalid filter clause: a value is missing');
    }
    if (token.startsWith("'")) {
        return { value: token.slice(1, -1).replace(/''/g, "'"), date: false };
    }
    if (token === 'true' || token === 'false') {
        return { value: token === 'true', date: false };
    }
    if (token === 'null') {
        return { value: null, date: false };
    }
    if (DATE.test(token)) {
        return { value: token, date: true };
    }
    if (/^-?\d+(\.\d+)?$/.test(token)) {
        return { value: Number(token), date: false };
    }
    throw new FilterError(`Invalid filter clause: ${token} is not a value`);
}

function property(token: string | undefined): string {
    if (!token || !PROPERTIES.has(token)) {
        throw new FilterError(`Could not find a property named '${token}' on type 'microsoft.graph.message'.`);
    }
    return token;
}

/** Parses a $filter value */
export function parseFilter(filter: string): Node {
    const tokens = tokenize(filter);
    let position = 0;
    const peek = () => tokens[position];
    const next = () => tokens[position++];
    const expect = (token: string) => {
        if (next() !== token) {
            throw new FilterError(`Invalid filter clause: expected ${token}`);
        }
    };

    const primary = (): Node => {
        if (peek() === '(') {
            next();
            const node = or();
            expect(')');
            return node;
        }
        if (peek() === 'not') {
            next();
            return { type: 'not', operand: primary() };
        }
        if (peek() === 'contains') {
            next();
            expect('(');
            const name = property(next());
            expect(',');
            const value = literal(next()).value;
            expect(')');
            if (typeof value !== 'string') {
                throw new FilterError('Invalid filter clause: contains() takes a string');
            }
            return { type: 'contains', property: name, value };
        }
        const token = next();
        const any = token && /^(.+)\/any$/.exec(token);
        if (any) {
            const name = property(any[1]);
            expect('(');
            const variable = next();
            expect(':');
            if (next() !== variable || next() !== 'eq') {
                throw new FilterError('Invalid filter clause: any() takes a comparison of its variable');
            }
            const value = literal(next()).value;
            expect(')');
            return { type: 'any', property: name, value };
        }
        const name = property(token);
        const operator = next();
        if (!operator || !OPERATORS.has(operator)) {
            throw new FilterError(`Invalid filter clause: ${operator} is not an operator`);
        }
        const { value, date } = literal(next());
        return { type: 'compare', property: name, operator, value, date };
    };

    const and = (): Node => {
        let node = primary();
        while (peek() === 'and') {
            next();
            node = { type: 'and', left: node, right: primary() };
        }
        return node;
    };

    const or = (): Node => {
        let node = and();
        while (peek() === 'or') {
            next();
            node = { type: 'or', left: node, right: and() };
        }
        return node;
    };

    const node = or();
    if (position < tokens.length) {
        throw new FilterError(`Invalid filter clause: unexpected ${tokens[position]}`);
    }
    return node;
}

function valueAt(resource: Record<string, any>, path: string): any {
    return path.split('/').reduce((value, key) => (value === null || value === undefined ? value : value[key]), resource);
}

function compare(left: any, operator: string, right: Literal, date: boolean): boolean {
    let a = left;
    let b: any = right;
    if (date) {
        a = left ? Date.parse(left) : NaN;
        b = Date.parse(right as string);
    } else if (typeof a === 'string' && typeof b === 'string') {
        a = a.toLowerCase();
        b = b.toLowerCase();
    }
    switch (operator) {
        case 'eq':
            return a === b;
        case 'ne':
            return a !== b;
        case 'gt':
            return a > b;
        case 'ge':
            return a >= b;
        case 'lt':
            return a < b;
        default:
            return a <= b;
    }
}

/** Whether a message resource (with every property) matches a parsed filter */
export function matches(node: Node, resource: Record<string, any>): boolean {
    switch (node.type) {
        case 'and':
            return matches(node.left, resource) && matches(node.right, resource);
        case 'or':
            return matches(node.left, resource) || matches(node.right, resource);
        case 'not':
            return !matches(node.operand, resource);
        case 'contains': {
            const value = valueAt(resource, node.property);
            return typeof value === 'string' && value.toLowerCase().includes(node.value.toLowerCase());
        }
        case 'any': {
            const list = valueAt(resource, node.property);
            const wanted = typeof node.value === 'string' ? node.value.toLowerCase() : node.value;
            return Array.isArray(list) && list.some(entry => (typeof entry === 'string' ? entry.toLowerCase() : entry) === wanted);
        }
        default:
            return compare(valueAt(resource, node.property), node.operator, node.value, node.date);
    }
}
