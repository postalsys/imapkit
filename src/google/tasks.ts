/**
 * Google Tasks API v1 (https://developers.google.com/tasks/reference/rest) over the account's tasks
 * (src/pim/store.ts), with the `oauth.google` option, on the paths /tasks/v1/ of the provider's HTTP server
 * (https://tasks.googleapis.com is moved there). Authorized by the tasks and tasks.readonly scopes.
 *
 * `@default` names the account's default task list. Google keeps open and completed tasks, a due date without a time,
 * and no sync token: a client syncs with `updatedMin`, and `showDeleted=true` lists a task deleted since then with
 * `deleted: true` (from the account's change log).
 */

import type http from 'node:http';
import type { IMAPServer } from '../server.js';
import type { OAuthProvider } from '../oauth/provider.js';
import {
    SCOPE,
    checkQuery,
    collectionCall,
    forbidden,
    googleEntry,
    invalid,
    notAllowed,
    notFound,
    pageOf,
    readJson,
    type Answer,
    type Request
} from './common.js';
import { PimStore, type PimCollection, type PimItem } from '../pim/store.js';

const BODY_LIMIT = 1024 * 1024;
const READ_SCOPES = [SCOPE + 'tasks', SCOPE + 'tasks.readonly'];
const WRITE_SCOPES = [SCOPE + 'tasks'];
const PAGE = { key: 'items', size: 'maxResults', fallback: 20, max: 100 };
const LIST_ERRORS = { invalid: 'Missing title.', exists: 'A task list with that title exists already.' };

const TASK_FIELDS = [
    'id',
    'kind',
    'etag',
    'title',
    'notes',
    'status',
    'due',
    'completed',
    'parent',
    'position',
    'deleted',
    'hidden',
    'links',
    'updated',
    'selfLink'
];

class GoogleTasks {
    server: IMAPServer;
    user: string;
    scopes: string[];
    pim: PimStore;

    constructor(server: IMAPServer, user: string, scopes: string[]) {
        this.server = server;
        this.user = user;
        this.scopes = scopes;
        this.pim = new PimStore(server);
    }

    route(request: Request): Answer {
        if (!this.scopes.some(scope => (request.method === 'GET' ? READ_SCOPES : WRITE_SCOPES).includes(scope))) {
            throw forbidden();
        }
        const [root, ...rest] = request.segments;
        if (root === 'users' && rest[0] === '@me' && rest[1] === 'lists') {
            return this.lists(request, rest.slice(2));
        }
        if (root === 'lists' && rest[1] === 'tasks') {
            return this.tasks(request, this.listOf(rest[0]), rest.slice(2));
        }
        throw notFound();
    }

    listOf(id: string): PimCollection {
        if (id === '@default') {
            return this.pim.primary('tasklist');
        }
        try {
            return this.pim.collection(id, 'tasklist');
        } catch {
            throw notFound();
        }
    }

    listResource(list: PimCollection): Record<string, unknown> {
        return { kind: 'tasks#taskList', id: list.id, etag: `"${list.version}"`, title: list.name, updated: list.updated };
    }

    lists(request: Request, rest: string[]): Answer {
        if (!rest.length) {
            if (request.method === 'GET') {
                checkQuery(request.query, ['maxResults', 'pageToken']);
                // the default list first, as Google lists it
                const lists = this.pim.collections('tasklist').sort((a, b) => Number(b.primary) - Number(a.primary));
                return {
                    status: 200,
                    body: {
                        kind: 'tasks#taskLists',
                        etag: `"${this.pim.latest()}"`,
                        ...pageOf(
                            request,
                            lists.map(list => this.listResource(list)),
                            PAGE
                        )
                    }
                };
            }
            if (request.method === 'POST') {
                return {
                    status: 200,
                    body: this.listResource(collectionCall(() => this.pim.createCollection('tasklist', readJson(request).title), LIST_ERRORS))
                };
            }
            throw notAllowed();
        }
        const list = this.listOf(rest[0]);
        switch (request.method) {
            case 'GET':
                return { status: 200, body: this.listResource(list) };
            case 'PATCH':
            case 'PUT': {
                const title = readJson(request).title;
                if (title !== undefined) {
                    collectionCall(() => this.pim.renameCollection(list.id, title), LIST_ERRORS);
                }
                return { status: 200, body: this.listResource(list) };
            }
            case 'DELETE':
                if (list.primary) {
                    throw invalid('The default task list can not be deleted.');
                }
                this.pim.deleteCollection(list.id);
                return { status: 204 };
        }
        throw notAllowed();
    }

