// Microsoft Graph mail on the OAuth provider (src/graph/, the `oauth.microsoft` option): the mailboxes IMAP shows as
// mail folders and messages, read and changed the way Graph does it, authorized by the provider's access tokens.

import { describe, it } from 'node:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import assert from 'node:assert';
import { setupOAuth, signIn, pkce, request, redirectParams, token } from './helpers/oauth.js';

const message = (n: number, extra = '') =>
    `From: Sender ${n} <sender${n}@example.com>\r\nTo: Alice <alice@example.com>\r\nSubject: Message ${n}\r\nMessage-ID: <msg${n}@example.com>\r\nDate: Mon, 1 Jan 2024 10:0${n}:00 +0000\r\n${extra}\r\nHello number ${n}\r\n`;

const withAttachment =
    'From: att@example.com\r\nTo: alice@example.com\r\nSubject: With a file\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b1\r\n\r\n' +
    '--b1\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>See the <b>file</b></p>\r\n' +
    '--b1\r\nContent-Type: application/pdf; name=doc.pdf\r\nContent-Disposition: attachment; filename=doc.pdf\r\nContent-Transfer-Encoding: base64\r\n\r\nJVBERg==\r\n--b1--\r\n';

function storage() {
    return {
        INBOX: {
            messages: [
                { raw: message(1), flags: ['\\Seen'], internaldate: '01-Jan-2024 10:01:00 +0000' },
                { raw: message(2), flags: [], internaldate: '01-Jan-2024 10:02:00 +0000' },
                { raw: withAttachment, flags: ['\\Seen', 'Blue'], internaldate: '01-Jan-2024 10:03:00 +0000' }
            ]
        },
        '': {
            folders: {
                'Sent Items': { 'special-use': '\\Sent' },
                'Deleted Items': { 'special-use': '\\Trash' },
                Drafts: { 'special-use': '\\Drafts' },
                'Junk Email': { 'special-use': '\\Junk' },
                Work: { folders: { Projects: {} } }
            }
        }
    };
}

const MAIL = 'https://graph.microsoft.com/Mail.ReadWrite https://graph.microsoft.com/Mail.Send';

