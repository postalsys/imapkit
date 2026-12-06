---
title: Migrating to 6.0
sidebar_position: 3
description: The breaking changes of ImapKit 6.0.0 (a mailbox tree per user, shared groups, removed server fields and options, Node.js 22, fewer deep imports) and what to change in tests that relied on ImapKit 5.
---

# Migrating to 6.0

ImapKit 6.0 gives every user a mailbox tree of its own, so that one server can stand in for many [accounts](../guides/accounts.md) in a [load test](../guides/load-testing.md). A test with a single user (the default `testuser`, or one user of the `users` option) behaves as before. These are the changes to look at:

| ImapKit 5                                                           | ImapKit 6                                                                                                                          |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| every user logs in to the same mailboxes                            | every user has its own copy of `storage`; `users[name].store: 'owner'` shares the store of another user                            |
| `aclOwner` option, `testuser` by default                            | removed: the owner of a store is the user it belongs to                                                                            |
| `server.storage`, `server.folderCache`, `server.subscriptions`      | removed: `server.getStore(user).storage` (or `.folderCache`, `.subscriptions`), or `server.store`                                  |
| `server.control.addMessage(...)` with several users                 | `server.control.account(user).addMessage(...)`, a server with one store works without `account()`                                  |
| `GET /v1/mailboxes` with several users                              | `GET /v1/accounts/{user}/mailboxes`                                                                                                |
| SMTP accepts any login and appends to the INBOX                     | with several accounts: AUTH with the IMAP password is required, the message goes to that user's INBOX                              |
| QUOTA limits, OBJECTID ids and `/private` server annotations shared | per account, `/shared` server annotations stay server-wide                                                                         |
| `xoauth2.sessionTimeout` (ignored)                                  | refused: tokens do not expire, change them with `control.updateUser()`                                                             |
| `imapkit/lib/server`, `imapkit/lib/plugins/idle` ...                | removed: import from `imapkit`, load plugins by name; `lib/corpus`, `lib/maildir`, `lib/mock-client` stay, `lib/users-file` is new |
| Node.js 20                                                          | Node.js 22 or newer                                                                                                                |
| `server.listen()`, `server.close()`                                 | still work but deprecated, use `server.start()` and `server.stop()`                                                                |

## Tests where several users share mailboxes

A test that logs in as two users and expects them to see the same mailboxes, typically an ACL test, now gets two separate stores. Put the users on one store:

```javascript
// ImapKit 5
imapkit({ plugins: ['ACL'], users: { testuser: { password: 'testpass' }, bob: { password: 'bobpass' } } });

// ImapKit 6: bob shares the store of testuser, testuser owns it
imapkit({ plugins: ['ACL'], users: { testuser: { password: 'testpass' }, bob: { password: 'bobpass', store: 'testuser' } } });
```

With `aclOwner: 'bob'`, make bob the owner of the store and put the others on it:

```javascript
imapkit({ plugins: ['ACL'], users: { bob: { password: 'bobpass' }, testuser: { password: 'testpass', store: 'bob' } } });
```

The constructor refuses the `aclOwner` option with an error that says so.

## Tests that read the server state

```javascript
// ImapKit 5
server.folderCache.INBOX.messages.length;
server.storage['INBOX.'].separator;

// ImapKit 6
server.getStore('testuser').folderCache.INBOX.messages.length;
server.store.storage['INBOX.'].separator; // the only store, on a server where every user is on one
```

`server.getMailbox()`, `server.createMailbox()` and the other mailbox methods work on `server.store`, the store in scope (see [Accounts](../guides/accounts.md#the-store-in-scope)). On a server with one store nothing changes. With several stores, wrap the call: `server.withStore(server.getStore('alice'), () => server.getMailbox('INBOX'))`.

## Control and REST APIs

On a server with several accounts, the mailbox and message operations of the control API and the matching REST routes need an account: `server.control.account('alice')` and `/v1/accounts/alice/...`. Without one they fail with `INVALID` (REST: `400`). `listUsers()` and `sessions()` have a new `store` field, and the `mailbox` event and the event stream a new `account` field. Tests that compare these objects as a whole need the new field.

## Plugins

A custom plugin that kept data about mailboxes or messages in a closure or on `server` shares it between all accounts. Keep it per account with `server.storeState('my-plugin', () => initialData)`, which returns the data of the store in scope, or on the mailbox and message objects, which belong to one store. `mailbox.store` is the store of a mailbox, and `server.mailStoreHandlers` run when a store is built.

`connection.authenticated(user, parsed, data, description)` logs a session in: it moves the session to the user's store and enforces `maxConnections`. A custom AUTHENTICATE mechanism calls it instead of setting `connection.state` and `connection.username`, and sends its OK only when it returns true.
