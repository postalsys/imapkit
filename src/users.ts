/**
 * Users for load tests with many accounts: users generated from a pattern (the `userTemplate` option, `imapkit
 * --users`), users read from a CSV or JSON file (`imapkit --users-file`, `loadUsersFile()` of `imapkit/lib/users-file`),
 * and the UIDVALIDITY offset of an account (`uidvalidity: 'perAccount'`). Nothing here reads files, so the browser
 * bundle has it too
 */

import type { UserData, UserTemplate } from './types.js';

/** the most users a template makes, a guard against a typo like 1e9 */
const MAX_TEMPLATE_USERS = 1_000_000;

/**
 * Fills in the number of a generated user
 *
 * @param {String} pattern Pattern with `{n}`, e.g. "user{n}"
 * @param {Number} n Number of the user
 * @return {String} the value
 */
function fillPattern(pattern: string, n: number): string {
    return pattern.split('{n}').join(String(n));
}

/**
 * Makes the users of a template: `{ count, user, password, accessToken, start }`. `user` and the other patterns hold
 * `{n}`, the number of the user, which runs from `start` (default 1). `user` must have `{n}`, so that every name differs
 *
 * @param {Object} template User template
 * @return {Object} users by name
 * @throws {Error} for an invalid template
 */
function expandUserTemplate(template: UserTemplate): Record<string, UserData> {
    if (!template || typeof template !== 'object' || Array.isArray(template)) {
        throw new Error('userTemplate must be { count, user, password, accessToken, start }');
    }
    const { count, user, password, accessToken, start = 1 } = template;
    if (!Number.isSafeInteger(count) || count < 0 || count > MAX_TEMPLATE_USERS) {
        throw new Error('userTemplate.count must be a whole number from 0 to ' + MAX_TEMPLATE_USERS + ', got ' + JSON.stringify(count));
    }
    if (!Number.isSafeInteger(start) || start < 0) {
        throw new Error('userTemplate.start must be a whole number, got ' + JSON.stringify(start));
    }
    if (typeof user !== 'string' || !user.includes('{n}')) {
        throw new Error('userTemplate.user must be a pattern with {n}, e.g. "user{n}"');
    }
    for (const [key, value] of Object.entries({ password, accessToken })) {
        if (value !== undefined && typeof value !== 'string') {
            throw new Error('userTemplate.' + key + ' must be a string pattern, e.g. "pass{n}"');
        }
    }
    const users: Record<string, UserData> = Object.create(null);
    for (let n = start; n < start + count; n++) {
        const data: UserData = {};
        if (password !== undefined) {
            data.password = fillPattern(password, n);
        }
        if (accessToken !== undefined) {
            data.xoauth2 = { accessToken: fillPattern(accessToken, n) };
        }
        users[fillPattern(user, n)] = data;
    }
    return users;
}

/**
 * Parses the users of a template from the command line form "user{n}:pass{n}[:token{n}]"
 *
 * @param {Number|String} count How many users
 * @param {String} [pattern] Pattern, "user{n}:pass{n}" if not set
 * @return {Object} template
 */
function parseUserPattern(count: number | string, pattern = 'user{n}:pass{n}'): UserTemplate {
    const [user, password, accessToken] = pattern.split(':');
    const template: UserTemplate = { count: Number(count), user: user || '' };
    if (password !== undefined) {
        template.password = password;
    }
    if (accessToken !== undefined) {
        template.accessToken = accessToken;
    }
    return template;
}

/**
 * Splits a CSV line into fields: commas separate them, a field in double quotes may hold commas and "" for a quote
 *
 * @param {String} line Line
 * @return {Array} fields
 */
function splitCsvLine(line: string): string[] {
    const fields: string[] = [];
    let field = '';
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
        const char = line[i];
        if (quoted) {
            if (char === '"' && line[i + 1] === '"') {
                field += '"';
                i++;
            } else if (char === '"') {
                quoted = false;
            } else {
                field += char;
            }
        } else if (char === '"' && !field) {
            quoted = true;
        } else if (char === ',') {
            fields.push(field.trim());
            field = '';
        } else {
            field += char;
        }
    }
    if (quoted) {
        throw new Error('Unterminated quote');
    }
    fields.push(field.trim());
    return fields;
}

