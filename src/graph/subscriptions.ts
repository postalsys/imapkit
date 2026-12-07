/**
 * Change notifications of the Graph emulator (https://learn.microsoft.com/graph/change-notifications-delivery-webhooks):
 * a client subscribes to the messages of its mailbox, or of one folder, and the server posts a notification to its
 * notification URL for every message created, updated (flags) or deleted there, whatever made the change (IMAP, SMTP,
 * the control API, Graph itself).
 *
 * Like Graph, creating a subscription first validates the notification URL (and the lifecycle URL): it posts
 * `?validationToken=...` and expects the token back as text/plain within 10 seconds. A subscription expires at most
 * 4230 minutes after it was created or renewed. Notifications are posted after the change, without waiting for the
 * receiver, and a receiver that fails is not retried; `failures` on the subscription counts them.
 */

import crypto from 'node:crypto';
import type { IMAPServer } from '../server.js';
import type { Mailbox, Message, NotifyEvent } from '../types.js';
import type { MailStore } from '../mail-store.js';
import { GraphView } from './view.js';

/** Graph's limit for mail subscriptions, in minutes */
export const MAX_EXPIRATION_MINUTES = 4230;
const VALIDATION_TIMEOUT = 10000;
const DELIVERY_TIMEOUT = 10000;
const CHANGE_TYPES = ['created', 'updated', 'deleted'];

export interface Subscription {
    id: string;
    resource: string;
    changeType: string;
    notificationUrl: string;
    lifecycleNotificationUrl: string | null;
    expirationDateTime: string;
    clientState: string | null;
    /** the folder of the resource, null for every folder */
    folder: string | null;
    user: string;
    /** notifications the receiver did not take */
    failures: number;
}

export class SubscriptionError extends Error {
    status: number;
    code: string;
    constructor(status: number, code: string, message: string) {
        super(message);
        this.status = status;
        this.code = code;
    }
}

const subscriptionsOf = (store: MailStore): Map<string, Subscription> => {
    if (!('graphSubscriptions' in store.state)) {
        store.state.graphSubscriptions = new Map();
    }
    return store.state.graphSubscriptions;
};

