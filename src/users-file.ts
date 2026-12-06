/**
 * Reads users from a CSV or JSON file for the `users` option, `imapkit({ users: loadUsersFile('users.csv') })`, and
 * for `imapkit --users-file`. Node-only (it reads a file), so it is not in the package root or the browser bundle:
 * import it from `imapkit/lib/users-file`
 */

import fs from 'node:fs';
import path from 'node:path';
import { parseUsers } from './users.js';
import type { UserData } from './types.js';

/**
 * Loads users from a file: `.json` is JSON, anything else CSV (`user,password[,accessToken]` per line), see
 * parseUsers() in users.ts
 *
 * @param {String} file Path of the file
 * @return {Object} users by name, for the `users` option
 * @throws {Error} for a file that can not be read or parsed, the message names the file
 */
function loadUsersFile(file: string): Record<string, UserData> {
    const format = path.extname(file).toLowerCase() === '.json' ? 'json' : 'csv';
    try {
        return parseUsers(fs.readFileSync(file, 'utf-8'), format);
    } catch (err) {
        throw new Error('Users file ' + file + ': ' + (err as Error).message, { cause: err });
    }
}

export { loadUsersFile };
export default loadUsersFile;