    taskResource(item: PimItem, list: PimCollection): Record<string, unknown> {
        const data = item.data;
        const completed = data.status === 'completed';
        return {
            kind: 'tasks#task',
            id: item.id,
            etag: `"${item.version}"`,
            title: data.title || '',
            updated: item.updated,
            selfLink: `https://www.googleapis.com/tasks/v1/lists/${list.id}/tasks/${item.id}`,
            position: String(item.created).replace(/\D/g, '').padStart(20, '0'),
            ...(data.notes ? { notes: data.notes } : {}),
            status: completed ? 'completed' : 'needsAction',
            // Google keeps the date of a due time only
            ...(data.due ? { due: data.due.slice(0, 10) + 'T00:00:00.000Z' } : {}),
            ...(completed && data.completed ? { completed: data.completed } : {}),
            ...(data.parent ? { parent: data.parent } : {}),
            links: []
        };
    }

    taskData(body: Record<string, any>): Record<string, any> {
        for (const key of Object.keys(body)) {
            if (!TASK_FIELDS.includes(key)) {
                throw invalid(`Invalid field: ${key}`);
            }
        }
        const data: Record<string, any> = {};
        if ('title' in body) {
            data.title = String(body.title ?? '');
        }
        if ('notes' in body) {
            data.notes = body.notes ? String(body.notes) : undefined;
        }
        if ('status' in body) {
            if (body.status !== 'needsAction' && body.status !== 'completed') {
                throw invalid(`Invalid value for status: ${body.status}`);
            }
            data.status = body.status === 'completed' ? 'completed' : 'notStarted';
            data.completed =
                body.status === 'completed' ? (typeof body.completed === 'string' ? new Date(body.completed).toISOString() : this.pim.now()) : undefined;
        }
        if ('due' in body) {
            if (body.due !== null && (typeof body.due !== 'string' || Number.isNaN(Date.parse(body.due)))) {
                throw invalid('Invalid value for due.');
            }
            data.due = body.due ? new Date(body.due).toISOString().slice(0, 10) + 'T00:00:00.000Z' : undefined;
        }
        return data;
    }

    tasks(request: Request, list: PimCollection, rest: string[]): Answer {
        if (!rest.length) {
            if (request.method === 'GET') {
                return this.listTasks(request, list);
            }
            if (request.method === 'POST') {
                checkQuery(request.query, ['parent', 'previous']);
                const data = this.taskData(readJson(request));
                if (request.query.get('parent')) {
                    data.parent = request.query.get('parent');
                }
                return { status: 200, body: this.taskResource(this.pim.createItem(list.id, data), list) };
            }
            throw notAllowed();
        }
        let task: PimItem;
        try {
            task = this.pim.item(rest[0], 'task');
        } catch {
            throw notFound();
        }
        if (task.collection !== list.id || rest.length !== 1) {
            throw notFound();
        }
        switch (request.method) {
            case 'GET':
                return { status: 200, body: this.taskResource(task, list) };
            case 'PATCH':
            case 'PUT':
                return { status: 200, body: this.taskResource(this.pim.updateItem(task.id, this.taskData(readJson(request))), list) };
            case 'DELETE':
                this.pim.deleteItem(task.id);
                return { status: 204 };
        }
        throw notAllowed();
    }

    listTasks(request: Request, list: PimCollection): Answer {
        checkQuery(request.query, [
            'maxResults',
            'pageToken',
            'showCompleted',
            'showHidden',
            'showDeleted',
            'updatedMin',
            'completedMin',
            'completedMax',
            'dueMin',
            'dueMax',
            'showAssigned'
        ]);
        const query = request.query;
        const updatedMin = query.get('updatedMin');
        if (updatedMin !== null && Number.isNaN(Date.parse(updatedMin))) {
            throw invalid('Invalid value for updatedMin.');
        }
        const since = updatedMin === null ? null : new Date(updatedMin).toISOString();
        const showCompleted = query.get('showCompleted') !== 'false';
        const changes = since === null ? null : this.pim.changesAfter(list.id, since);
        let tasks = changes ? changes.changed : this.pim.items(list.id);
        if (!showCompleted) {
            tasks = tasks.filter(item => item.data.status !== 'completed');
        }
        const resources: Record<string, unknown>[] = tasks.sort((a, b) => a.created.localeCompare(b.created)).map(item => this.taskResource(item, list));
        if (query.get('showDeleted') === 'true' && changes) {
            for (const id of changes.deleted) {
                resources.push({ kind: 'tasks#task', id, etag: '"0"', deleted: true, updated: since });
            }
        }
        return { status: 200, body: { kind: 'tasks#tasks', etag: `"${this.pim.latest()}"`, ...pageOf(request, resources, PAGE) } };
    }
}

/**
 * Answers a Google Tasks request (its path starts with /tasks/v1/)
 */
export function handleGoogleTasks(server: IMAPServer, provider: OAuthProvider, req: http.IncomingMessage, url: URL): Promise<Answer> {
    return googleEntry(server, provider, req, url, {
        prefix: /^\/tasks\/v1\//,
        scopes: READ_SCOPES,
        via: 'google-tasks',
        bodyLimit: BODY_LIMIT,
        view: (user, scopes) => new GoogleTasks(server, user, scopes)
    });
}