/** The resource of a subscription as a folder: null for every folder, a folder id or well-known name otherwise */
function resourceFolder(resource: string, user: string): string | null {
    const path = resource.replace(/^\//, '');
    const match = /^(?:me|users\/([^/]+))\/(?:mailFolders(?:\('([^']+)'\)|\/([^/]+))\/)?messages$/i.exec(path);
    if (!match || (match[1] && match[1].toLowerCase() !== user.toLowerCase())) {
        throw new SubscriptionError(
            400,
            'ExtensionError',
            `Resource '${resource}' is not supported: subscribe to me/messages or me/mailFolders('{id}')/messages.`
        );
    }
    return match[2] || match[3] || null;
}

function checkUrl(value: unknown, name: string): string {
    let url: URL;
    try {
        url = new URL(String(value));
    } catch {
        throw new SubscriptionError(400, 'InvalidRequest', `${name} must be a URL.`);
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        throw new SubscriptionError(400, 'InvalidRequest', `${name} must be an http or https URL.`);
    }
    return url.href;
}

function checkExpiration(value: unknown): string {
    const time = Date.parse(String(value));
    if (isNaN(time)) {
        throw new SubscriptionError(400, 'InvalidRequest', 'expirationDateTime must be a date-time.');
    }
    // a minute of slack for the clock of the client
    if (time > Date.now() + (MAX_EXPIRATION_MINUTES + 1) * 60 * 1000) {
        throw new SubscriptionError(400, 'InvalidRequest', `Subscription expiration can only be ${MAX_EXPIRATION_MINUTES} minutes in the future.`);
    }
    if (time <= Date.now()) {
        throw new SubscriptionError(400, 'InvalidRequest', 'Subscription expiration must be in the future.');
    }
    return new Date(time).toISOString();
}

/** Posts the validation token and checks the answer, as Graph does before it creates a subscription */
async function validateUrl(url: string): Promise<void> {
    const token = crypto.randomBytes(24).toString('base64url');
    const target = new URL(url);
    target.searchParams.set('validationToken', token);
    let answer: string;
    try {
        const res = await fetch(target, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, signal: AbortSignal.timeout(VALIDATION_TIMEOUT) });
        answer = res.ok ? await res.text() : '';
    } catch {
        answer = '';
    }
    if (answer !== token) {
        throw new SubscriptionError(
            400,
            'InvalidRequest',
            `Subscription validation request failed. Notification endpoint must respond with 200 OK to validation request: ${url}`
        );
    }
}

const describe = (subscription: Subscription): Record<string, unknown> => ({
    id: subscription.id,
    resource: subscription.resource,
    applicationId: null,
    changeType: subscription.changeType,
    clientState: subscription.clientState,
    notificationUrl: subscription.notificationUrl,
    lifecycleNotificationUrl: subscription.lifecycleNotificationUrl,
    expirationDateTime: subscription.expirationDateTime.replace(/\.\d{3}Z$/, 'Z')
});

/** Creates a subscription for the account of the store, after validating its URLs */
export async function createSubscription(store: MailStore, user: string, body: Record<string, any>): Promise<Record<string, unknown>> {
    const changeTypes = String(body.changeType || '')
        .split(',')
        .map(type => type.trim())
        .filter(Boolean);
    if (!changeTypes.length || changeTypes.some(type => !CHANGE_TYPES.includes(type))) {
        throw new SubscriptionError(400, 'InvalidRequest', "changeType must be created, updated or deleted, joined with ','.");
    }
    const folder = resourceFolder(String(body.resource || ''), user);
    const notificationUrl = checkUrl(body.notificationUrl, 'notificationUrl');
    const lifecycleNotificationUrl = body.lifecycleNotificationUrl ? checkUrl(body.lifecycleNotificationUrl, 'lifecycleNotificationUrl') : null;
    const expirationDateTime = checkExpiration(body.expirationDateTime);
    if (body.clientState !== undefined && (typeof body.clientState !== 'string' || body.clientState.length > 128)) {
        throw new SubscriptionError(400, 'InvalidRequest', 'clientState is a string of at most 128 characters.');
    }
    await validateUrl(notificationUrl);
    if (lifecycleNotificationUrl) {
        await validateUrl(lifecycleNotificationUrl);
    }
    const subscription: Subscription = {
        id: crypto.randomUUID(),
        resource: String(body.resource),
        changeType: changeTypes.join(','),
        notificationUrl,
        lifecycleNotificationUrl,
        expirationDateTime,
        clientState: body.clientState ?? null,
        folder,
        user,
        failures: 0
    };
    subscriptionsOf(store).set(subscription.id, subscription);
    return describe(subscription);
}

function requireSubscription(store: MailStore, id: string): Subscription {
    const subscription = subscriptionsOf(store).get(id);
    if (!subscription) {
        throw new SubscriptionError(404, 'ResourceNotFound', `The object was not found. Subscription '${id}' does not exist.`);
    }
    return subscription;
}

export function getSubscription(store: MailStore, id: string): Record<string, unknown> {
    return describe(requireSubscription(store, id));
}

export function listSubscriptions(store: MailStore): Record<string, unknown> {
    return { value: [...subscriptionsOf(store).values()].map(describe) };
}

/** Renews a subscription: a new expirationDateTime is the only change Graph takes */
export function updateSubscription(store: MailStore, id: string, body: Record<string, any>): Record<string, unknown> {
    const subscription = requireSubscription(store, id);
    subscription.expirationDateTime = checkExpiration(body.expirationDateTime);
    return describe(subscription);
}

export function deleteSubscription(store: MailStore, id: string): void {
    requireSubscription(store, id);
    subscriptionsOf(store).delete(id);
}

/**
 * Posts notifications for the changes of every account to the subscriptions that ask for them
 *
 * @param server IMAP server
 */
export function deliverNotifications(server: IMAPServer): void {
    const post = (subscription: Subscription, entries: Record<string, unknown>[]) => {
        fetch(subscription.notificationUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ value: entries }),
            signal: AbortSignal.timeout(DELIVERY_TIMEOUT)
        })
            .then(res => {
                if (!res.ok) {
                    subscription.failures++;
                }
                return res.arrayBuffer();
            })
            .catch(() => {
                subscription.failures++;
            });
    };

    const notify = (mailbox: Mailbox, messages: Message[], changeType: string) => {
        const subscriptions = mailbox.store && mailbox.store.state.graphSubscriptions;
        if (!subscriptions || !subscriptions.size || !messages.length) {
            return;
        }
        const view = new GraphView(mailbox.store);
        const now = Date.now();
        for (const subscription of subscriptions.values() as Iterable<Subscription>) {
            if (Date.parse(subscription.expirationDateTime) <= now || !subscription.changeType.split(',').includes(changeType)) {
                continue;
            }
            if (subscription.folder && view.folder(subscription.folder) !== mailbox) {
                continue;
            }
            const userId = Buffer.from(subscription.user).toString('hex').slice(0, 32);
            post(
                subscription,
                messages.map(message => {
                    const id = view.messageId(mailbox, message);
                    return {
                        subscriptionId: subscription.id,
                        subscriptionExpirationDateTime: subscription.expirationDateTime,
                        changeType,
                        resource: `Users/${userId}/Messages/${id}`,
                        resourceData: { '@odata.type': '#Microsoft.Graph.Message', '@odata.id': `Users/${userId}/Messages/${id}`, id },
                        clientState: subscription.clientState,
                        tenantId: '00000000-0000-0000-0000-000000000000'
                    };
                })
            );
        }
    };

    server.on('append', (mailbox: Mailbox, messages: Message[]) => notify(mailbox, messages, 'created'));
    server.on('expunge', (mailbox: Mailbox, messages: Message[]) => notify(mailbox, messages, 'deleted'));
    server.on('notify', (event: NotifyEvent) => {
        if (event.command.flagUpdate && event.mailbox && typeof event.mailbox === 'object') {
            notify(event.mailbox, event.command.flagUpdate, 'updated');
        }
    });
}
