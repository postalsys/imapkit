// The accounts of the Try it live playground, run against the ImapKit build of the checkout (npm run build in the
// root first, the docs workflow does): the users table logs in to separate accounts, and the storage tab can hold its
// caches per account, because control.account() gives one object per mail store.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { USERS, SECOND_USER, loginCommand } from '../src/components/Playground/accounts.ts';
import { summarize } from '../src/components/Playground/mail.ts';

const require = createRequire(import.meta.url);
const imapkit = require('../../dist/cjs/index.js');

const storage = { INBOX: { messages: [] }, '': {} };

describe('playground accounts', () => {
    it('gives the users of the playground separate accounts with the same UIDVALIDITY and UIDs', () => {
        const server = imapkit({ storage, users: USERS });
        server.control.account('testuser').addMessage('INBOX', { raw: 'Subject: for testuser\r\n\r\nHi' });
        server.control.account(SECOND_USER).addMessage('INBOX', { raw: 'Subject: for alice\r\n\r\nHi' });
        const subject = (user: string) => summarize(server.control.account(user).getMessage('INBOX', 1).raw).subject;
        assert.equal(subject('testuser'), 'for testuser');
        assert.equal(subject(SECOND_USER), 'for alice');
        // the reason a cache of the storage tab can not be keyed by UIDVALIDITY, mailbox and UID alone
        const uidvalidity = (user: string) => server.control.account(user).getMailbox('INBOX').uidvalidity;
        assert.equal(uidvalidity('testuser'), uidvalidity(SECOND_USER));
    });

    it('gives one control object per mail store, a new one after a reset', () => {
        const server = imapkit({ storage, users: USERS });
        const control = server.control.account(SECOND_USER);
        assert.equal(server.control.account(SECOND_USER), control);
        assert.notEqual(server.control.account('testuser'), control);
        server.control.reset();
        assert.notEqual(server.control.account(SECOND_USER), control);
    });

    it('hints the login of a user of the table', () => {
        assert.equal(loginCommand(SECOND_USER), 'LOGIN ' + SECOND_USER + ' ' + USERS[SECOND_USER].password);
    });
});
