/**
 * The Cloud Pub/Sub emulator of the `oauth.google` option (https://cloud.google.com/pubsub/docs/reference/rest): topics
 * with an IAM policy, pull subscriptions with acknowledgements, and the publishing Gmail does for `users.watch`. Gmail
 * publishes `{ emailAddress, historyId }` to the topic of a watch for every change of the account, as Google does, and
 * only while the topic's policy lets `serviceAccount:gmail-api-push@system.gserviceaccount.com` publish.
 *
 * Topics and subscriptions belong to the server, not to an account, like the projects they are named under. A pull
 * that asks to wait (`returnImmediately: false`) is held until a message arrives or `pullWait` milliseconds pass.
 * An unacknowledged message is delivered again once its ack deadline passes.
 */

import crypto from 'node:crypto';

export const GMAIL_PUSH_MEMBER = 'serviceAccount:gmail-api-push@system.gserviceaccount.com';
export const PUBLISHER_ROLE = 'roles/pubsub.publisher';
const DEFAULT_ACK_DEADLINE = 10;
const MAX_MESSAGES = 1000;

export class PubSubError extends Error {
    code: number;
    status: string;
    constructor(code: number, status: string, message: string) {
        super(message);
        this.code = code;
        this.status = status;
    }
    body(): Record<string, unknown> {
        return { error: { code: this.code, message: this.message, status: this.status } };
    }
}

export interface Policy {
    version?: number;
    etag: string;
    bindings: { role: string; members: string[] }[];
}

interface Topic {
    name: string;
    labels: Record<string, string>;
    policy: Policy;
}

interface PendingMessage {
    ackId: string;
    message: { data: string; messageId: string; publishTime: string; attributes?: Record<string, string> };
    /** when it may be delivered (again) */
    visibleAt: number;
    deliveryAttempt: number;
}

interface Subscription {
    name: string;
    topic: string;
    ackDeadlineSeconds: number;
    expirationPolicy: Record<string, unknown>;
    messageRetentionDuration: string;
    messages: PendingMessage[];
    waiters: Set<() => void>;
}

const TOPIC_NAME = /^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/topics\/[A-Za-z][\w.~+%-]{2,254}$/;
const SUBSCRIPTION_NAME = /^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/subscriptions\/[A-Za-z][\w.~+%-]{2,254}$/;

const newEtag = () => crypto.randomBytes(6).toString('base64');

export class PubSub {
    topics = new Map<string, Topic>();
    subscriptions = new Map<string, Subscription>();
    pullWait: number;
    counter = 0;

    constructor(options: { pullWait?: number | undefined } = {}) {
        this.pullWait = options.pullWait ?? 20000;
    }

    requireTopic(name: string): Topic {
        const topic = this.topics.get(name);
        if (!topic) {
            throw new PubSubError(404, 'NOT_FOUND', `Resource not found (resource=${name.split('/').pop()}).`);
        }
        return topic;
    }

    requireSubscription(name: string): Subscription {
        const subscription = this.subscriptions.get(name);
        if (!subscription) {
            throw new PubSubError(404, 'NOT_FOUND', `Resource not found (resource=${name.split('/').pop()}).`);
        }
        return subscription;
    }

    describeTopic(topic: Topic): Record<string, unknown> {
        return { name: topic.name, ...(Object.keys(topic.labels).length ? { labels: topic.labels } : {}) };
    }

    describeSubscription(subscription: Subscription): Record<string, unknown> {
        return {
            name: subscription.name,
            topic: subscription.topic,
            pushConfig: {},
            ackDeadlineSeconds: subscription.ackDeadlineSeconds,
            messageRetentionDuration: subscription.messageRetentionDuration,
            expirationPolicy: subscription.expirationPolicy,
            state: 'ACTIVE'
        };
    }

