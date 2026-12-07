/**
 * The Cloud Pub/Sub REST API (src/pubsub/pubsub.ts) on the HTTP server of the OAuth provider, with `oauth.google`:
 * topics (create, get, delete, getIamPolicy, setIamPolicy, publish) and subscriptions (create, get, patch, delete,
 * pull, acknowledge) under /v1/projects/{project}/. A request carries an access token with the pubsub or
 * cloud-platform scope, typically a service account's from the JWT bearer grant.
 */

import type http from 'node:http';
import type { IMAPServer } from '../server.js';
import type { OAuthProvider } from '../oauth/provider.js';
import { readRaw } from '../rest.js';
import { PubSubError } from './pubsub.js';

const PUBSUB_SCOPES = ['https://www.googleapis.com/auth/pubsub', 'https://www.googleapis.com/auth/cloud-platform'];
const BODY_LIMIT = 10 * 1024 * 1024;

interface Answer {
    status: number;
    body?: unknown;
}

export async function handlePubSub(server: IMAPServer, provider: OAuthProvider, req: http.IncomingMessage, url: URL): Promise<Answer> {
    try {
        const pubsub = server.pubsub;
        const token = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '')?.[1];
        const record = token ? provider.tokens.get(token) : undefined;
        if (!pubsub || !record || provider.tokenProblem(record)) {
            throw new PubSubError(401, 'UNAUTHENTICATED', 'Request had invalid authentication credentials.');
        }
        if (!record.scope.some(scope => PUBSUB_SCOPES.includes(scope))) {
            throw new PubSubError(403, 'PERMISSION_DENIED', 'Request had insufficient authentication scopes.');
        }
        const match = /^\/v1\/(projects\/[^/:]+\/(topics|subscriptions)\/[^/:]+)(?::([a-zA-Z]+))?$/.exec(url.pathname);
        if (!match) {
            throw new PubSubError(404, 'NOT_FOUND', 'The requested URL was not found on this server.');
        }
        const [, name, kind, verb] = match;
        const method = (req.method || 'GET').toUpperCase();
        const raw = await readRaw(req, BODY_LIMIT, () => new PubSubError(413, 'INVALID_ARGUMENT', 'Request payload size exceeds the limit.'));
        let body: Record<string, any> = {};
        if (raw.length) {
            try {
                body = JSON.parse(raw.toString('utf-8'));
            } catch {
                throw new PubSubError(400, 'INVALID_ARGUMENT', 'Invalid JSON payload received.');
            }
        }
        const key = `${method} ${kind}${verb ? ':' + verb : ''}`;
        switch (key) {
            case 'PUT topics':
                return { status: 200, body: pubsub.createTopic(name, body) };
            case 'GET topics':
                return { status: 200, body: pubsub.describeTopic(pubsub.requireTopic(name)) };
            case 'DELETE topics':
                pubsub.deleteTopic(name);
                return { status: 200, body: {} };
            case 'GET topics:getIamPolicy':
            case 'POST topics:getIamPolicy':
                return { status: 200, body: pubsub.getPolicy(name) };
            case 'POST topics:setIamPolicy':
                return { status: 200, body: pubsub.setPolicy(name, body) };
            case 'POST topics:publish': {
                const messages = Array.isArray(body.messages) ? body.messages : [];
                if (!messages.length) {
                    throw new PubSubError(400, 'INVALID_ARGUMENT', 'The request contains no messages.');
                }
                return {
                    status: 200,
                    body: {
                        messageIds: messages.map((message: any) => pubsub.publish(name, Buffer.from(String(message.data || ''), 'base64'), message.attributes))
                    }
                };
            }
            case 'PUT subscriptions':
                return { status: 200, body: pubsub.createSubscription(name, body) };
            case 'GET subscriptions':
                return { status: 200, body: pubsub.describeSubscription(pubsub.requireSubscription(name)) };
            case 'PATCH subscriptions':
                return { status: 200, body: pubsub.updateSubscription(name, body) };
            case 'DELETE subscriptions':
                pubsub.deleteSubscription(name);
                return { status: 200, body: {} };
            case 'POST subscriptions:pull': {
                // a held pull ends when its client disconnects, taking nothing
                const gone = new AbortController();
                const onClose = () => gone.abort();
                req.socket.once('close', onClose);
                try {
                    return { status: 200, body: await pubsub.pull(name, body, gone.signal) };
                } finally {
                    req.socket.off('close', onClose);
                }
            }
            case 'POST subscriptions:acknowledge':
                return { status: 200, body: pubsub.acknowledge(name, body) };
        }
        throw new PubSubError(404, 'NOT_FOUND', 'The requested URL was not found on this server.');
    } catch (err) {
        req.resume();
        if (err instanceof PubSubError) {
            return { status: err.code, body: err.body() };
        }
        throw err;
    }
}
