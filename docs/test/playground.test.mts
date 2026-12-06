// The accounts of the Try it live playground, run against the ImapKit build of the checkout (npm run build in the
// root first, the docs workflow does): the users table logs in to separate accounts, and the cache key of the storage
// tab keeps their messages apart even though both accounts have the same UIDVALIDITY and UID values.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { USERS, SECOND_USER, messageKey } from '../src/components/Playground/accounts.ts';

const require = createRequire(import.meta.url);
const imapkit = require('../../dist/cjs/index.js');

const storage = { INBOX: { messages: [] }, '': {} };

describe('playground accounts', () => {
    it('gives the users of the playground separate accounts', () => {
        const server = imapkit({ storage, users: USERS });
        server.control.account('testuser').addMessage('INBOX', { raw: 'Subject: for testuser\r\n\r\nHi' });
        server.control.account(SECOND_USER).addMessage('INBOX', { raw: 'Subject: for alice\r\n\r\nHi' });
        const subject = (user: string) => (server.control.account(user).getMessage('INBOX', 1).raw as Buffer).toString().split('\r\n')[0];
        assert.equal(subject('testuser'), 'Subject: for testuser');
        assert.equal(subject(SECOND_USER), 'Subject: for alice');
    });

    it('keys the cached messages by account (the same UIDVALIDITY and UID in both)', () => {
        const server = imapkit({ storage, users: USERS });
        const key = (user: string) => {
            const mailbox = server.control.account(user).getMailbox('INBOX');
            return messageKey(user, mailbox.uidvalidity, mailbox.path, 1);
        };
        assert.equal(server.control.account('testuser').getMailbox('INBOX').uidvalidity, server.control.account(SECOND_USER).getMailbox('INBOX').uidvalidity);
        assert.notEqual(key('testuser'), key(SECOND_USER));
    });

    it('logs in with the passwords of the hints', () => {
        const server = imapkit({ storage, users: USERS });
        assert.equal(server.getUser(SECOND_USER).password, USERS[SECOND_USER].password);
        assert.equal(server.control.listAccounts().length, Object.keys(USERS).length);
    });
});
