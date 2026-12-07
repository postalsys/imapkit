// The Gmail API of the OAuth provider (src/gmail/, the `oauth.google` option): the same mailboxes IMAP shows, read and
// changed the way the Gmail API does it, authorized by the provider's access tokens, with history from the change log.

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { setupOAuth, signIn, pkce, request, redirectParams, token } from './helpers/oauth.js';

const message = (n: number, extra = '') =>
    `From: Sender ${n} <sender${n}@example.com>\r\nTo: alice@example.com\r\nSubject: Message ${n}\r\nMessage-ID: <msg${n}@example.com>\r\nDate: Mon, 1 Jan 2024 10:0${n}:00 +0000\r\n${extra}\r\nHello number ${n}\r\n`;

const withAttachment =
    'From: att@example.com\r\nTo: alice@example.com\r\nSubject: With a file\r\nMessage-ID: <att@example.com>\r\nMIME-Version: 1.0\r\n' +
    'Content-Type: multipart/mixed; boundary=b1\r\n\r\n--b1\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nSee the file=3D\r\n' +
    '--b1\r\nContent-Type: application/octet-stream; name=data.bin\r\nContent-Disposition: attachment; filename=data.bin\r\nContent-Transfer-Encoding: base64\r\n\r\nAAECAw==\r\n--b1--\r\n';

function storage() {
    return {
        INBOX: {
            messages: [
                { raw: message(1), flags: ['\\Seen'], internaldate: '01-Jan-2024 10:01:00 +0000' },
                { raw: message(2), flags: [], internaldate: '01-Jan-2024 10:02:00 +0000' },
                { raw: withAttachment, flags: ['\\Seen'], internaldate: '01-Jan-2024 10:03:00 +0000' }
            ]
        },
        '': {
            folders: {
                Work: {},
                '[Gmail]': {
                    flags: ['\\Noselect'],
                    folders: {
                        'All Mail': { 'special-use': '\\All' },
                        Sent: { 'special-use': '\\Sent' },
                        Drafts: { 'special-use': '\\Drafts' },
                        Trash: { 'special-use': '\\Trash' },
                        Spam: { 'special-use': '\\Junk' }
                    }
                }
            }
        }
    };
}

const GMAIL = 'https://mail.google.com/';