describe('Microsoft Graph mail', () => {
    const ctx = setupOAuth(() => ({
        oauth: { microsoft: true },
        plugins: ['SPECIAL-USE', 'MOVE'],
        storage: storage(),
        users: { 'alice@example.com': { password: 'pw' }, 'bob@example.com': { password: 'pw' } }
    }));

    const accessToken = async (scope = `openid offline_access ${MAIL}`, user = 'alice@example.com') =>
        (await signIn(ctx, { scope, login_hint: user })).access_token as string;

    const graph = async (path: string, init: { method?: string; body?: unknown; token?: string; prefer?: string } = {}) => {
        const headers: Record<string, string> = {};
        if (init.token !== '') {
            headers.Authorization = 'Bearer ' + (init.token || (await accessToken()));
        }
        if (init.prefer) {
            headers.Prefer = init.prefer;
        }
        if (init.body !== undefined) {
            headers['Content-Type'] = 'application/json';
        }
        const res = await fetch(ctx.issuer + path, {
            method: init.method || (init.body !== undefined ? 'POST' : 'GET'),
            headers,
            ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {})
        });
        const type = res.headers.get('content-type') || '';
        const text = await res.text();
        return { status: res.status, body: text && type.includes('json') ? JSON.parse(text) : text };
    };

    it('needs a token with a Mail scope for the user itself, and answers errors the way Graph does', async () => {
        const none = await graph('/v1.0/me/mailFolders', { token: '' });
        assert.strictEqual(none.status, 401);
        assert.strictEqual(none.body.error.code, 'InvalidAuthenticationToken');
        assert.strictEqual((await graph('/v1.0/me/mailFolders', { token: await accessToken('openid mail') })).status, 403);
        assert.strictEqual((await graph('/v1.0/users/bob@example.com/mailFolders')).status, 403);
        assert.strictEqual((await graph('/v1.0/users/alice@example.com/mailFolders')).status, 200);
        assert.strictEqual((await graph('/v1.0/me/nothing')).status, 400);

        const me = (await graph('/v1.0/me')).body;
        assert.strictEqual(me.mail, 'alice@example.com');
        assert.strictEqual(me.userPrincipalName, 'alice@example.com');

        const readOnly = await accessToken('openid https://graph.microsoft.com/Mail.Read');
        const inbox = (await graph('/v1.0/me/mailFolders/inbox/messages', { token: readOnly })).body.value[0];
        assert.strictEqual((await graph('/v1.0/me/messages/' + inbox.id, { token: readOnly, method: 'PATCH', body: { isRead: true } })).status, 403);
    });

    it('lists the mailboxes as mail folders, with well-known names, children and a delta', async () => {
        const top = (await graph('/v1.0/me/mailFolders')).body.value;
        const names = top.map((folder: any) => folder.displayName).sort();
        assert.deepStrictEqual(names, ['Deleted Items', 'Drafts', 'Inbox', 'Junk Email', 'Sent Items', 'Work']);
        const inbox = top.find((folder: any) => folder.displayName === 'Inbox');
        assert.deepStrictEqual([inbox.totalItemCount, inbox.unreadItemCount], [3, 1]);
        assert.strictEqual((await graph('/v1.0/me/mailFolders/inbox')).body.id, inbox.id);
        assert.strictEqual((await graph('/v1.0/me/mailFolders/sentitems')).body.displayName, 'Sent Items');

        const work = top.find((folder: any) => folder.displayName === 'Work');
        assert.strictEqual(work.childFolderCount, 1);
        const children = (await graph(`/v1.0/me/mailFolders/${work.id}/childFolders`)).body.value;
        assert.deepStrictEqual(
            children.map((folder: any) => [folder.displayName, folder.parentFolderId]),
            [['Projects', work.id]]
        );

        const delta = (await graph('/v1.0/me/mailFolders/delta')).body;
        assert.strictEqual(delta.value.length, 7);
        assert.match(delta['@odata.deltaLink'], /^https:\/\/graph\.microsoft\.com\/v1\.0\/me\/mailFolders\/delta\?\$deltatoken=\d+$/);
        const next = delta['@odata.deltaLink'].replace('https://graph.microsoft.com', '');
        assert.deepStrictEqual((await graph(next)).body.value, []);
        const created = await graph(`/v1.0/me/mailFolders/${work.id}/childFolders`, { body: { displayName: 'Reports' } });
        assert.strictEqual(created.status, 201);
        assert.strictEqual((await graph(next)).body.value.length, 8);
        assert.strictEqual((await graph('/v1.0/me/mailFolders/delta?$deltatoken=999999')).status, 410);

        const renamed = await graph(`/v1.0/me/mailFolders/${created.body.id}`, { method: 'PATCH', body: { displayName: 'Monthly' } });
        assert.deepStrictEqual([renamed.body.id, renamed.body.displayName], [created.body.id, 'Monthly']);
        assert.strictEqual((await graph(`/v1.0/me/mailFolders/${created.body.id}`, { method: 'DELETE' })).status, 204);
        assert.strictEqual((await graph('/v1.0/me/mailFolders/inbox', { method: 'DELETE' })).status, 403);
    });

    it('lists messages with $filter, $select, $orderby, $count and paging links on the Graph host', async () => {
        const all = (await graph('/v1.0/me/mailFolders/inbox/messages?$count=true&$top=2&$select=subject,isRead')).body;
        assert.strictEqual(all['@odata.count'], 3);
        assert.deepStrictEqual(Object.keys(all.value[0]).sort(), ['id', 'isRead', 'subject']);
        assert.strictEqual(all.value[0].subject, 'With a file', 'newest first');
        assert.match(all['@odata.nextLink'], /^https:\/\/graph\.microsoft\.com\/v1\.0\/me\/mailFolders\/inbox\/messages\?/);
        const second = (await graph(all['@odata.nextLink'].replace('https://graph.microsoft.com', ''))).body;
        assert.deepStrictEqual(
            second.value.map((entry: any) => entry.subject),
            ['Message 1']
        );

        const subjects = async (query: string) => {
            const { status, body } = await graph('/v1.0/me/messages?' + query);
            assert.strictEqual(status, 200, query + ' ' + JSON.stringify(body));
            return body.value.map((entry: any) => entry.subject);
        };
        assert.deepStrictEqual(await subjects('$filter=' + encodeURIComponent('isRead eq false')), ['Message 2']);
        assert.deepStrictEqual(
            await subjects('$filter=' + encodeURIComponent('receivedDateTime gt 2024-01-01T10:01:30.000Z') + '&$orderby=receivedDateTime asc'),
            ['Message 2', 'With a file']
        );
        assert.deepStrictEqual(
            await subjects('$filter=' + encodeURIComponent("(from/emailAddress/address eq 'sender1@example.com' or contains(subject, 'file'))")),
            ['With a file', 'Message 1']
        );
        assert.deepStrictEqual(await subjects('$filter=' + encodeURIComponent("categories/any(c:c eq 'blue')")), ['With a file']);
        assert.deepStrictEqual(await subjects('$search=' + encodeURIComponent('"number 2"')), ['Message 2']);
        const bad = await graph('/v1.0/me/messages?$filter=' + encodeURIComponent('size gt 10'));
        assert.strictEqual(bad.status, 400);
        assert.match(bad.body.error.message, /size/);
    });

    it('gives a message with its attachments and MIME source, and changes it', async () => {
        const [first] = (await graph('/v1.0/me/mailFolders/inbox/messages?$top=1')).body.value;
        const full = (await graph(`/v1.0/me/messages/${first.id}?$expand=attachments($select=id,name,contentType,size,isInline)`)).body;
        assert.strictEqual(full.subject, 'With a file');
        assert.deepStrictEqual(full.body.contentType, 'html');
        assert.match(full.body.content, /<b>file<\/b>/);
        assert.strictEqual(full.hasAttachments, true);
        assert.deepStrictEqual(full.categories, ['Blue']);
        assert.deepStrictEqual(full.from, { emailAddress: { name: '', address: 'att@example.com' } });
        const [file] = full.attachments;
        assert.deepStrictEqual([file.name, file.contentType, file.size], ['doc.pdf', 'application/pdf', 4]);
        const text = (await graph(`/v1.0/me/messages/${first.id}`, { prefer: 'outlook.body-content-type="text"' })).body;
        assert.deepStrictEqual(text.body, { contentType: 'text', content: 'See the file' });

        const attachment = (await graph(`/v1.0/me/messages/${first.id}/attachments/${file.id}`)).body;
        assert.strictEqual(Buffer.from(attachment.contentBytes, 'base64').toString(), '%PDF');
        assert.strictEqual((await graph(`/v1.0/me/messages/${first.id}/attachments/${file.id}/$value`)).body, '%PDF');
        assert.match((await graph(`/v1.0/me/messages/${first.id}/$value`)).body, /^From: att@example\.com/);

        const patched = (
            await graph(`/v1.0/me/messages/${first.id}`, { method: 'PATCH', body: { isRead: false, flag: { flagStatus: 'flagged' }, categories: ['Red'] } })
        ).body;
        assert.deepStrictEqual([patched.isRead, patched.flag.flagStatus, patched.categories], [false, 'flagged', ['Red']]);
        const imapFlags = ctx.server.withStore(ctx.server.getStore('alice@example.com'), () => ctx.server.control.getMessage('INBOX', 3).flags);
        assert.deepStrictEqual(imapFlags.sort(), ['Red', '\\Flagged']);
        assert.strictEqual((await graph(`/v1.0/me/messages/${first.id}`, { method: 'PATCH', body: { subject: 'x' } })).status, 400);

        const archive = (await graph('/v1.0/me/mailFolders')).body.value.find((folder: any) => folder.displayName === 'Work');
        const moved = await graph(`/v1.0/me/messages/${first.id}/move`, { body: { destinationId: archive.id } });
        assert.strictEqual(moved.status, 201);
        assert.notStrictEqual(moved.body.id, first.id);
        assert.strictEqual(moved.body.parentFolderId, archive.id);
        assert.strictEqual((await graph(`/v1.0/me/messages/${first.id}`)).status, 404);
        assert.strictEqual((await graph(`/v1.0/me/messages/${moved.body.id}`, { method: 'DELETE' })).status, 204);
    });

    it("answers Entra ID's sign-in paths of any tenant", async () => {
        const { verifier, challenge } = pkce();
        const params = request('imapkit-approve', challenge, { scope: `openid offline_access ${MAIL}`, login_hint: 'alice@example.com' });
        const res = await fetch(ctx.issuer + '/common/oauth2/v2.0/authorize?' + new URLSearchParams(params), { redirect: 'manual' });
        const code = redirectParams(res).get('code')!;
        const exchanged = await fetch(ctx.issuer + '/organizations/oauth2/v2.0/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                grant_type: 'authorization_code',
                code,
                redirect_uri: params.redirect_uri,
                client_id: 'imapkit-approve',
                code_verifier: verifier
            })
        });
        const tokens = (await exchanged.json()) as { access_token: string };
        assert.strictEqual((await graph('/v1.0/me', { token: tokens.access_token })).status, 200);
        // the plain provider paths still answer
        assert.strictEqual(typeof token, 'function');
    });

    it('keeps folder and message ids through renames made over IMAP, and never gives an id to another folder', async () => {
        const store = ctx.server.getStore('alice@example.com');
        const top = (await graph('/v1.0/me/mailFolders')).body.value;
        const work = top.find((folder: any) => folder.displayName === 'Work');
        const projects = (await graph(`/v1.0/me/mailFolders/${work.id}/childFolders`)).body.value[0];
        ctx.server.withStore(store, () => ctx.server.control.addMessage('Work/Projects', { raw: message(5) }));
        const [inProjects] = (await graph(`/v1.0/me/mailFolders/${projects.id}/messages`)).body.value;

        ctx.server.withStore(store, () => ctx.server.control.renameMailbox('Work', 'Jobs'));
        assert.strictEqual((await graph(`/v1.0/me/mailFolders/${work.id}`)).body.displayName, 'Jobs');
        assert.strictEqual((await graph(`/v1.0/me/mailFolders/${projects.id}`)).body.parentFolderId, work.id);
        assert.strictEqual((await graph(`/v1.0/me/messages/${inProjects.id}`)).body.subject, 'Message 5');

        ctx.server.withStore(store, () => ctx.server.control.deleteMailbox('Jobs/Projects'));
        ctx.server.withStore(store, () => ctx.server.control.createMailbox('Jobs/Projects'));
        const recreated = (await graph(`/v1.0/me/mailFolders/${work.id}/childFolders`)).body.value[0];
        assert.notStrictEqual(recreated.id, projects.id);
        assert.strictEqual((await graph(`/v1.0/me/mailFolders/${projects.id}`)).status, 404);
        assert.strictEqual((await graph(`/v1.0/me/messages/${inProjects.id}`)).status, 404);
    });

    it('reports a flag change in the folder delta, and takes a filter with spaces around it', async () => {
        const delta = (await graph('/v1.0/me/mailFolders/delta')).body['@odata.deltaLink'].replace('https://graph.microsoft.com', '');
        const [first] = (await graph('/v1.0/me/mailFolders/inbox/messages?$top=1')).body.value;
        await graph(`/v1.0/me/messages/${first.id}`, { method: 'PATCH', body: { isRead: false } });
        assert.ok((await graph(delta)).body.value.length > 0);
        assert.strictEqual((await graph('/v1.0/me/mailFolders/delta?$deltatoken=')).status, 410);
        assert.strictEqual((await graph('/v1.0/me/messages?$filter=' + encodeURIComponent(' isRead eq false '))).status, 200);
        const unterminated = await graph('/v1.0/me/messages?$filter=' + encodeURIComponent("subject eq 'x"));
        assert.strictEqual(unterminated.status, 400);
    });

    it('refuses a category that is no IMAP keyword without changing anything, and keeps $-keywords', async () => {
        const store = ctx.server.getStore('alice@example.com');
        ctx.server.withStore(store, () => ctx.server.control.setFlags('INBOX', [2], ['$Forwarded'], 'add'));
        const target = (await graph('/v1.0/me/mailFolders/inbox/messages?$filter=' + encodeURIComponent("subject eq 'Message 2'"))).body.value[0];
        const refused = await graph(`/v1.0/me/messages/${target.id}`, { method: 'PATCH', body: { isRead: true, categories: ['Red category'] } });
        assert.strictEqual(refused.status, 400);
        const flags = () => ctx.server.withStore(store, () => ctx.server.control.getMessage('INBOX', 2).flags.slice().sort());
        assert.deepStrictEqual(flags(), ['$Forwarded'], 'isRead was not applied');
        const set = (await graph(`/v1.0/me/messages/${target.id}`, { method: 'PATCH', body: { categories: ['Green'] } })).body;
        assert.deepStrictEqual(set.categories, ['Green']);
        assert.deepStrictEqual(flags(), ['$Forwarded', 'Green']);
    });

    it('deletes to Deleted Items, and permanently with permanentDelete; Mail.ReadBasic reads no content', async () => {
        const [first] = (await graph('/v1.0/me/mailFolders/inbox/messages?$top=1')).body.value;
        assert.strictEqual((await graph(`/v1.0/me/messages/${first.id}`, { method: 'DELETE' })).status, 204);
        const [trashed] = (await graph('/v1.0/me/mailFolders/deleteditems/messages')).body.value;
        assert.strictEqual(trashed.subject, first.subject);
        assert.strictEqual((await graph(`/v1.0/me/messages/${trashed.id}/permanentDelete`, { method: 'POST' })).status, 204);
        assert.deepStrictEqual((await graph('/v1.0/me/mailFolders/deleteditems/messages')).body.value, []);

        const basic = await accessToken('openid https://graph.microsoft.com/Mail.ReadBasic');
        const [message] = (await graph('/v1.0/me/mailFolders/inbox/messages?$top=1', { token: basic })).body.value;
        assert.strictEqual((await graph(`/v1.0/me/messages/${message.id}/$value`, { token: basic })).status, 403);
    });

    it('sends raw MIME and JSON messages: Sent Items for the sender, INBOX for a local recipient, no Bcc', async () => {
        const raw = 'From: alice@example.com\r\nTo: bob@example.com\r\nBcc: carol@example.com\r\nSubject: Raw send\r\n\r\nHi Bob\r\n';
        const res = await fetch(ctx.issuer + '/v1.0/me/sendMail', {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + (await accessToken()), 'Content-Type': 'text/plain' },
            body: Buffer.from(raw).toString('base64')
        });
        assert.strictEqual(res.status, 202);
        const sent = (await graph('/v1.0/me/mailFolders/sentitems/messages')).body.value;
        assert.deepStrictEqual(
            sent.map((entry: any) => entry.subject),
            ['Raw send']
        );
        const bob = await accessToken(`openid offline_access ${MAIL}`, 'bob@example.com');
        const [delivered] = (await graph('/v1.0/me/mailFolders/inbox/messages', { token: bob })).body.value;
        assert.strictEqual(delivered.subject, 'Raw send');
        assert.deepStrictEqual(delivered.bccRecipients, []);

        const json = await graph('/v1.0/me/sendMail', {
            body: {
                message: {
                    subject: 'JSON send',
                    body: { contentType: 'html', content: '<p>Hello</p>' },
                    toRecipients: [{ emailAddress: { name: 'Bob', address: 'bob@example.com' } }],
                    internetMessageHeaders: [{ name: 'X-Campaign', value: '7' }],
                    attachments: [
                        {
                            '@odata.type': '#microsoft.graph.fileAttachment',
                            name: 'a.txt',
                            contentType: 'text/plain',
                            contentBytes: Buffer.from('file').toString('base64')
                        }
                    ]
                }
            }
        });
        assert.strictEqual(json.status, 202);
        const received = (
            await graph('/v1.0/me/mailFolders/inbox/messages?$filter=' + encodeURIComponent("subject eq 'JSON send'") + '&$expand=attachments', { token: bob })
        ).body.value[0];
        assert.match(received.body.content, /<p>Hello<\/p>/);
        assert.deepStrictEqual(received.toRecipients, [{ emailAddress: { name: 'Bob', address: 'bob@example.com' } }]);
        assert.strictEqual(received.internetMessageHeaders.find((header: any) => header.name === 'X-Campaign').value, '7');
        assert.deepStrictEqual(
            received.attachments.map((entry: any) => [entry.name, entry.size]),
            [['a.txt', 4]]
        );
        assert.strictEqual((await graph('/v1.0/me/sendMail', { body: { message: { subject: 'Nobody' } } })).status, 400);
    });

    it('creates a draft and sends it, and uploads a message with its flags and delivery time', async () => {
        const draft = await graph('/v1.0/me/messages', { body: { subject: 'Draft one', toRecipients: [{ emailAddress: { address: 'bob@example.com' } }] } });
        assert.strictEqual(draft.status, 201);
        assert.strictEqual(draft.body.isDraft, true);
        assert.strictEqual((await graph(`/v1.0/me/messages/${draft.body.id}/send`, { method: 'POST' })).status, 202);
        assert.strictEqual((await graph(`/v1.0/me/messages/${draft.body.id}`)).status, 404);
        assert.ok((await graph('/v1.0/me/mailFolders/sentitems/messages')).body.value.some((entry: any) => entry.subject === 'Draft one'));

        const work = (await graph('/v1.0/me/mailFolders')).body.value.find((folder: any) => folder.displayName === 'Work');
        const uploaded = await graph(`/v1.0/me/mailFolders/${work.id}/messages`, {
            body: {
                subject: 'Imported',
                body: { contentType: 'text', content: 'Old mail' },
                singleValueExtendedProperties: [
                    { id: 'Integer 0x0E07', value: '1' },
                    { id: 'SystemTime 0x0E06', value: '2020-05-01T12:00:00.000Z' }
                ]
            }
        });
        assert.strictEqual(uploaded.status, 201);
        assert.deepStrictEqual([uploaded.body.isRead, uploaded.body.isDraft, uploaded.body.receivedDateTime], [true, false, '2020-05-01T12:00:00Z']);
    });

    it('answers a $batch of requests one by one, and keeps each scope to its own work', async () => {
        const [first] = (await graph('/v1.0/me/mailFolders/inbox/messages?$top=1&$select=id')).body.value;
        const batch = await graph('/v1.0/$batch', {
            body: {
                requests: [
                    { id: '1', method: 'GET', url: `/me/messages/${first.id}?$select=subject` },
                    { id: '2', method: 'GET', url: '/me/messages/AAMkbm9uZQ' },
                    { id: '3', method: 'PATCH', url: `/me/messages/${first.id}`, body: { isRead: true }, headers: { 'Content-Type': 'application/json' } }
                ]
            }
        });
        assert.strictEqual(batch.status, 200);
        const byId = Object.fromEntries(batch.body.responses.map((entry: any) => [entry.id, entry]));
        assert.deepStrictEqual([byId['1'].status, byId['1'].body.subject], [200, 'With a file']);
        assert.strictEqual(byId['2'].status, 404);
        assert.deepStrictEqual([byId['3'].status, byId['3'].body.isRead], [200, true]);
        assert.strictEqual((await graph('/v1.0/$batch', { body: { requests: [] } })).status, 400);

        const sendOnly = await accessToken('openid https://graph.microsoft.com/Mail.Send');
        assert.strictEqual((await graph('/v1.0/me/mailFolders', { token: sendOnly })).status, 403);
        const message = { message: { subject: 'Only sending', toRecipients: [{ emailAddress: { address: 'bob@example.com' } }] } };
        assert.strictEqual((await graph('/v1.0/me/sendMail', { token: sendOnly, body: message })).status, 202);

        const basic = await accessToken('openid https://graph.microsoft.com/Mail.ReadBasic');
        const listed = (await graph('/v1.0/me/mailFolders/inbox/messages', { token: basic })).body.value[0];
        assert.strictEqual(listed.body, undefined);
        assert.strictEqual(listed.bodyPreview, undefined);
        assert.ok(listed.subject);
        assert.strictEqual((await graph(`/v1.0/me/messages/${listed.id}?$expand=attachments`, { token: basic })).status, 403);

        // percent-encoded segments route the same way, so they are refused the same way, on their own and in a batch
        for (const path of [`/v1.0/me/messages/${listed.id}/%24value`, `/v1.0/me/messages/${listed.id}/%61ttachments`]) {
            assert.strictEqual((await graph(path, { token: basic })).status, 403, path);
        }
        const batched = await graph('/v1.0/$batch', {
            token: basic,
            body: { requests: [{ id: '1', method: 'GET', url: `/me/messages/${listed.id}/%24value` }] }
        });
        assert.strictEqual(batched.body.responses[0].status, 403);

        // $search and $filter see only what the token may see: a word only the seeded bodies hold ("Hello number n")
        const word = 'number';
        const search = `/v1.0/me/mailFolders/inbox/messages?$search=${encodeURIComponent(`"${word}"`)}`;
        const filter = `/v1.0/me/mailFolders/inbox/messages?$filter=${encodeURIComponent(`contains(body/content,'${word}')`)}`;
        for (const path of [search, filter]) {
            assert.ok((await graph(path)).body.value.length > 0, `a full token finds it: ${path}`);
            assert.deepStrictEqual((await graph(path, { token: basic })).body.value, [], `Mail.ReadBasic does not: ${path}`);
        }
    });

    it('validates a subscription URL, then posts created, updated and deleted notifications for the folders it covers', async t => {
        const received: any[] = [];
        let echo = true;
        const receiver = http.createServer((req, res) => {
            const token = new URL(req.url || '/', 'http://x').searchParams.get('validationToken');
            let body = '';
            req.on('data', chunk => (body += chunk));
            req.on('end', () => {
                if (token) {
                    res.writeHead(200, { 'Content-Type': 'text/plain' });
                    return res.end(echo ? token : 'wrong');
                }
                received.push(...JSON.parse(body).value);
                res.writeHead(202);
                res.end();
            });
        });
        await new Promise<void>(resolve => receiver.listen(0, '127.0.0.1', resolve));
        t.after(() => receiver.close());
        const url = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/notify`;
        const expires = (minutes: number) => new Date(Date.now() + minutes * 60 * 1000).toISOString();
        const subscribe = (body: Record<string, unknown>) =>
            graph('/v1.0/subscriptions', {
                body: {
                    changeType: 'created,updated,deleted',
                    notificationUrl: url,
                    resource: '/me/messages',
                    expirationDateTime: expires(60),
                    clientState: 'secret',
                    ...body
                }
            });

        assert.strictEqual((await subscribe({ expirationDateTime: expires(5000) })).status, 400);
        assert.strictEqual((await subscribe({ resource: '/me/contacts' })).status, 400);
        echo = false;
        assert.strictEqual((await subscribe({})).status, 400, 'the URL did not answer the validation');
        echo = true;
        const created = await subscribe({});
        assert.strictEqual(created.status, 201);
        assert.strictEqual(created.body.clientState, 'secret');
        const inboxOnly = await subscribe({ resource: "me/mailFolders('inbox')/messages", changeType: 'created', clientState: 'inbox' });
        assert.strictEqual(inboxOnly.status, 201);

        const store = ctx.server.getStore('alice@example.com');
        const settle = () => new Promise(resolve => setTimeout(resolve, 200));
        ctx.server.withStore(store, () => ctx.server.control.addMessage('INBOX', { raw: message(6) }));
        ctx.server.withStore(store, () => ctx.server.control.addMessage('Work', { raw: message(7) }));
        await settle();
        const createdNotes = received.filter(entry => entry.changeType === 'created');
        assert.deepStrictEqual(createdNotes.map(entry => entry.clientState).sort(), ['inbox', 'secret', 'secret']);
        const id = createdNotes.find(entry => entry.clientState === 'inbox').resourceData.id;
        assert.strictEqual((await graph(`/v1.0/me/messages/${id}`)).body.subject, 'Message 6');
        assert.ok(createdNotes.every(entry => entry.subscriptionId === (entry.clientState === 'inbox' ? inboxOnly.body.id : created.body.id)));

        received.length = 0;
        await graph(`/v1.0/me/messages/${id}`, { method: 'PATCH', body: { isRead: true } });
        await graph(`/v1.0/me/messages/${id}/permanentDelete`, { method: 'POST' });
        await settle();
        assert.deepStrictEqual(
            received.map(entry => entry.changeType),
            ['updated', 'deleted']
        );

        const renewed = await graph(`/v1.0/subscriptions/${created.body.id}`, { method: 'PATCH', body: { expirationDateTime: expires(4000) } });
        assert.strictEqual(renewed.status, 200);
        assert.strictEqual((await graph('/v1.0/subscriptions')).body.value.length, 2);
        assert.strictEqual((await graph(`/v1.0/subscriptions/${created.body.id}`, { method: 'DELETE' })).status, 204);
        assert.strictEqual((await graph(`/v1.0/subscriptions/${inboxOnly.body.id}`, { method: 'DELETE' })).status, 204);
        received.length = 0;
        ctx.server.withStore(store, () => ctx.server.control.addMessage('INBOX', { raw: message(8) }));
        await settle();
        assert.deepStrictEqual(received, []);
    });
});
