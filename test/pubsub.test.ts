// Cloud Pub/Sub on the OAuth provider (src/pubsub/, with `oauth.google`) and the JWT bearer grant of service accounts:
// a service account signs in with its key, sets up a topic that Gmail may publish to and a pull subscription, a Gmail
// watch publishes a notification for every change of the account, and a held pull wakes up for it.

import { describe, it } from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import { setupOAuth, signIn } from './helpers/oauth.js';

const SERVICE = 'emailengine@conformance-1.iam.gserviceaccount.com';
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const PUBSUB = 'https://www.googleapis.com/auth/pubsub';
const TOPIC = 'projects/conformance-1/topics/gmail-changes';
const SUBSCRIPTION = 'projects/conformance-1/subscriptions/gmail-changes-pull';

function assertion(claims: Record<string, unknown>, key: crypto.KeyObject = privateKey): string {
    const now = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(
        JSON.stringify({ iss: SERVICE, scope: PUBSUB, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600, ...claims })
    ).toString('base64url');
    const signature = crypto.sign('RSA-SHA256', Buffer.from(header + '.' + payload), key).toString('base64url');
    return `${header}.${payload}.${signature}`;
}

describe('Cloud Pub/Sub and service accounts', () => {
    const ctx = setupOAuth(() => ({
        oauth: { google: true, serviceAccounts: { [SERVICE]: publicKey.export({ type: 'spki', format: 'pem' }) as string }, pubsubPullWait: 3000 },
        plugins: ['SPECIAL-USE'],
        storage: { INBOX: {}, '': { folders: { '[Gmail]': { flags: ['\\Noselect'], folders: { 'All Mail': { 'special-use': '\\All' } } } } } },
        users: { 'alice@example.com': { password: 'pw' } }
    }));

    const grant = async (claims: Record<string, unknown> = {}, key?: crypto.KeyObject) => {
        const res = await fetch(ctx.issuer + '/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: assertion(claims, key) })
        });
        return { status: res.status, body: (await res.json()) as any };
    };

    const call = async (token: string, method: string, path: string, body?: unknown) => {
        const res = await fetch(ctx.issuer + path, {
            method,
            headers: { Authorization: 'Bearer ' + token, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {})
        });
        const text = await res.text();
        return { status: res.status, body: text ? JSON.parse(text) : null };
    };

    it('signs a service account in with its key, and only with its key', async () => {
        const ok = await grant();
        assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
        assert.strictEqual(ok.body.token_type, 'Bearer');
        const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
        assert.strictEqual((await grant({}, other)).body.error, 'invalid_grant');
        assert.strictEqual((await grant({ aud: 'https://elsewhere.example/token' })).body.error, 'invalid_grant');
        assert.strictEqual((await grant({ iss: 'nobody@example.com' })).body.error, 'invalid_grant');
        assert.strictEqual((await grant({ scope: 'https://www.googleapis.com/auth/unknown' })).body.error, 'invalid_scope');
        // the service account's own token reads no mailbox
        assert.strictEqual((await call(ok.body.access_token, 'GET', '/gmail/v1/users/me/profile')).status, 401);
        // with sub, the token is the user's (domain-wide delegation)
        const delegated = await grant({ sub: 'alice@example.com', scope: 'https://mail.google.com/' });
        assert.strictEqual((await call(delegated.body.access_token, 'GET', '/gmail/v1/users/me/profile')).body.emailAddress, 'alice@example.com');
    });

    it('creates a topic with a policy, a pull subscription, and refuses a stale policy etag', async () => {
        const token = (await grant()).body.access_token;
        assert.strictEqual((await call(token, 'PUT', `/v1/${TOPIC}`, {})).status, 200);
        assert.strictEqual((await call(token, 'PUT', `/v1/${TOPIC}`, {})).status, 409);
        const policy = (await call(token, 'GET', `/v1/${TOPIC}:getIamPolicy`)).body;
        const binding = { role: 'roles/pubsub.publisher', members: ['serviceAccount:gmail-api-push@system.gserviceaccount.com'] };
        assert.strictEqual((await call(token, 'POST', `/v1/${TOPIC}:setIamPolicy`, { policy: { bindings: [binding], etag: policy.etag } })).status, 200);
        assert.strictEqual((await call(token, 'POST', `/v1/${TOPIC}:setIamPolicy`, { policy: { bindings: [], etag: policy.etag } })).status, 409);
        const created = await call(token, 'PUT', `/v1/${SUBSCRIPTION}`, { topic: TOPIC, ackDeadlineSeconds: 10 });
        assert.deepStrictEqual([created.status, created.body.topic], [200, TOPIC]);
        assert.strictEqual(
            (await call(token, 'PUT', '/v1/projects/conformance-1/subscriptions/missing-topic', { topic: 'projects/conformance-1/topics/none' })).status,
            404
        );
        const user = await signIn(ctx, { scope: 'openid email offline_access https://mail.google.com/', login_hint: 'alice@example.com' });
        assert.strictEqual((await call(user.access_token, 'PUT', `/v1/${TOPIC}`, {})).status, 403, 'no pubsub scope');
    });

    it('a held pull whose client went away takes nothing, so the next pull gets the message at once', async () => {
        const token = (await grant()).body.access_token;
        const topic = 'projects/conformance-1/topics/abandoned';
        const subscription = 'projects/conformance-1/subscriptions/abandoned-pull';
        await call(token, 'PUT', `/v1/${topic}`, {});
        await call(token, 'PUT', `/v1/${subscription}`, { topic, ackDeadlineSeconds: 600 });

        // a client holds a pull and gives up on it
        const abandoned = new AbortController();
        const held = fetch(ctx.issuer + `/v1/${subscription}:pull`, {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
            body: JSON.stringify({ maxMessages: 10, returnImmediately: false }),
            signal: abandoned.signal
        }).catch(err => err);
        await new Promise(resolve => setTimeout(resolve, 100));
        abandoned.abort();
        await held;
        await new Promise(resolve => setTimeout(resolve, 100));

        await call(token, 'POST', `/v1/${topic}:publish`, { messages: [{ data: Buffer.from('after the abandoned pull').toString('base64') }] });
        const pulled = (await call(token, 'POST', `/v1/${subscription}:pull`, { maxMessages: 10, returnImmediately: true })).body;
        assert.strictEqual(pulled.receivedMessages?.length, 1, 'the message was not hidden by the abandoned pull');
        assert.strictEqual(pulled.receivedMessages[0].deliveryAttempt, 1);
    });

    it('publishes a Gmail change to a watched topic, and a held pull wakes up for it', async () => {
        const token = (await grant()).body.access_token;
        await call(token, 'PUT', `/v1/${TOPIC}`, {});
        await call(token, 'PUT', `/v1/${SUBSCRIPTION}`, { topic: TOPIC });
        const user = (await signIn(ctx, { scope: 'openid email offline_access https://mail.google.com/', login_hint: 'alice@example.com' })).access_token;

        // Gmail may not publish to the topic yet
        assert.strictEqual((await call(user, 'POST', '/gmail/v1/users/me/watch', { topicName: TOPIC })).status, 403);
        const policy = (await call(token, 'GET', `/v1/${TOPIC}:getIamPolicy`)).body;
        await call(token, 'POST', `/v1/${TOPIC}:setIamPolicy`, {
            policy: { etag: policy.etag, bindings: [{ role: 'roles/pubsub.publisher', members: ['serviceAccount:gmail-api-push@system.gserviceaccount.com'] }] }
        });
        const watch = await call(user, 'POST', '/gmail/v1/users/me/watch', { topicName: TOPIC, labelIds: ['INBOX'] });
        assert.strictEqual(watch.status, 200, JSON.stringify(watch.body));

        const pulling = call(token, 'POST', `/v1/${SUBSCRIPTION}:pull`, { maxMessages: 10, returnImmediately: false });
        await new Promise(resolve => setTimeout(resolve, 100));
        ctx.server.withStore(ctx.server.getStore('alice@example.com'), () => ctx.server.control.addMessage('INBOX', { raw: 'Subject: watched\r\n\r\nx\r\n' }));
        const pulled = (await pulling).body;
        assert.strictEqual(pulled.receivedMessages.length, 1);
        const data = JSON.parse(Buffer.from(pulled.receivedMessages[0].message.data, 'base64').toString());
        assert.strictEqual(data.emailAddress, 'alice@example.com');
        const history = (await call(user, 'GET', `/gmail/v1/users/me/history?startHistoryId=${Number(data.historyId) - 1}`)).body;
        assert.strictEqual(history.history[0].messagesAdded.length, 1);

        assert.strictEqual((await call(token, 'POST', `/v1/${SUBSCRIPTION}:acknowledge`, { ackIds: [pulled.receivedMessages[0].ackId] })).status, 200);
        const empty = await call(token, 'POST', `/v1/${SUBSCRIPTION}:pull`, { maxMessages: 10, returnImmediately: true });
        assert.deepStrictEqual(empty.body, {});

        assert.strictEqual((await call(user, 'POST', '/gmail/v1/users/me/stop', {})).status, 204);
        ctx.server.withStore(ctx.server.getStore('alice@example.com'), () =>
            ctx.server.control.addMessage('INBOX', { raw: 'Subject: unwatched\r\n\r\nx\r\n' })
        );
        assert.deepStrictEqual((await call(token, 'POST', `/v1/${SUBSCRIPTION}:pull`, { maxMessages: 10, returnImmediately: true })).body, {});
    });
});