describe('Gmail API', () => {
    const ctx = setupOAuth(() => ({
        oauth: { google: true },
        plugins: ['SPECIAL-USE', 'MOVE'],
        storage: storage(),
        users: { 'alice@example.com': { password: 'pw' }, 'bob@example.com': { password: 'pw' } }
    }));

    const accessToken = async (scope = `openid email offline_access ${GMAIL}`, user = 'alice@example.com') =>
        (await signIn(ctx, { scope, login_hint: user })).access_token as string;

    const api = async (path: string, init: { method?: string; body?: unknown; token?: string; raw?: Buffer; contentType?: string } = {}) => {
        const headers: Record<string, string> = {};
        if (init.token !== '') {
            headers.Authorization = 'Bearer ' + (init.token || (await accessToken()));
        }
        let body: string | Buffer | undefined;
        if (init.raw) {
            body = init.raw;
            headers['Content-Type'] = init.contentType || 'message/rfc822';
        } else if (init.body !== undefined) {
            body = JSON.stringify(init.body);
            headers['Content-Type'] = 'application/json';
        }
        const res = await fetch(ctx.issuer + path, { method: init.method || (body ? 'POST' : 'GET'), headers, ...(body !== undefined ? { body } : {}) });
        const text = await res.text();
        return { status: res.status, body: text ? JSON.parse(text) : null };
    };

    it('needs an access token with a Gmail scope, and answers errors the way Google does', async () => {
        const none = await api('/gmail/v1/users/me/profile', { token: '' });
        assert.strictEqual(none.status, 401);
        assert.strictEqual(none.body.error.status, 'UNAUTHENTICATED');
        const mailOnly = await api('/gmail/v1/users/me/profile', { token: await accessToken('openid email mail') });
        assert.strictEqual(mailOnly.status, 403);
        const other = await api('/gmail/v1/users/bob@example.com/profile');
        assert.strictEqual(other.status, 403);
        const unknown = await api('/gmail/v1/users/me/nothing');
        assert.strictEqual(unknown.status, 404);

        const profile = await api('/gmail/v1/users/me/profile');
        assert.strictEqual(profile.status, 200);
        assert.strictEqual(profile.body.emailAddress, 'alice@example.com');
        assert.strictEqual(profile.body.messagesTotal, 3);
        assert.match(profile.body.historyId, /^\d+$/);

        // a read-only token reads, and can not change anything
        const readOnly = await accessToken(`openid https://www.googleapis.com/auth/gmail.readonly`);
        assert.strictEqual((await api('/gmail/v1/users/me/labels', { token: readOnly })).status, 200);
        assert.strictEqual((await api('/gmail/v1/users/me/labels', { token: readOnly, body: { name: 'X' } })).status, 403);
    });

    it('lists the labels: INBOX, the special-use mailboxes as system labels, the others as user labels', async () => {
        const { body } = await api('/gmail/v1/users/me/labels');
        const byId = Object.fromEntries(body.labels.map((label: any) => [label.id, label]));
        for (const id of ['INBOX', 'SENT', 'DRAFT', 'TRASH', 'SPAM', 'UNREAD', 'STARRED']) {
            assert.strictEqual(byId[id].type, 'system', id);
        }
        const work = body.labels.find((label: any) => label.name === 'Work');
        assert.match(work.id, /^Label_\d+$/);
        assert.strictEqual(work.type, 'user');
        assert.ok(!body.labels.some((label: any) => /All Mail|\[Gmail\]$/.test(label.name)), 'All Mail and \\Noselect levels are no labels');

        const inbox = await api('/gmail/v1/users/me/labels/INBOX');
        assert.deepStrictEqual([inbox.body.messagesTotal, inbox.body.messagesUnread], [3, 1]);

        const created = await api('/gmail/v1/users/me/labels', { body: { name: 'Projects' } });
        assert.strictEqual(created.status, 200);
        const renamed = await api('/gmail/v1/users/me/labels/' + created.body.id, { method: 'PATCH', body: { name: 'Done' } });
        assert.strictEqual(renamed.body.id, created.body.id);
        assert.strictEqual(renamed.body.name, 'Done');
        assert.strictEqual((await api('/gmail/v1/users/me/labels/' + created.body.id, { method: 'DELETE' })).status, 204);
        assert.strictEqual((await api('/gmail/v1/users/me/labels/' + created.body.id)).status, 404);
    });

    it('lists messages newest first, a page at a time, narrowed by labels and search operators', async () => {
        const all = await api('/gmail/v1/users/me/messages');
        assert.strictEqual(all.body.resultSizeEstimate, 3);
        const firstPage = await api('/gmail/v1/users/me/messages?maxResults=2');
        assert.strictEqual(firstPage.body.messages.length, 2);
        const secondPage = await api('/gmail/v1/users/me/messages?maxResults=2&pageToken=' + firstPage.body.nextPageToken);
        assert.deepStrictEqual(
            [...firstPage.body.messages, ...secondPage.body.messages].map((entry: any) => entry.id),
            all.body.messages.map((entry: any) => entry.id)
        );
        assert.strictEqual(secondPage.body.nextPageToken, undefined);

        const subjects = async (query: string) => {
            const { status, body } = await api('/gmail/v1/users/me/messages?' + query);
            assert.strictEqual(status, 200, query + ' ' + JSON.stringify(body));
            const result: string[] = [];
            for (const { id } of body.messages || []) {
                const full = await api(`/gmail/v1/users/me/messages/${id}?format=metadata&metadataHeaders=Subject`);
                result.push(full.body.payload.headers[0].value);
            }
            return result;
        };
        assert.deepStrictEqual(await subjects('labelIds=UNREAD'), ['Message 2'], 'labelIds');
        assert.deepStrictEqual(await subjects('q=' + encodeURIComponent('is:unread')), ['Message 2'], 'is:unread');
        assert.deepStrictEqual(await subjects('q=' + encodeURIComponent('from:sender1@example.com')), ['Message 1']);
        assert.deepStrictEqual(await subjects('q=' + encodeURIComponent('subject:"Message 1"')), ['Message 1']);
        assert.deepStrictEqual(await subjects('q=' + encodeURIComponent('rfc822msgid:<msg2@example.com>')), ['Message 2'], 'rfc822msgid');
        assert.deepStrictEqual(await subjects('q=' + encodeURIComponent('-is:unread label:INBOX after:2024/01/01 number')), ['Message 1']);
        assert.deepStrictEqual(await subjects('q=' + encodeURIComponent('label:Work')), []);
        const bad = await api('/gmail/v1/users/me/messages?q=' + encodeURIComponent('filename:pdf'));
        assert.strictEqual(bad.status, 400);
        assert.match(bad.body.error.message, /filename/);
    });

    it('gives a message in the four formats, its attachments by id', async () => {
        const { body } = await api('/gmail/v1/users/me/messages?q=' + encodeURIComponent('subject:"With a file"'));
        const id = body.messages[0].id;
        assert.match(id, /^[0-9a-f]{16}$/);

        const minimal = (await api(`/gmail/v1/users/me/messages/${id}?format=minimal`)).body;
        assert.deepStrictEqual(minimal.labelIds, ['INBOX']);
        assert.strictEqual(minimal.snippet, 'See the file=');
        assert.strictEqual(minimal.internalDate, String(Date.parse('2024-01-01T10:03:00Z')));
        assert.strictEqual(minimal.payload, undefined);

        const full = (await api(`/gmail/v1/users/me/messages/${id}`)).body;
        assert.strictEqual(full.payload.mimeType, 'multipart/mixed');
        assert.strictEqual(full.payload.partId, '');
        const [text, file] = full.payload.parts;
        assert.strictEqual(text.partId, '0');
        assert.strictEqual(Buffer.from(text.body.data, 'base64url').toString(), 'See the file=');
        assert.strictEqual(file.filename, 'data.bin');
        assert.strictEqual(file.body.size, 4);
        assert.strictEqual(file.body.data, undefined);
        const attachment = await api(`/gmail/v1/users/me/messages/${id}/attachments/${file.body.attachmentId}`);
        assert.deepStrictEqual([...Buffer.from(attachment.body.data, 'base64url')], [0, 1, 2, 3]);

        const raw = (await api(`/gmail/v1/users/me/messages/${id}?format=raw`)).body;
        assert.strictEqual(Buffer.from(raw.raw, 'base64url').toString('binary'), withAttachment);
        assert.strictEqual((await api(`/gmail/v1/users/me/messages/${id}?format=small`)).status, 400);
        assert.strictEqual((await api('/gmail/v1/users/me/messages/ffffffffffffffff')).status, 404);
    });

    it('reports every change in users.history, whichever protocol made it', async () => {
        const start = (await api('/gmail/v1/users/me/profile')).body.historyId;
        const history = async () => (await api('/gmail/v1/users/me/history?startHistoryId=' + start)).body;
        assert.deepStrictEqual((await history()).history, undefined);

        // a message delivered over IMAP (the control API stands in for an APPEND)
        ctx.server.withStore(ctx.server.getStore('alice@example.com'), () => ctx.server.control.addMessage('INBOX', { raw: message(4) }));
        const added = await history();
        assert.strictEqual(added.history.length, 1);
        const id = added.history[0].messagesAdded[0].message.id;
        assert.deepStrictEqual(added.history[0].messagesAdded[0].message.labelIds, ['INBOX', 'UNREAD']);

        const work = (await api('/gmail/v1/users/me/labels')).body.labels.find((label: any) => label.name === 'Work').id;
        const modified = await api(`/gmail/v1/users/me/messages/${id}/modify`, {
            body: { addLabelIds: [work, 'STARRED'], removeLabelIds: ['UNREAD', 'INBOX'] }
        });
        assert.deepStrictEqual(modified.body.labelIds.sort(), ['STARRED', work].sort());

        const kinds = (entries: any[]) =>
            entries.map(entry =>
                ['messagesAdded', 'messagesDeleted', 'labelsAdded', 'labelsRemoved']
                    .filter(key => entry[key])
                    .map(key => key + (entry[key][0].labelIds ? ' ' + entry[key][0].labelIds.join(',') : ''))
                    .join(' ')
            );
        assert.deepStrictEqual(kinds((await history()).history), [
            'messagesAdded',
            'labelsAdded STARRED',
            'labelsRemoved UNREAD',
            `labelsAdded ${work}`,
            'labelsRemoved INBOX'
        ]);

        assert.strictEqual((await api(`/gmail/v1/users/me/messages/${id}`, { method: 'DELETE' })).status, 204);
        assert.deepStrictEqual(kinds((await history()).history).slice(-1), ['messagesDeleted']);

        // the history types filter, and an id the log never gave
        const onlyDeleted = (await api(`/gmail/v1/users/me/history?startHistoryId=${start}&historyTypes=messageDeleted`)).body;
        assert.strictEqual(onlyDeleted.history.length, 1);
        assert.strictEqual((await api('/gmail/v1/users/me/history?startHistoryId=999999')).status, 404);
        assert.strictEqual((await api('/gmail/v1/users/me/history')).status, 400);
    });

    it('inserts, uploads and sends: SENT for the sender, INBOX for a recipient on the server', async () => {
        const raw = (to: string, subject: string) =>
            `From: alice@example.com\r\nTo: ${to}\r\nSubject: ${subject}\r\nDate: Tue, 2 Jan 2024 09:00:00 +0000\r\n\r\nBody\r\n`;

        const inserted = await api('/gmail/v1/users/me/messages?internalDateSource=dateHeader', {
            body: { raw: Buffer.from(raw('x@example.com', 'Inserted')).toString('base64url'), labelIds: ['INBOX', 'UNREAD'] }
        });
        assert.deepStrictEqual(inserted.body.labelIds, ['INBOX', 'UNREAD']);
        const insertedDate = (await api(`/gmail/v1/users/me/messages/${inserted.body.id}?format=minimal`)).body.internalDate;
        assert.strictEqual(insertedDate, String(Date.parse('2024-01-02T09:00:00Z')));

        const uploaded = await api('/upload/gmail/v1/users/me/messages', { raw: Buffer.from(raw('x@example.com', 'Uploaded')) });
        assert.deepStrictEqual(
            uploaded.body.labelIds,
            ['UNREAD'].filter(() => false),
            'no label: All Mail, read'
        );

        const sent = await api('/gmail/v1/users/me/messages/send', { body: { raw: Buffer.from(raw('bob@example.com', 'To Bob')).toString('base64url') } });
        assert.deepStrictEqual(sent.body.labelIds, ['SENT']);
        const bob = await accessToken(`openid email offline_access ${GMAIL}`, 'bob@example.com');
        const bobInbox = await api('/gmail/v1/users/me/messages?q=' + encodeURIComponent('subject:"To Bob"'), { token: bob });
        assert.strictEqual(bobInbox.body.resultSizeEstimate, 1);

        const toSelf = await api('/gmail/v1/users/me/messages/send', {
            body: { raw: Buffer.from(raw('alice@example.com', 'Note to self')).toString('base64url') }
        });
        assert.deepStrictEqual(toSelf.body.labelIds.sort(), ['INBOX', 'SENT']);

        const trashed = await api(`/gmail/v1/users/me/messages/${sent.body.id}/trash`, { method: 'POST' });
        assert.deepStrictEqual(trashed.body.labelIds, ['TRASH']);
        assert.strictEqual((await api('/gmail/v1/users/me/messages?q=' + encodeURIComponent('subject:"To Bob"'))).body.resultSizeEstimate, 0);
        const untrashed = await api(`/gmail/v1/users/me/messages/${sent.body.id}/untrash`, { method: 'POST' });
        assert.deepStrictEqual(untrashed.body.labelIds, []);
    });

    it("answers Google's own sign-in and userinfo paths", async () => {
        const { verifier, challenge } = pkce();
        const params = request('imapkit-approve', challenge, { scope: `openid email offline_access ${GMAIL}`, login_hint: 'alice@example.com' });
        const res = await fetch(ctx.issuer + '/o/oauth2/v2/auth?' + new URLSearchParams(params), { redirect: 'manual' });
        const code = redirectParams(res).get('code')!;
        const tokens = await token(ctx.issuer, {
            grant_type: 'authorization_code',
            code,
            redirect_uri: params.redirect_uri,
            client_id: 'imapkit-approve',
            code_verifier: verifier
        });
        const info = await fetch(ctx.issuer + '/oauth2/v2/userinfo', { headers: { Authorization: 'Bearer ' + tokens.body.access_token } });
        assert.deepStrictEqual(await info.json(), { id: 'alice@example.com', email: 'alice@example.com', verified_email: true });
    });

    it('reports a first flag change of an account, and a flag change of a message in several mailboxes once', async () => {
        const start = (await api('/gmail/v1/users/me/profile')).body.historyId;
        const unread = (await api('/gmail/v1/users/me/messages?labelIds=UNREAD')).body.messages[0].id;
        // the very first change of the account
        await api(`/gmail/v1/users/me/messages/${unread}/modify`, { body: { removeLabelIds: ['UNREAD'] } });
        const work = (await api('/gmail/v1/users/me/labels')).body.labels.find((label: any) => label.name === 'Work').id;
        await api(`/gmail/v1/users/me/messages/${unread}/modify`, { body: { addLabelIds: [work] } });
        await api(`/gmail/v1/users/me/messages/${unread}/modify`, { body: { addLabelIds: ['STARRED'] } });
        const history = (await api('/gmail/v1/users/me/history?startHistoryId=' + start)).body.history;
        const changes = history.map(
            (entry: any) =>
                Object.keys(entry).filter(key => key !== 'id' && key !== 'messages')[0] + ' ' + (entry.labelsAdded || entry.labelsRemoved)[0].labelIds.join(',')
        );
        assert.deepStrictEqual(changes, ['labelsRemoved UNREAD', `labelsAdded ${work}`, 'labelsAdded STARRED']);
    });

    it('counts the copies right when the first change of an account removes several messages', async () => {
        const store = ctx.server.getStore('alice@example.com');
        const start = (await api('/gmail/v1/users/me/profile')).body.historyId;
        ctx.server.withStore(store, () => ctx.server.control.expungeMessages('INBOX', [1, 2]));
        const history = (await api('/gmail/v1/users/me/history?startHistoryId=' + start)).body.history;
        assert.deepStrictEqual(
            history.map((entry: any) => Object.keys(entry).filter(key => key !== 'id' && key !== 'messages')[0]),
            ['messagesDeleted', 'messagesDeleted']
        );
    });

    it('keeps the messages of a deleted label, and the id of a label renamed over IMAP', async () => {
        const created = (await api('/gmail/v1/users/me/labels', { body: { name: 'Keep' } })).body;
        const id = (await api('/gmail/v1/users/me/messages?maxResults=1')).body.messages[0].id;
        await api(`/gmail/v1/users/me/messages/${id}/modify`, { body: { addLabelIds: [created.id], removeLabelIds: ['INBOX'] } });
        const start = (await api('/gmail/v1/users/me/profile')).body.historyId;
        assert.strictEqual((await api('/gmail/v1/users/me/labels/' + created.id, { method: 'DELETE' })).status, 204);
        const after = (await api(`/gmail/v1/users/me/messages/${id}?format=minimal`)).body;
        assert.strictEqual(after.id, id, 'still there, in All Mail');
        assert.ok(!after.labelIds.includes(created.id));
        const history = (await api('/gmail/v1/users/me/history?startHistoryId=' + start)).body.history || [];
        assert.ok(!history.some((entry: any) => entry.messagesDeleted), 'not deleted');

        const work = (await api('/gmail/v1/users/me/labels')).body.labels.find((label: any) => label.name === 'Work');
        ctx.server.withStore(ctx.server.getStore('alice@example.com'), () => ctx.server.control.renameMailbox('Work', 'Jobs'));
        const renamed = (await api('/gmail/v1/users/me/labels/' + work.id)).body;
        assert.strictEqual(renamed.name, 'Jobs');
        // a new mailbox with the old name of a deleted label gets a new id
        const again = (await api('/gmail/v1/users/me/labels', { body: { name: 'Keep' } })).body;
        assert.notStrictEqual(again.id, created.id);
    });

    it('allows each scope only what Google allows it', async () => {
        const send = await accessToken('openid https://www.googleapis.com/auth/gmail.send');
        assert.strictEqual((await api('/gmail/v1/users/me/messages', { token: send })).status, 403);
        const metadata = await accessToken('openid https://www.googleapis.com/auth/gmail.metadata');
        const { messages } = (await api('/gmail/v1/users/me/messages', { token: metadata })).body;
        assert.strictEqual((await api(`/gmail/v1/users/me/messages/${messages[0].id}?format=metadata`, { token: metadata })).status, 200);
        assert.strictEqual((await api(`/gmail/v1/users/me/messages/${messages[0].id}?format=raw`, { token: metadata })).status, 403);
        assert.strictEqual((await api('/gmail/v1/users/me/messages?q=x', { token: metadata })).status, 403);
        const modify = await accessToken('openid https://www.googleapis.com/auth/gmail.modify');
        assert.strictEqual((await api(`/gmail/v1/users/me/messages/${messages[0].id}`, { token: modify, method: 'DELETE' })).status, 403);
        assert.strictEqual((await api(`/gmail/v1/users/me/messages/${messages[0].id}/trash`, { token: modify, method: 'POST' })).status, 200);
        assert.strictEqual((await api('/gmail/v1/users/me/%E0%A4%A')).status, 400);
    });

    it('delivers without the Bcc header, and keeps a draft it can not send', async () => {
        const raw = 'From: alice@example.com\r\nTo: carol@example.com\r\nBcc: Bob@Example.com\r\nSubject: Hidden copy\r\n\r\nBody\r\n';
        assert.strictEqual((await api('/gmail/v1/users/me/messages/send', { body: { raw: Buffer.from(raw).toString('base64url') } })).status, 200);
        const bob = await accessToken(`openid email offline_access ${GMAIL}`, 'bob@example.com');
        const { messages } = (await api('/gmail/v1/users/me/messages?q=' + encodeURIComponent('subject:"Hidden copy"'), { token: bob })).body;
        const delivered = (await api(`/gmail/v1/users/me/messages/${messages[0].id}?format=raw`, { token: bob })).body.raw;
        assert.doesNotMatch(Buffer.from(delivered, 'base64url').toString(), /^Bcc:/im);

        const draft = await api('/gmail/v1/users/me/messages', {
            body: { raw: Buffer.from('From: alice@example.com\r\nSubject: No one\r\n\r\nDraft\r\n').toString('base64url'), labelIds: ['DRAFT'] }
        });
        assert.strictEqual((await api('/gmail/v1/users/me/drafts/send', { body: { id: 'r' + draft.body.id } })).status, 400);
        assert.strictEqual((await api(`/gmail/v1/users/me/messages/${draft.body.id}?format=minimal`)).status, 200);
    });

    it('creates, reads, updates, sends and deletes drafts, the draft keeping its id across an update', async () => {
        const raw = (subject: string) =>
            Buffer.from(`From: alice@example.com\r\nTo: carol@example.com\r\nSubject: ${subject}\r\n\r\nBody\r\n`).toString('base64url');
        const created = await api('/gmail/v1/users/me/drafts', { body: { message: { raw: raw('First draft') } } });
        assert.strictEqual(created.status, 200, JSON.stringify(created.body));
        const draftId = created.body.id;
        assert.ok(created.body.message.labelIds.includes('DRAFT'));
        assert.strictEqual(created.body.message.id, draftId.slice(1));

        const read = await api(`/gmail/v1/users/me/drafts/${draftId}?format=metadata&metadataHeaders=Subject`);
        assert.strictEqual(read.status, 200);
        assert.strictEqual(read.body.id, draftId);
        assert.strictEqual(read.body.message.payload.headers[0].value, 'First draft');

        // an update replaces the message, and the draft keeps its id
        const updated = await api(`/gmail/v1/users/me/drafts/${draftId}`, { method: 'PUT', body: { message: { raw: raw('Second draft') } } });
        assert.strictEqual(updated.status, 200, JSON.stringify(updated.body));
        assert.strictEqual(updated.body.id, draftId);
        assert.notStrictEqual(updated.body.message.id, created.body.message.id);
        assert.strictEqual((await api(`/gmail/v1/users/me/messages/${created.body.message.id}`)).status, 404, 'the old message is gone');
        const listed = (await api('/gmail/v1/users/me/drafts')).body.drafts as { id: string; message: { id: string } }[];
        assert.deepStrictEqual(
            listed.find(entry => entry.id === draftId),
            { id: draftId, message: { id: updated.body.message.id, threadId: updated.body.message.threadId } }
        );

        // sent by the id it kept
        const sent = await api('/gmail/v1/users/me/drafts/send', { body: { id: draftId } });
        assert.strictEqual(sent.status, 200, JSON.stringify(sent.body));
        assert.ok(sent.body.labelIds.includes('SENT'));
        assert.strictEqual((await api(`/gmail/v1/users/me/drafts/${draftId}`)).status, 404);

        // a draft deleted is gone, and deleting it again is a 404
        const other = (await api('/gmail/v1/users/me/drafts', { body: { message: { raw: raw('Throwaway') } } })).body;
        assert.strictEqual((await api(`/gmail/v1/users/me/drafts/${other.id}`, { method: 'DELETE' })).status, 204);
        assert.strictEqual((await api(`/gmail/v1/users/me/drafts/${other.id}`, { method: 'DELETE' })).status, 404);
        assert.strictEqual((await api(`/gmail/v1/users/me/messages/${other.message.id}`)).status, 404);

        // a draft needs a message, and an upload creates one too
        assert.strictEqual((await api('/gmail/v1/users/me/drafts', { body: {} })).status, 400);
        const uploaded = await api('/upload/gmail/v1/users/me/drafts?uploadType=media', { raw: Buffer.from(raw('Uploaded'), 'base64url') });
        assert.strictEqual(uploaded.status, 200, JSON.stringify(uploaded.body));

        // gmail.compose works drafts, gmail.readonly only reads them
        const compose = await accessToken('openid https://www.googleapis.com/auth/gmail.compose');
        assert.strictEqual((await api('/gmail/v1/users/me/drafts', { token: compose, body: { message: { raw: raw('Composed') } } })).status, 200);
        const readonly = await accessToken('openid https://www.googleapis.com/auth/gmail.readonly');
        assert.strictEqual((await api(`/gmail/v1/users/me/drafts/${uploaded.body.id}`, { token: readonly })).status, 200);
        assert.strictEqual((await api('/gmail/v1/users/me/drafts', { token: readonly, body: { message: { raw: raw('Refused') } } })).status, 403);
    });
});
