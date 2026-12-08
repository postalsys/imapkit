---
title: Users and Sessions
sidebar_position: 4
description: Manage user accounts at runtime, list connected sessions, disconnect them, write raw bytes to them, reset the server between tests and shut it down.
---

# Users and sessions

These methods of `server.control` manage users, accounts and connected sessions, and control the server's lifecycle. Every user has a mailbox tree of its own unless `store` puts it on the tree of another user, see [Accounts](../guides/accounts.md), and [Authentication](../guides/authentication.md) for how users log in.

## Users

### listUsers()

```typescript
listUsers(): { name: string; xoauth2: boolean; store: string }[]
```

Lists the users ordered by name, without credentials. `xoauth2` is true for a user with an access token for XOAUTH2 and OAUTHBEARER, `store` names the user whose mailbox tree the user logs in to (the user itself, or the owner of its shared group).

```javascript
server.control.listUsers();
// [ { name: 'testuser', xoauth2: true, store: 'testuser' } ]
```

### addUser(name, options)

```typescript
addUser(name: string, options: { password?: string; xoauth2?: { accessToken: string }; store?: string; storage?: object }): void
```

| Parameter                     | Description                                                                                                                        |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `name`                        | user name, a non-empty string                                                                                                      |
| `options.password`            | password for the LOGIN command and AUTHENTICATE PLAIN                                                                              |
| `options.xoauth2.accessToken` | access token for XOAUTH2 and OAUTHBEARER                                                                                           |
| `options.displayName`         | display name, the `name` claim of the [OAuth provider](../guides/oauth.md)                                                         |
| `options.oauth.consent`       | consent policy of sign-ins that name the user in `login_hint`, see [Choosing the outcome](../guides/oauth.md#choosing-the-outcome) |
| `options.store`               | the user whose mailbox tree the user shares (a [shared group](../guides/accounts.md#shared-groups)), a tree of its own if not set  |
| `options.storage`             | the first mailboxes and messages of the user's tree, in the shape of the `storage` option, instead of a copy of that option        |

**Errors:** `INVALID` for an empty name, a password that is not a string, an `xoauth2` without an `accessToken` string, a `displayName` that is not a string, an unknown consent policy, a `store` that names no user or a member of another group, a `storage` that the [storage check](../guides/storage.md#validation) refuses, or both `store` and `storage`, `ALREADYEXISTS` for an existing user.

```javascript
server.control.addUser('alice', { password: 'secret' });
server.control.addUser('bob', { password: 'pw', xoauth2: { accessToken: 'tok' } });
server.control.addUser('carol', { password: 'pw', storage: { INBOX: { messages: ['Subject: hi\r\n\r\nHello'] }, '': { folders: { Archive: {} } } } });
server.control.listUsers();
// [ { name: 'alice', xoauth2: false, store: 'alice' }, { name: 'bob', xoauth2: true, store: 'bob' }, { name: 'carol', xoauth2: false, store: 'carol' }, { name: 'testuser', xoauth2: true, store: 'testuser' } ]
```

### updateUser(name, options)

```typescript
updateUser(name: string, options: { password?: string; xoauth2?: { accessToken: string } | null; store?: string | null }): void
```

Changes the password, the access token, the display name, the OAuth consent policy or the store of a user. Options that are not given stay as they are, `xoauth2: null`, `displayName: null`, `oauth: null` and `store: null` remove them. Sessions that are logged in already stay logged in, also on the store they logged in to: a new `store` applies from the next login. Use it to test how a client handles a password change or an expired token on its next login.

**Errors:** `NONEXISTENT` for an unknown user, `INVALID` as for `addUser()`, `CANNOT` for moving the owner of a group that has members.

### deleteUser(name, options)

```typescript
deleteUser(name: string, options?: { disconnect?: boolean }): void
```

Deletes a user. Its sessions are disconnected with `* BYE User was deleted`, unless `disconnect` is `false`. Its mailbox tree goes away with it. A member of a shared group leaves the tree of the group as it is.

**Errors:** `NONEXISTENT` for an unknown user, `CANNOT` for the owner of a group that has members (move or delete them first).

### deleteUsers(names, options)

```typescript
deleteUsers(names: string[], options?: { disconnect?: boolean }): { deleted: string[]; sessions: number }
```

Deletes many users in one call, with the rules of `deleteUser()`, in one pass over the users and the sessions, so deleting thousands of users takes milliseconds. The owner of a group can go when its members are in the same call. Either every user is deleted or none. Returns the deleted names (a repeated name counts once) and the number of sessions disconnected with `* BYE User was deleted` (0 with `disconnect: false`).

**Errors:** `INVALID` when `names` is not a list, `NONEXISTENT` for an unknown user, `CANNOT` for the owner of a group with a member that is not in the list.

```javascript
server.control.deleteUsers(['alice', 'carol']);
// { deleted: [ 'alice', 'carol' ], sessions: 1 }
```

### renameUser(name, newName, options)

```typescript
renameUser(name: string, newName: string, options?: { disconnect?: boolean }): { name: string; sessions: number }
```

Renames a user. Its mailbox tree goes with it, members of its shared group follow it to the new name. Its sessions are disconnected with `* BYE User was renamed`, unless `disconnect` is `false`: then they stay logged in, as the new name. ACL entries and OAuth tokens that name the old user name stay as they are. Returns the new name and the number of sessions disconnected.

**Errors:** `NONEXISTENT` for an unknown user, `INVALID` for a new name that is not a non-empty string, `ALREADYEXISTS` for a new name that is taken.

```javascript
server.control.renameUser('alice', 'alicia');
// { name: 'alicia', sessions: 0 }
```

## Accounts

### listAccounts()

```typescript
listAccounts(): { user: string; members: string[]; built: boolean; sessions: number; messages: number | null }[]
```

Lists the accounts, one per mailbox tree, ordered by the user that owns it. `members` are the other users of a shared group, `built` is false until the account is first used, `sessions` counts the sessions logged in to it, `messages` the messages in all its mailboxes, `null` for an account that is not built yet (listing builds nothing).

### account(user)

```typescript
account(user: string): Control
```

Returns the control API of one account: every operation of the returned object works on the mailbox tree of `user` (for a member of a group, the tree of the group). A server with several accounts needs it for the mailbox and message operations, see [Accounts](../guides/accounts.md#control-api).

```javascript
server.control.account('alice').addMessage('INBOX', { raw: 'Subject: hi\r\n\r\nHello' });
```

**Errors:** `NONEXISTENT` for an unknown user.

### stats(options) and accountStats(user)

```typescript
stats(options?: { accounts?: boolean }): Record<string, unknown>
accountStats(user: string): Record<string, unknown>
```

Load test counters: sessions, connections, logins, commands by result, bytes in and out and command latency, for the server and every account that was used (`accounts: false` leaves the accounts out), or for one account. See [Load testing](../guides/load-testing.md#counters).

## Sessions

### sessions()

```typescript
sessions(): SessionInfo[]
```

Describes the connected sessions, ordered by session number. Every connection gets a number when it is accepted, counting from 1 for the life of the server. A `SessionInfo` has these fields:

| Field           | Type             | Description                                                      |
| --------------- | ---------------- | ---------------------------------------------------------------- |
| `session`       | `number`         | session number                                                   |
| `user`          | `string \| null` | the logged in user, null before login                            |
| `store`         | `string \| null` | the owner of the mailbox tree the session logged in to           |
| `state`         | `string`         | `Not Authenticated`, `Authenticated`, `Selected` or `Logout`     |
| `mailbox`       | `string \| null` | storage name of the selected mailbox                             |
| `readOnly`      | `boolean`        | true if the mailbox was opened with EXAMINE                      |
| `enabled`       | `string[]`       | extensions enabled with ENABLE, e.g. `CONDSTORE`                 |
| `secure`        | `boolean`        | true for a TLS connection (`secureConnection` or after STARTTLS) |
| `compressed`    | `boolean`        | true after COMPRESS DEFLATE                                      |
| `remoteAddress` | `string \| null` | the client's address                                             |

```javascript
server.control.sessions();
```

```javascript
[
    {
        session: 1,
        user: 'testuser',
        state: 'Selected',
        mailbox: 'INBOX',
        readOnly: false,
        enabled: ['CONDSTORE'],
        secure: false,
        compressed: false,
        remoteAddress: '::ffff:127.0.0.1'
    }
];
```

The same objects are in the `session` field of the [session events](./events.md#session).

### disconnect(filter, options)

```typescript
disconnect(filter: number | { session?: number; user?: string }, options?: { text?: string; reset?: boolean }): number
```

Disconnects the sessions a filter selects: a session number, or `{ session, user }` (both must match when both are given). Returns how many sessions were disconnected, 0 if none matched. Sessions that are closing already are not counted.

| Option  | Description                                                                                                     |
| ------- | --------------------------------------------------------------------------------------------------------------- |
| `text`  | text of the untagged BYE, default `Disconnected by the server`                                                  |
| `reset` | true closes the TCP connection with a reset (RST) and sends nothing, like a crashed server or a dropped network |

```javascript
server.control.disconnect(2, { text: 'Go away' });
// session 2 receives: * BYE Go away
server.control.disconnect({ user: 'testuser' }, { reset: true });
// the client sees ECONNRESET
```

**Errors:** `INVALID` for a filter with neither `session` nor `user`.

### inject(session, data)

```typescript
inject(session: number, data: string | Uint8Array): void
```

Writes bytes to a session as they are. A string is encoded as UTF-8. Nothing checks that the bytes are valid IMAP, so you can send anything: an `ALERT`, an unexpected `EXISTS`, a `BYE` without closing the connection, or broken syntax.

```javascript
server.control.inject(1, '* OK [ALERT] Maintenance in 5 minutes\r\n');
```

An idling client receives the line right away. Since the bytes are not tied to any command, prefer [scripted faults](../faults/scripted-faults.md) to change the response of a particular command.

**Errors:** `NONEXISTENT` for a session that is not connected, `INVALID` for data that is neither a string nor bytes.

## Server lifecycle

### reset()

```typescript
reset(): void
```

Restores the users of the server options, drops every account (the next login builds a fresh copy of its mailboxes, with the quota limits and annotations of the options), sets the [load test counters](../guides/load-testing.md#counters) back to zero and disconnects every session with `* BYE Server reset`. Plugins restore their own server-wide state on the `reset` [event](./events.md#reset), METADATA its shared server annotations. Script rules stay, `server.script.clear()` removes them.

Use it to reuse one long running server between tests, for example a server started with the `imapkit` command and reset with `POST /v1/reset` before every test.

### shutdown(options)

```typescript
shutdown(options?: { graceful?: boolean }): Promise<void>
```

Stops the server. A graceful shutdown (the default) stops accepting connections, closes the SMTP and REST listeners, and resolves once the last client has disconnected on its own. `graceful: false` closes every session right away.

```javascript
const done = server.control.shutdown();
// new connections are refused, the connected client logs out
await done;
```

### server.start(port, host) and server.stop()

These are methods of the server itself, not of `server.control`:

```typescript
server.start(port?: number, host?: string): Promise<number>
server.stop(): Promise<void>
```

`start()` listens on `port` (a free port when it is not set) and `host` (all addresses when it is not set), starts the SMTP listener of the `smtp` option and the REST API of the `rest` option, and resolves with the IMAP port. It rejects if the port is taken. `stop()` is `shutdown({ graceful: false })`: it closes every session and resolves when the server is closed.

```javascript
const server = imapkit({ rest: { port: 0 } });
const port = await server.start();
const restPort = server.restServer.address().port;
// ...
await server.stop();
```

`server.listen()` and `server.close()` from earlier versions still work, but only `start()` starts the SMTP and REST listeners. See [Server API](../reference/server-api.md).
