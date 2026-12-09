/**
 * What the Microsoft Graph routes share (src/graph/routes.ts for mail, src/graph/pim.ts for calendars, contacts and To
 * Do): the host links name, paging limits, the error shape Graph answers with, and the request and answer of a route.
 */

import { graphTime } from './resource.js';

export const GRAPH_ORIGIN = 'https://graph.microsoft.com';
export const PAGE_DEFAULT = 10;
export const PAGE_MAX = 1000;

export class GraphError extends Error {
    status: number;
    code: string;
    constructor(status: number, code: string, message: string) {
        super(message);
        this.status = status;
        this.code = code;
    }
    body(): Record<string, unknown> {
        return { error: { code: this.code, message: this.message, innerError: { date: graphTime(new Date()) } } };
    }
}

export const badRequest = (message: string, code = 'BadRequest') => new GraphError(400, code, message);
export const accessDenied = () => new GraphError(403, 'ErrorAccessDenied', 'Access is denied. Check credentials and try again.');
export const itemNotFound = () => new GraphError(404, 'ErrorItemNotFound', 'The specified object was not found in the store.');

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
    contentType: string;
    prefer: string;
    path: string;
}

export function readJson(request: Request): Record<string, any> {
    if (!request.body.length) {
        return {};
    }
    try {
        const parsed = JSON.parse(request.body.toString('utf-8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('not an object');
        }
        return parsed;
    } catch {
        throw badRequest('Unable to read JSON request payload.', 'BadRequest');
    }
}