    createTopic(name: string, body: Record<string, any>): Record<string, unknown> {
        if (!TOPIC_NAME.test(name)) {
            throw new PubSubError(400, 'INVALID_ARGUMENT', `Invalid [topics] name: (name=${name})`);
        }
        if (this.topics.has(name)) {
            throw new PubSubError(409, 'ALREADY_EXISTS', 'Resource already exists in the project (resource=' + name.split('/').pop() + ').');
        }
        const topic: Topic = { name, labels: body.labels || {}, policy: { version: 1, etag: newEtag(), bindings: [] } };
        this.topics.set(name, topic);
        return this.describeTopic(topic);
    }

    deleteTopic(name: string): void {
        this.requireTopic(name);
        this.topics.delete(name);
        // the subscriptions stay, detached, like on Pub/Sub
        for (const subscription of this.subscriptions.values()) {
            if (subscription.topic === name) {
                subscription.topic = '_deleted-topic_';
            }
        }
    }

    getPolicy(name: string): Policy {
        return this.requireTopic(name).policy;
    }

    setPolicy(name: string, body: Record<string, any>): Policy {
        const topic = this.requireTopic(name);
        const policy = body && body.policy;
        if (!policy || !Array.isArray(policy.bindings || [])) {
            throw new PubSubError(400, 'INVALID_ARGUMENT', 'Request contains an invalid argument: policy is required.');
        }
        if (policy.etag && policy.etag !== topic.policy.etag) {
            throw new PubSubError(409, 'ABORTED', 'There were concurrent policy changes. Please retry the whole read-modify-write with exponential backoff.');
        }
        topic.policy = {
            version: policy.version || 1,
            etag: newEtag(),
            bindings: (policy.bindings || []).map((binding: any) => ({ role: String(binding.role), members: (binding.members || []).map(String) }))
        };
        return topic.policy;
    }

    /** Whether Gmail may publish to a topic: its policy grants the Gmail push account the publisher role */
    gmailMayPublish(name: string): boolean {
        const topic = this.topics.get(name);
        return !!topic && topic.policy.bindings.some(binding => binding.role === PUBLISHER_ROLE && binding.members.includes(GMAIL_PUSH_MEMBER));
    }

    createSubscription(name: string, body: Record<string, any>): Record<string, unknown> {
        if (!SUBSCRIPTION_NAME.test(name)) {
            throw new PubSubError(400, 'INVALID_ARGUMENT', `Invalid [subscriptions] name: (name=${name})`);
        }
        if (this.subscriptions.has(name)) {
            throw new PubSubError(409, 'ALREADY_EXISTS', 'Resource already exists in the project (resource=' + name.split('/').pop() + ').');
        }
        this.requireTopic(String(body.topic || ''));
        const deadline = body.ackDeadlineSeconds === undefined ? DEFAULT_ACK_DEADLINE : Number(body.ackDeadlineSeconds);
        if (!Number.isInteger(deadline) || deadline < 10 || deadline > 600) {
            throw new PubSubError(400, 'INVALID_ARGUMENT', 'Invalid ackDeadlineSeconds: it must be between 10 and 600.');
        }
        const subscription: Subscription = {
            name,
            topic: String(body.topic),
            ackDeadlineSeconds: deadline,
            expirationPolicy: body.expirationPolicy || { ttl: '2678400s' },
            messageRetentionDuration: body.messageRetentionDuration || '604800s',
            messages: [],
            waiters: new Set()
        };
        this.subscriptions.set(name, subscription);
        return this.describeSubscription(subscription);
    }

    updateSubscription(name: string, body: Record<string, any>): Record<string, unknown> {
        const subscription = this.requireSubscription(name);
        const fields = String(body.updateMask || '')
            .split(',')
            .map(field => field.trim())
            .filter(Boolean);
        const changes = body.subscription || {};
        for (const field of fields) {
            if (field === 'expirationPolicy' || field === 'expiration_policy') {
                subscription.expirationPolicy = changes.expirationPolicy || {};
            } else if (field === 'ackDeadlineSeconds' || field === 'ack_deadline_seconds') {
                subscription.ackDeadlineSeconds = Number(changes.ackDeadlineSeconds) || DEFAULT_ACK_DEADLINE;
            } else if (field === 'messageRetentionDuration' || field === 'message_retention_duration') {
                subscription.messageRetentionDuration = String(changes.messageRetentionDuration);
            } else {
                throw new PubSubError(
                    400,
                    'INVALID_ARGUMENT',
                    `Invalid update_mask provided in the UpdateSubscriptionRequest: the field ${field} can not be updated.`
                );
            }
        }
        return this.describeSubscription(subscription);
    }

