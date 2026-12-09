/**
 * What the Google Calendar, People and Tasks emulators share (src/google/): the error shape Google APIs answer with,
 * the request handler around a view (bearer token, scopes, body, the account's store in scope), JSON bodies, query
 * checks, paging, tokens and time parameters.
 */

import type http from 'node:http';
import type { IMAPServer } from '../server.js';
import type { OAuthProvider } from '../oauth/provider.js';
import { readRaw } from '../rest.js';
import { GmailError } from '../gmail/routes.js';
import { inRange } from '../pim/time.js';

/** Google's error shape is the same for every API, so Gmail's error class serves them all */
export { GmailError as GoogleError };

export const SCOPE = 'https://www.googleapis.com/auth/';

export const invalid = (message: string) => new GmailError(400, message, 'INVALID_ARGUMENT', 'invalid');
export const notFound = (message = 'Requested entity was not found.') => new GmailError(404, message, 'NOT_FOUND', 'notFound');
export const forbidden = () => new GmailError(403, 'Request had insufficient authentication scopes.', 'PERMISSION_DENIED', 'insufficientPermissions');
export const notAllowed = () => new GmailError(405, 'Method not allowed');

export interface Answer {
    status: number;
    body?: unknown;
    raw?: Buffer | undefined;
    contentType?: string | undefined;
}

export interface Request {
    method: string;
    segments: string[];
    query: URLSearchParams;
    body: Buffer;
}

export function readJson(request: Request): Record<string, any> {
    if (!request.body.length) {
        return {};
    }
    try {
        const parsed = JSON.parse(request.body.toString('utf-8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed;
        }
    } catch {
        // answered below
    }
    throw invalid('Invalid JSON payload received.');
}

export function checkQuery(query: URLSearchParams, allowed: string[]): void {
    for (const name of query.keys()) {
        if (!allowed.includes(name)) {
            throw invalid(`Invalid parameter: ${name}`);
        }
    }
}

/** One page of a list: `size` names the page size parameter (maxResults, pageSize), `pageToken` the offset */
export function pageOf(request: Request, items: unknown[], options: { key: string; size: string; fallback: number; max: number }): Record<string, unknown> {
    const size = request.query.has(options.size) ? Number(request.query.get(options.size)) : options.fallback;
    if (!Number.isInteger(size) || size < 1) {
        throw invalid(`Invalid ${options.size}.`);
    }
    const token = request.query.get('pageToken');
    const offset = token === null ? 0 : Number(Buffer.from(token, 'base64url').toString('utf-8'));
    if (!Number.isInteger(offset) || offset < 0) {
        throw invalid('Invalid page token.');
    }
    const end = offset + Math.min(size, options.max);
    return { [options.key]: items.slice(offset, end), ...(end < items.length ? { nextPageToken: Buffer.from(String(end)).toString('base64url') } : {}) };
}

/** A sync token: JSON in base64url, what a client hands back unchanged */
export const encodeToken = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

export function decodeToken(token: string): any {
    try {
        return JSON.parse(Buffer.from(token, 'base64url').toString('utf-8'));
    } catch {
        return null;
    }
}

/** An RFC 3339 time parameter with an offset, inside the range a window may name (src/pim/time.ts) */
export function instantParam(value: unknown, name: string, fallback: number): number {
    if (value === null || value === undefined) {
        return fallback;
    }
    const parsed = typeof value === 'string' && /(Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) : NaN;
    if (Number.isNaN(parsed) || !inRange(parsed)) {
        throw invalid(`Invalid ${name}: an RFC 3339 time with an offset between 1900 and 2200 is required.`);
    }
    return parsed;
}

/** Runs a store change, answering its INVALID and ALREADYEXISTS errors the way the API does */
export function collectionCall<T>(fn: () => T, messages: { invalid: string; exists: string }): T {
    try {
        return fn();
    } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === 'INVALID') {
            throw invalid(messages.invalid);
        }
        if (code === 'ALREADYEXISTS') {
            throw new GmailError(409, messages.exists, 'ALREADY_EXISTS', 'duplicate');
        }
        throw err;
    }
}

/**
 * Answers a request of one Google API: the path after `prefix` split into segments, the bearer token checked for one
 * of `scopes`, the body read, then `view(user, scopes).route(request)` with the token's account in scope
 */
export async function googleEntry(
    server: IMAPServer,
    provider: OAuthProvider,
    req: http.IncomingMessage,
    url: URL,
    options: { prefix: RegExp; scopes: string[]; via: string; bodyLimit: number; view: (user: string, scopes: string[]) => { route(request: Request): Answer } }
): Promise<Answer> {
    try {
        let segments: string[];
        try {
            segments = url.pathname.replace(options.prefix, '').split('/').map(decodeURIComponent);
        } catch {
            throw invalid('Invalid escape in the path');
        }
        const token = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '')?.[1];
        const record = token ? provider.tokens.get(token) : undefined;
        if (!record || provider.tokenProblem(record) || record.serviceAccount) {
            throw new GmailError(401, 'Request had invalid authentication credentials.', 'UNAUTHENTICATED', 'authError');
        }
        const scopes = record.scope.filter(scope => options.scopes.includes(scope));
        if (!scopes.length) {
            throw forbidden();
        }
        provider.emit('access', { via: options.via, client: record.clientId, user: record.user, result: 'ok', reason: null });
        const body = await readRaw(
            req,
            options.bodyLimit,
            () => new GmailError(413, 'Request payload size exceeds the limit', 'INVALID_ARGUMENT', 'uploadTooLarge')
        );
        return server.withStore(server.getStore(record.user), () =>
            options.view(record.user, scopes).route({ method: (req.method || 'GET').toUpperCase(), segments, query: url.searchParams, body })
        );
    } catch (err) {
        req.resume();
        if (err instanceof GmailError) {
            return { status: err.code, body: err.body() };
        }
        throw err;
    }
}
