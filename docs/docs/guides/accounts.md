---
title: Accounts
sidebar_position: 3
description: Every user of an ImapKit server has a mailbox tree of its own (a mail store), built on first use from the storage option or the user's own storage. Shared groups, the store in scope, and how the control API, the REST API and SMTP address an account.
---

# Accounts

Every user of an ImapKit server has an account of its own: a mail store with its own mailboxes, messages, flags, subscriptions, UIDVALIDITY values and plugin data. Two users who log in see different mailboxes, and a change one of them makes never reaches the other.

```javascript
import imapkit from 'imapkit';

const server = imapkit({
    storage: { INBOX: { messages: ['Subject: hello\r\n\r\nHi!\r\n'] } },
    users: {
        alice: { password: 'a' },
        bob: { password: 'b' }
    }
});
await server.start(1143);
```

Alice and Bob each start with a copy of the `storage` option: one message in INBOX. Alice deleting it leaves Bob's copy alone.

A store is built the first time its account is used, by a login, the control API or an SMTP delivery. A server with a thousand configured users builds only the stores that a test touches. A server where every user is on one store (the default `testuser` server, or one shared group) builds that store right away, so a broken `storage` option still fails in the constructor.

## Where the mailboxes come from

| Setting                      | The store of the user starts from                                                          |
| ---------------------------- | ------------------------------------------------------------------------------------------ |
| nothing                      | a copy of the `storage` option, or an empty INBOX without it                               |
| `users[name].storage`        | the user's own storage, in the same shape as the `storage` option and checked the same way |
| `users[name].store: 'owner'` | no store of its own: the user shares the store of `owner` (a shared group)                 |

Message sources are shared between the copies, so a copy costs the message objects, not the messages. The rest of a copy is independent: a flag change, an expunge or a new UIDVALIDITY in one account leaves the others as they were.

The copies have the same UIDVALIDITY values, which is valid IMAP: clients keep their caches per account. To catch a client that mixes accounts up, `uidvalidity: 'perAccount'` (`--uidvalidity=per-account`) adds an offset derived from the user name to every UIDVALIDITY of a store, the same one on every run.

## Shared groups

`store` puts a user on the store of another user, which is how ImapKit 5 worked for every user. Use it to test shared mailboxes and permissions with the [ACL plugin](../extensions/access-control.md):

```javascript
const server = imapkit({
    plugins: ['ACL'],
    users: {
        alice: { password: 'a' },
        // bob and eve log in to alice's mailboxes, the ACLs decide what they can do there
        bob: { password: 'b', store: 'alice' },
        eve: { password: 'e', store: 'alice' }
    },
    storage: { INBOX: { acl: { bob: 'lrs' } } }
});
```

The user that owns a store (`alice`) has every right on its mailboxes. The members of the group get the rights of the ACLs. A member can not own a group itself, and a user can not have both `store` and `storage`.

## Plugin data per account

The data a plugin keeps for an account belongs to the store:

| Plugin             | Per account                                                                             | For the whole server         |
| ------------------ | --------------------------------------------------------------------------------------- | ---------------------------- |
| ACL                | the owner (the user of the store), the ACLs of the mailboxes                            |                              |
| QUOTA              | the quota root, usage and limits (`quota` option, or `users[name].quota`, and SETQUOTA) |                              |
| METADATA           | mailbox annotations, `/private` server annotations                                      | `/shared` server annotations |
| OBJECTID           | MAILBOXID, EMAILID and THREADID values, the threads                                     |                              |
| X-GM-EXT-1         | the X-GM-MSGID counter and X-GM-THRID threads                                           |                              |
| CONDSTORE, QRESYNC | mod-sequences (they live on the mailboxes)                                              |                              |

A shared server annotation that one account changes reaches the sessions of every account that used `ENABLE METADATA`.

## Sessions and notifications

A session joins the store of its user when it logs in (LOGIN or any AUTHENTICATE mechanism) and leaves it on UNAUTHENTICATE and when it closes. It only gets the notifications of that store: EXISTS, EXPUNGE, flag changes, NOTIFY events, METADATA responses. `server.control.sessions()` and the `session` events have the store of each session in `store`.

`maxConnections` limits how many sessions a user can have logged in at once, see [Load testing](./load-testing.md#connection-limits).

## The store in scope

The mailbox methods of the server (`server.getMailbox()`, `server.createMailbox()`, `server.appendMessage()` ...) and plugins work on `server.store`, the store in scope:

1. the store that `server.withStore(store, fn)` puts in scope while `fn` runs,
2. else the store of the session whose command runs,
3. else the only store, when every user is on one store.

With several accounts and none of these, `server.store` throws: a test or a plugin has to say which account it means, nothing falls back to a default account.

```javascript
const store = server.getStore('alice'); // a member of a group gets the store of the owner
store.folderCache.INBOX.messages.length;
server.withStore(store, () => server.createMailbox('Reports'));
```

`server.stores` is the Map of the stores built so far, by owner.

## Control API

`server.control.account(user)` returns the control API of one account. Every operation on it works on that user's store:

```javascript
const alice = server.control.account('alice');
alice.addMessage('INBOX', { raw: 'Subject: test\r\n\r\nHi' });
alice.listMailboxes();
alice.snapshot(); // the storage of alice, in the shape of the storage option
```

On a server with several accounts the mailbox and message operations need it. Without it they throw an `ImapKitError` with code `INVALID`. On a server where every user is on one store, `server.control.addMessage(...)` works as before.

`server.control.listAccounts()` lists the stores: `[{ user, members, built, sessions, messages }]`, one entry per owner, with the users of its group in `members` and the number of messages of a built store in `messages` (`null` for a store that is not built, listing builds nothing). `addUser()` and `updateUser()` take `store` (`null` gives the user a store of its own again, from its next login on), `addUser()` also takes `storage`, the first mailboxes of the new user, and `deleteUser()` refuses to delete the owner of a group that has members. `renameUser(name, newName)` moves the store and the group to the new name, `deleteUsers(names)` deletes many users in one pass (a group goes when its owner and members are in the same call).

`control.reset()` drops every store, the next login builds a fresh copy.

## REST API

Every [REST](../rest-api/overview.md) route about mailboxes, messages and the data of an account is also served under `/v1/accounts/{user}`:

```bash
curl http://127.0.0.1:8080/v1/accounts/alice/mailboxes
curl -X POST http://127.0.0.1:8080/v1/accounts/bob/mailboxes/INBOX/messages \
     -H 'Content-Type: application/json' -d '{"raw":"Subject: hi\r\n\r\nHello"}'
curl http://127.0.0.1:8080/v1/accounts/alice/quota
```

`GET /v1/accounts` lists the accounts. The routes without the prefix answer `400 INVALID` on a server with several accounts. Routes about the whole server (sessions, users, script rules, events, stats, the OAuth provider) have no account form.

## SMTP

With several accounts the [SMTP listener](./writing-client-tests.md) needs a login: `MAIL` without `AUTH` gets `530`, and `AUTH PLAIN` or `AUTH LOGIN` checks the IMAP password of the user. The message goes to the INBOX of the account that logged in, whatever the recipients are. A server where every user is on one store keeps accepting any sender and any password, as in ImapKit 5.

## Events

The `mailbox`, `append`, `expunge`, `flags` and `acl` events (and their [event stream](../rest-api/event-stream.md) form) name the account of the change, in `account` for the `mailbox` event and the event stream, and through `mailbox.store.user` for the others.