    deleteSubscription(name: string): void {
        const subscription = this.requireSubscription(name);
        this.subscriptions.delete(name);
        for (const wake of subscription.waiters) {
            wake();
        }
    }

    /** Publishes to every subscription of a topic */
    publish(topicName: string, data: Buffer, attributes?: Record<string, string>): string {
        this.requireTopic(topicName);
        this.counter += 1;
        const messageId = String(1000000000 + this.counter);
        const publishTime = new Date().toISOString();
        for (const subscription of this.subscriptions.values()) {
            if (subscription.topic !== topicName) {
                continue;
            }
            subscription.messages.push({
                ackId: crypto.randomBytes(18).toString('base64url'),
                message: { data: data.toString('base64'), messageId, publishTime, ...(attributes ? { attributes } : {}) },
                visibleAt: 0,
                deliveryAttempt: 0
            });
            for (const wake of subscription.waiters) {
                wake();
            }
        }
        return messageId;
    }

    take(subscription: Subscription, max: number): Record<string, unknown>[] {
        const now = Date.now();
        const out: Record<string, unknown>[] = [];
        for (const entry of subscription.messages) {
            if (out.length >= max) {
                break;
            }
            if (entry.visibleAt > now) {
                continue;
            }
            entry.deliveryAttempt += 1;
            // a fresh ack id per delivery: an ack of an earlier delivery does not count
            entry.ackId = crypto.randomBytes(18).toString('base64url');
            entry.visibleAt = now + subscription.ackDeadlineSeconds * 1000;
            out.push({ ackId: entry.ackId, message: entry.message, deliveryAttempt: entry.deliveryAttempt });
        }
        return out;
    }

    /**
     * Pulls messages; with returnImmediately false, waits for one up to pullWait. A pull whose client went away
     * (signal aborted) takes nothing, as on Pub/Sub, so a message published meanwhile is not hidden until its ack
     * deadline by a delivery nobody receives
     */
    async pull(name: string, body: Record<string, any>, signal?: AbortSignal): Promise<Record<string, unknown>> {
        const subscription = this.requireSubscription(name);
        const max = Number(body.maxMessages);
        if (!Number.isInteger(max) || max < 1 || max > MAX_MESSAGES) {
            throw new PubSubError(400, 'INVALID_ARGUMENT', 'Invalid maxMessages: it must be between 1 and 1000.');
        }
        if (signal?.aborted) {
            return {};
        }
        let received = this.take(subscription, max);
        if (!received.length && body.returnImmediately !== true && this.pullWait > 0) {
            await new Promise<void>(resolve => {
                const timer = setTimeout(done, this.pullWait);
                timer.unref();
                function done() {
                    clearTimeout(timer);
                    subscription.waiters.delete(done);
                    signal?.removeEventListener('abort', done);
                    resolve();
                }
                subscription.waiters.add(done);
                signal?.addEventListener('abort', done, { once: true });
            });
            received = this.subscriptions.has(name) && !signal?.aborted ? this.take(subscription, max) : [];
        }
        return received.length ? { receivedMessages: received } : {};
    }

    acknowledge(name: string, body: Record<string, any>): Record<string, unknown> {
        const subscription = this.requireSubscription(name);
        const ackIds = new Set<string>(Array.isArray(body.ackIds) ? body.ackIds.map(String) : []);
        if (!ackIds.size) {
            throw new PubSubError(400, 'INVALID_ARGUMENT', 'Invalid ackIds: at least one is required.');
        }
        subscription.messages = subscription.messages.filter(entry => !ackIds.has(entry.ackId));
        return {};
    }

    /** Wakes every held pull, for a server that stops */
    close(): void {
        for (const subscription of this.subscriptions.values()) {
            for (const wake of subscription.waiters) {
                wake();
            }
        }
    }
}