/**
 * Parses users from the text of a users file. CSV has one user per line, `user,password[,accessToken]`, with an
 * optional header line that starts with "user"; empty lines and lines starting with # are skipped. JSON is an object
 * in the shape of the `users` option (so `store`, `storage`, `quota`, `maxConnections` work too) or an array of
 * `{ user, password, accessToken }` objects
 *
 * @param {String} text File contents
 * @param {String} format "csv" or "json"
 * @return {Object} users by name
 * @throws {Error} for a broken file, with the line number for CSV
 */
function parseUsers(text: string, format: 'csv' | 'json'): Record<string, UserData> {
    const users: Record<string, UserData> = Object.create(null);
    const add = (name: unknown, data: UserData, where: string) => {
        if (typeof name !== 'string' || !name) {
            throw new Error(where + ': the user name is missing');
        }
        if (Object.hasOwn(users, name)) {
            throw new Error(where + ': user ' + JSON.stringify(name) + ' is listed twice');
        }
        users[name] = data;
    };

    if (format === 'json') {
        const value = JSON.parse(text);
        if (Array.isArray(value)) {
            value.forEach((entry, i) => {
                if (!entry || typeof entry !== 'object') {
                    throw new Error('Entry ' + (i + 1) + ' must be { user, password, accessToken }');
                }
                const { user, accessToken, ...rest } = entry;
                add(user, Object.assign(rest, accessToken !== undefined ? { xoauth2: { accessToken: String(accessToken) } } : {}), 'Entry ' + (i + 1));
            });
        } else if (value && typeof value === 'object') {
            Object.keys(value).forEach(name => add(name, value[name], 'User ' + JSON.stringify(name)));
        } else {
            throw new Error('A JSON users file holds an object of users or an array of { user, password, accessToken }');
        }
        return users;
    }

    text.split(/\r?\n/).forEach((line, i) => {
        const where = 'Line ' + (i + 1);
        if (!line.trim() || line.trim().startsWith('#')) {
            return;
        }
        let fields: string[];
        try {
            fields = splitCsvLine(line);
        } catch (err) {
            throw new Error(where + ': ' + (err as Error).message, { cause: err });
        }
        if (i === 0 && /^"?user(name)?"?$/i.test(fields[0])) {
            // a header line
            return;
        }
        if (fields.length > 3) {
            throw new Error(where + ': expected user,password[,accessToken], got ' + fields.length + ' fields');
        }
        const [name, password, accessToken] = fields;
        const data: UserData = {};
        if (password) {
            data.password = password;
        }
        if (accessToken) {
            data.xoauth2 = { accessToken };
        }
        add(name, data, where);
    });
    return users;
}

/**
 * The UIDVALIDITY offset of an account for `uidvalidity: 'perAccount'`: a number from the user name (FNV-1a), so that
 * accounts made from the same storage have different UIDVALIDITY values, the same ones on every run
 *
 * @param {String} name User that owns the store
 * @return {Number} offset, 1 to 999999999
 */
function uidvalidityOffset(name: string): number {
    let hash = 0x811c9dc5;
    for (let i = 0; i < name.length; i++) {
        hash ^= name.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return (hash % 999999999) + 1;
}

/**
 * Checks a user name against a name or a pattern with `*` (any run of characters) and `?` (one character)
 *
 * @param {String|Array} patterns Name, pattern or a list of them
 * @param {String} user User name
 * @return {Boolean} true if any of them matches
 */
function userMatches(patterns: string | string[], user: string): boolean {
    return ([] as string[]).concat(patterns).some(pattern => userPattern([pattern]).test(user));
}

/**
 * Turns user name patterns into one expression, `*` is any run of characters and `?` one character
 *
 * @param {Array} patterns Names and patterns
 * @return {RegExp} expression that matches a whole user name
 */
function userPattern(patterns: string[]): RegExp {
    const sources = patterns.map(pattern =>
        pattern
            .split('')
            .map(char => (char === '*' ? '.*' : char === '?' ? '.' : char.replace(/[\\^$.|+()[\]{}]/g, '\\$&')))
            .join('')
    );
    return new RegExp('^(?:' + sources.join('|') + ')$', 'su');
}

export { expandUserTemplate, parseUserPattern, parseUsers, uidvalidityOffset, userMatches, userPattern };
