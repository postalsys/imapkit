# ImapKit

ImapKit is a scriptable, in-memory IMAP server for testing IMAP clients. It implements IMAP4rev1 ([RFC 3501](https://www.rfc-editor.org/rfc/rfc3501)) and, as an optional plugin, IMAP4rev2 ([RFC 9051](https://www.rfc-editor.org/rfc/rfc9051)), with more than 50 extensions that can be turned on and off per server instance. Nothing is ever written to disk: the mailbox tree comes from a JSON object, so every new server starts from the same known state.

ImapKit is strict on purpose: it answers client input that breaks the RFCs with `BAD` or `NO`, so client bugs show up in your test suite instead of in production (see [Strict by design](#strict-by-design)).

[![Run Tests](https://github.com/postalsys/imapkit/actions/workflows/test.yml/badge.svg)](https://github.com/postalsys/imapkit/actions/workflows/test.yml)
[![npm](https://img.shields.io/npm/v/imapkit)](https://www.npmjs.com/package/imapkit)
[![license](https://img.shields.io/npm/l/imapkit)](https://github.com/postalsys/imapkit/blob/master/LICENSE)

Homepage: [imapkit.com](https://imapkit.com). ImapKit requires Node.js 22 or newer.

> ImapKit is maintained by the team behind **[EmailEngine](https://emailengine.app/?utm_source=imapkit-readme&utm_medium=readme&utm_campaign=oss-docs&utm_content=note)**, a self-hosted email API that turns Gmail, Microsoft 365, and IMAP accounts into REST endpoints, with managed OAuth2 and webhooks for incoming mail. If you need a production email integration rather than a mock IMAP server for tests, start there.

> **Formerly Hoodiecrow.** ImapKit was published as [`hoodiecrow-imap`](https://www.npmjs.com/package/hoodiecrow-imap) up to version 3.3.1. To migrate, install `imapkit` instead and use `require('imapkit')`. The command is now `imapkit` and its environment variables start with `IMAPKIT_` instead of `HOODIECROW_`. The API, plugins and storage format are unchanged.

# Usage

### Run as a standalone server

Install ImapKit globally with npm and run it:

```bash
npm install -g imapkit
imapkit -p 1143
```

Point your IMAP client to `localhost:1143` and log in with user name `testuser` and password `testpass`. Without `-p` the server listens on port 143 (993 with `--secure`), which usually needs root privileges.

`imapkit -p 1143 --tls-port=1993` also listens for implicit TLS (IMAPS) connections on port 1993, both ports serve the same mailboxes. `imapkit --smtpPort=1025` also starts an SMTP server that appends every message it receives to INBOX. SMTP needs the optional [smtp-server](https://www.npmjs.com/package/smtp-server) package, which is not installed with ImapKit: `npm install -g smtp-server` (or `npm install smtp-server` next to a local install).

Run `imapkit --help` to see all command line options, the environment variables (`IMAPKIT_PORT`, `IMAPKIT_PLUGINS`, ...) and sample configuration data. For example, `imapkit -p 1143 --plugin=IDLE,MOVE,CONDSTORE --storage=storage.json` loads three plugins and the mailboxes of `storage.json`. `--maildir=<path>` loads the mailboxes from a Maildir++ directory or a directory of `.eml` files instead. `--corpus` serves the [Synthetic Email Corpus](https://github.com/postalsys/synthetic-email-corpus), 11,637 realistic messages that are downloaded once into a cache (`imapkit corpus find quirk:bare-cr` shows where a message with a given feature is).

### Include as a Node.js module

Add `imapkit` dependency

```bash
npm install imapkit
```

Create and start an IMAP server

```javascript
import imapkit from 'imapkit';
// or with CommonJS: const imapkit = require('imapkit');

const server = imapkit(options);
await server.start(1143);
```

ImapKit is written in TypeScript and ships both ES modules and CommonJS, each with type declarations. The package exports the `imapkit(options)` factory as its default export, the `IMAPServer` and `IMAPConnection` classes, and types such as `IMAPServerOptions`, `Plugin`, `CommandHandler`, `Mailbox` and `Message` for writing plugins:

```typescript
import imapkit, { type IMAPServerOptions, type Plugin } from 'imapkit';
```

ImapKit needs Node.js 22 or newer. It also runs on the latest [Bun](https://bun.sh/) and [Deno](https://deno.com/) releases (`npm:imapkit` in Deno), CI runs the whole test suite on both.

See [complete.js](https://github.com/postalsys/imapkit/blob/master/examples/complete.js) for an example, [control-api.js](https://github.com/postalsys/imapkit/blob/master/examples/control-api.js) for a client test that changes the server state with the control API, and [rest-api.py](https://github.com/postalsys/imapkit/blob/master/examples/rest-api.py) for the REST API from Python.

### Run in a browser

`imapkit/browser` is a single ES module bundle for browsers, for interactive examples and in-page demos. There are no sockets in a browser, so `server.connect()` opens a connection in memory and returns the client end: write commands to it and read the responses from its `data` events (Uint8Array chunks, or strings after `setEncoding()`). `server.connect()` works in Node.js too and needs no `listen()`.

```javascript
import imapkit from 'imapkit/browser';

const server = imapkit({ plugins: ['IDLE'] });
const client = server.connect(); // counts as a TLS connection, { secure: false } for plaintext
client.setEncoding('utf8');
client.on('data', text => console.log(text));
client.write('A1 LOGIN testuser testpass\r\n');
```

The client end has `write(data, [callback])`, `end()`, `destroy()`, `pause()`, `resume()` and the `data`, `end`, `close` and `error` events. Each write reaches the server as one chunk on a later event loop turn. By default the connection counts as encrypted, as if it ran over TLS. With `{ secure: false }` it starts as plaintext, and STARTTLS only marks it as encrypted (`client.encrypted` turns true), nothing is encrypted. A `close: 'reset'` script rule gives the client an `ECONNRESET` error. The bundle has every plugin but COMPRESS, which throws when it is loaded; `listen()`, the SMTP listener and the REST API need Node.js and throw too.

[Try it live](https://imapkit.com/live) on imapkit.com runs this bundle in a web terminal, [examples/browser.html](https://github.com/postalsys/imapkit/blob/master/examples/browser.html) is a minimal page: run `npm run build`, serve the repository root over HTTP (`npx http-server -c-1 .`) and open `/examples/browser.html`.

## Scope

ImapKit is a multiple account, multiple connection IMAP server. Changes made over IMAP live only in the memory of that server instance, so start a new server for every test.

Every user has an account of its own, a mailbox tree that starts as a copy of the `storage` option, and any number of clients can be logged in to it at once. Users can also share a mailbox tree (a shared group), where the ACL plugin limits what users other than the owner can do (see [Accounts](#accounts) and [ACL](#acl)). One server can stand in for thousands of accounts in a load test.

ImapKit is extendable: any command can be overridden and plugins can be added (see [Creating custom plugins](#creating-custom-plugins), and `src/commands` and `src/plugins` for the built-in commands and plugins). To test a client against a broken or unusual server, [script rules](#scripted-faults) make the server misbehave at chosen points.

## Strict by design

ImapKit is meant for developing standards compliant IMAP clients, so it follows the RFCs strictly instead of accepting whatever clients send. Most production servers are lenient, which hides client bugs until the client meets a stricter server. ImapKit answers these with `BAD` (or `NO` where the RFC requires it):

- commands sent in the wrong state (RFC 3501 section 3), for example `FETCH` before `SELECT` or `LOGIN` and `AUTHENTICATE` (with any mechanism, known or not) after login
- arguments to commands that take none (`NOOP x`, `CLOSE x`), missing or extra arguments, and values that break the RFC 3501 grammar
- command lines that end with a bare LF instead of CRLF
- literal data sent before the server's `+` continuation request (RFC 3501 section 4.3); `{n+}` is only accepted when LITERAL+ or LITERAL- is enabled, and with LITERAL- only up to 4096 octets, a larger one is answered with `BAD [TOOBIG]` (RFC 7888 section 5)
- literals for unknown commands, or for commands that can not run in the current state, are refused without a continuation request
- mailbox names that are not valid modified UTF-7 (RFC 3501 section 5.1.3), including 8-bit names, and CREATE or RENAME to names with an empty hierarchy level (`foo//bar`, `/foo`, `foo//`), answered with `NO [CANNOT]` (RFC 5530 section 3)
- invalid sequence sets (`0`, `abc`), message sequence numbers greater than the number of messages in FETCH, STORE, COPY and MOVE, also `*` in an empty mailbox (RFC 3501 section 9, seq-number; UID sets and SEARCH keys can point past the end), flags that are not atoms, `\Recent` in STORE or APPEND, invalid dates
- 8-bit SEARCH strings without `CHARSET UTF-8`, invalid UTF-8, unsupported charsets (`NO [BADCHARSET]`)
- SORT and THREAD (RFC 5256 section 5) with a charset that is not an atom or a quoted string, an empty sort criteria list, `REVERSE` that is not followed by a sort key (`REVERSE REVERSE DATE`), or a threading algorithm that is not an atom
- invalid base64 in SASL exchanges, and anything other than `DONE` while IDLE
- 8-bit user names or passwords in `LOGIN` (RFC 9755 section 5: UTF-8 user names need `AUTHENTICATE`), and invalid UTF-8 in an `AUTHENTICATE PLAIN` message (RFC 4616 section 2). User names are unicode strings everywhere: the keys of `users`, SASL user names and ACL identifiers
- OAUTHBEARER client responses that break the RFC 7628 or GS2 (RFC 5801) grammar, and anything other than a single `%x01` after an OAUTHBEARER error result
- `STARTTLS` and `COMPRESS` with commands pipelined after them (RFC 9051 section 6.2.1, RFC 4978 section 3), TLS or compression is then not started and the pipelined commands are refused with `BAD` without running, and `COMPRESS` while compression is active (`BAD [COMPRESSIONACTIVE]`)
- pipelined commands that RFC 3501 section 5.5 calls ambiguous, for example `CHECK` followed by `FETCH` without waiting for the `CHECK` result
- `ENABLE` after `SELECT` or `EXAMINE` (RFC 5161 section 3.1), and `ID` lists that break the RFC 2971 limits
- the QRESYNC `SELECT` parameter or the `VANISHED` modifier without `ENABLE QRESYNC`, `VANISHED` with `FETCH` or without `CHANGEDSINCE`, and QRESYNC values that break the RFC 7162 grammar (UIDVALIDITY or mod-sequence `0`, `*` in the UID sets, sequence match sets that are not ascending or not of the same size)
- unknown `SEARCH RETURN` options or `RETURN` after `CHARSET` (RFC 4466 section 2.6.1), `$` combined with numbers, and `SEARCH MODSEQ` values or entry names that break the RFC 7162 grammar
- extended LIST commands (RFC 5258) with unknown options, `RECURSIVEMATCH` without a base option like `SUBSCRIBED` (also `(SPECIAL-USE RECURSIVEMATCH)`, RFC 6154 section 6), an empty pattern list, options with values they do not take, a repeated `STATUS` return option with different items, and invalid `STATUS` items (RFC 5819)
- `CREATE ... (USE (...))` (CREATE-SPECIAL-USE) with entries that are not an atom starting with a backslash, like `NIL`, quoted strings or `Sent` (RFC 6154 section 6: `use-attr-ext = "\" atom`); an attribute the server does not support gets `NO [USEATTR]` (section 3)
- METADATA entry names that break RFC 5464 section 3.2 (`//`, a trailing `/`, `*`, `%`, 8-bit or control characters, a scope other than `/private` or `/shared`), values that are atoms or use bare CR or LF as line ends, empty entry or option lists, and GETMETADATA options after the mailbox name (errata 2785)
- unknown or uppercase ACL rights, and empty identifiers or identifiers with control characters or invalid UTF-8 (RFC 4314 section 3)
- more than one message in `APPEND` without MULTIAPPEND, and with MULTIAPPEND a zero-length message literal cancels the whole `APPEND` with `NO` (RFC 3502)
- CATENATE URLs that are not absolute-path references (`/INBOX/;UID=1`), including relative-path references like `;UID=1` that RFC 5092 section 7.2 forbids, and URLs of message parts that do not exist (`NO [BADURL ...]`)
- with UIDONLY (RFC 9586): every command that takes message sequence numbers, and sequence sets in search criteria, answered with `BAD [UIDREQUIRED]`
- `UIDAFTER` and `UIDBEFORE` (MESSAGELIMIT, RFC 9738 section 3.2) with anything but a single UID
- with UTF8=ACCEPT (RFC 9755): invalid UTF-8 in quoted strings, `SEARCH CHARSET` after `ENABLE UTF8=ACCEPT`, mailbox names with control characters (UTF-8, or encoded in modified UTF-7 like `&AA0-`), U+2028, U+2029, a leading BOM, unassigned code points or a name that is not in Unicode Normalization Form C, and `NO` for `APPEND` of a message with an 8-bit header before `ENABLE UTF8=ACCEPT` (section 4)
- literal8 (`~{n}`) anywhere but in an APPEND or REPLACE message with BINARY, or a SETMETADATA value with METADATA, refused without a continuation request; NUL octets in a normal literal; a literal8 `TEXT` part in CATENATE
- with BINARY: `BINARY[]`, `BINARY` of multipart or message/rfc822 parts (RFC 9051 section 6.4.5 allows leaf body parts only), `HEADER`, `TEXT` or `MIME` sections, and a partial range on `BINARY.SIZE`
- with NOTIFY (RFC 5465): MessageNew without MessageExpunge or the other way round, FlagChange without both (section 5), mailbox events or two selected filters with `selected`/`selected-delayed` (section 6.1), fetch attributes outside the selected filters, empty event or mailbox lists, `NOTIFY SET` without event groups; unknown events get `NO [BADEVENT (...)]` listing the supported ones (section 3.1)
- after `ENABLE IMAP4rev2` (RFC 9051): `CHECK`, `LSUB`, the `RFC822`, `RFC822.HEADER` and `RFC822.TEXT` FETCH items, the `NEW`, `OLD` and `RECENT` SEARCH keys and the `RECENT` STATUS item, none of which are in the RFC 9051 grammar (Appendix E), numbers above 63 bits in LARGER and SMALLER, and invalid UTF-8 or mailbox names that are not Net-Unicode (section 5.1); before it, 8-bit quoted strings (Appendix A) and partial ranges, LARGER and SMALLER values above 32 bits (RFC 3501 section 9 number)

Responses follow the grammar strictly too: strings that can not be quoted are sent as literals. Failures carry the RFC 5530 response codes that RFC 9051 section 7.1 lists, in both protocol revisions: `AUTHENTICATIONFAILED` and `AUTHORIZATIONFAILED` for logins, `ALREADYEXISTS`, `NONEXISTENT`, `CANNOT`, `HASCHILDREN` and `NOPERM` for mailbox operations, `TRYCREATE` when the target of APPEND, COPY or MOVE does not exist or is a `\Noselect` name, `CLIENTBUG` for `STATUS` on the selected mailbox and for `STORE`, `EXPUNGE`, `UID EXPUNGE`, `MOVE` and `REPLACE` in a mailbox selected read-only, and `EXPUNGEISSUED` when FETCH, STORE, SEARCH, SORT or THREAD (or UID SEARCH, UID SORT or UID THREAD with message numbers in the criteria) completes while the EXPUNGE of another session can not be reported yet.

Some client side recommendations of RFC 2683 are checked too: `STATUS` on the selected mailbox gets `CLIENTBUG` (section 3.1.1), mailbox names must be valid modified UTF-7 (section 3.4.2), and EXPUNGE or STORE after EXAMINE, which answered `[READ-ONLY]`, get `NO` (section 3.3.2). Command lines are not limited to the 1000 octets that section 3.2.1.5 suggests for clients, the server accepts up to 1 MiB (the section asks servers for at least 8000 octets) and answers a longer line with `BAD`.

## Multiple sessions

ImapKit follows these of the strategies that RFC 2180 (IMAP4 Multi-Accessed Mailbox Practice) allows, so a client can be tested against one consistent behavior:

- a session that has not been told about the EXPUNGE of another session yet keeps its message numbers. FETCH still returns the expunged messages (section 4.1.1) and SEARCH still finds them (section 4.3), both end with `OK [EXPUNGEISSUED]`
- STORE does not change expunged messages: with `.SILENT` it ends with `OK` (section 4.2.1), otherwise the other messages are stored and get their FETCH responses, and the tagged response is `NO [EXPUNGEISSUED]` (sections 4.2.2 and 4.2.3; with CONDSTORE `NO [MODIFIED ...]` when that applies, RFC 7162 section 3.1.3)
- COPY and MOVE of a set that includes an expunged message copy nothing and return the pending EXPUNGE responses with `NO [EXPUNGEISSUED]` (section 4.4.1)
- UID commands report the pending EXPUNGE responses before they run (RFC 3501 section 7.4.1), the UIDs of the expunged messages then no longer exist and are ignored (RFC 3501 section 6.4.8). UID SEARCH (UID SORT, UID THREAD) with message numbers in its criteria still uses the old numbers and ends with `OK [EXPUNGEISSUED]`
- a command that refers to messages (FETCH, STORE, SEARCH, COPY, MOVE, SORT, THREAD and the UID commands) first reports the new messages (EXISTS) and flag changes of other sessions, so every message number in its responses is one the client was told about (RFC 3501 section 5.2: "A server MUST send mailbox size updates automatically if a mailbox size change is observed during the processing of a command"). While an EXPUNGE is pending, only what was queued before it goes out, a message that arrived after it is announced after the EXPUNGE, and until then its number is answered with BAD (RFC 3501 section 9, seq-number)
- the EXISTS responses of new messages are followed by `* n RECENT` with the number of `\Recent` messages of the session (RFC 3501 section 7.3.2), also for its own APPEND, COPY and MOVE into the selected mailbox, but not after `ENABLE IMAP4rev2`
- DELETE of a mailbox that other sessions have selected disconnects them with `* BYE` (section 3.3)
- RENAME keeps the messages of the mailbox under the new name, sessions that have it selected keep working, the old name no longer exists (section 3.4)
- a session that ends without LOGOUT or CLOSE does not expunge anything (RFC 2683 section 3.1.2), and there is no inactivity timeout

## Authentication

By default the only account is user name `"testuser"` with password `"testpass"` (and access token `"testtoken"` for XOAUTH2 and OAUTHBEARER). The `users` option replaces the default account list, for example `{ "testuser": { "password": "testpass" }, "otheruser": { "password": "secret" } }`, and `server.control.addUser()` adds users at runtime (see [Control API](#control-api)). Every user has a mailbox tree of its own, see [Accounts](#accounts).

## Accounts

Every user has its own mail store: mailboxes, messages, flags, subscriptions, UIDVALIDITY values and the per-account data of plugins (quota limits and usage, `/private` server annotations, object ids). A store is a copy of the `storage` option, or of `users[name].storage`, built the first time the account is used, so a server with a thousand users builds only the stores a test touches:

```javascript
const server = imapkit({
    storage,
    users: {
        alice: { password: 'a' },
        bob: { password: 'b', quota: { MESSAGE: 100 } },
        // carol logs in to the mailboxes of alice (a shared group), ACL decides what she sees
        carol: { password: 'c', store: 'alice' }
    },
    // or: many generated users, user1/pass1 ... user1000/pass1000
    userTemplate: { count: 1000, user: 'user{n}', password: 'pass{n}' },
    maxConnections: 15 // a login over it gets NO [LIMIT]
});
```

- `server.control.listAccounts()` and `GET /v1/accounts` list the accounts with their message counts (`null` for an account that is not built, listing builds nothing). `addUser(name, { storage })` gives a new user mailboxes of its own, `renameUser()` and `deleteUsers()` rename a user with its store and delete many users in one pass.
- A session gets only the notifications of its own account. `server.control.account('alice')` is the control API of one account and `/v1/accounts/alice/...` its REST routes, a server with several accounts needs them for mailbox and message operations.
- With several accounts the SMTP listener needs AUTH with the IMAP password and delivers to the INBOX of that account.
- `uidvalidity: 'perAccount'` gives every account other UIDVALIDITY values, `--users-file` (or `loadUsersFile()` of `imapkit/lib/users-file`) reads users from a CSV or JSON file.
- Script rules match users with `user` (names, `*` and `?` patterns), and a `chance` rule repeats the same faults per account. `server.control.stats()` and `GET /v1/stats` count commands, bytes and latency per account, `--debug-user` logs the traffic of some users only.

See [Accounts](https://imapkit.com/docs/guides/accounts) and [Load testing](https://imapkit.com/docs/guides/load-testing), and [Migrating to 6.0](https://imapkit.com/docs/reference/migrating-to-6) for the changes from ImapKit 5, where every user logged in to the same mailboxes.

## OAuth 2.0 and OpenID Connect

The `oauth` option (`--oauth-port`) starts a test identity provider, so a mail client can run its whole OAuth sign-in against ImapKit: the authorization code flow with PKCE, a consent page that needs no password, and tokens that log in to IMAP (XOAUTH2, OAUTHBEARER) and SMTP (AUTH XOAUTH2), expire on the server clock, refresh and can be revoked.

```javascript
const server = imapkit({
    plugins: ['SASL-IR', 'XOAUTH2', 'OAUTHBEARER'],
    users: { 'alice@example.com': { password: 'pw', displayName: 'Alice' }, 'denied@example.com': { password: 'pw', oauth: { consent: 'deny' } } },
    oauth: { port: 8085 }
});
await server.start(1143); // discovery: http://127.0.0.1:8085/.well-known/openid-configuration
```

A consent policy decides every sign-in, from the first that has one: a queued decision (`control.queueOAuthDecision()`), the user that `login_hint` names, the client, the server default. `prompt` shows the consent page (pick an account, Allow or Deny), `approve` and `deny` redirect right away with a plain HTTP 302, so a test can follow the redirect without a browser, and an error object answers with that error. The clients `imapkit`, `imapkit-approve` and `imapkit-deny` are registered by default, with loopback redirect URIs on any port. The ID token's `email` claim is the user name, so use address-style user names for OAuth tests. The provider is strict like the IMAP side: PKCE S256 for public clients, single-use codes, exact redirect URIs, no unknown scopes. Token faults, forced expiry and revocation are in the control API and the REST API. See [OAuth 2.0 and OpenID Connect](https://imapkit.com/docs/guides/oauth).

## Status

### IMAP4rev1

All RFC 3501 commands are supported. Some choices that the RFCs leave to the server:

- The subscription list holds names, not mailboxes (RFC 3501 section 6.3.6). DELETE does not unsubscribe, so LSUB and `LIST (SUBSCRIBED)` keep listing the name (as `\NonExistent` in extended LIST) until UNSUBSCRIBE, and a mailbox created again under that name is subscribed. RENAME leaves the subscription with the old name (RFC 9051 section 6.3.6). A mailbox from the storage object is subscribed unless it has `"subscribed": false`, a new mailbox is not. SUBSCRIBE refuses names that are not mailboxes, UNSUBSCRIBE accepts any name
- CREATE `a/b` also creates `a` as a normal mailbox if it does not exist (RFC 3501 section 6.3.3, Dovecot creates a `\Noselect` level instead). An existing `\Noselect` level stays `\Noselect`
- DELETE of a mailbox with children leaves a `\Noselect` level that keeps nothing but the children, CREATE of that name makes a new mailbox with a new UIDVALIDITY
- A keyword stays in the FLAGS and PERMANENTFLAGS of a mailbox once a message in it had the keyword, also after that message is expunged (RFC 3501 section 7.2.6, like Dovecot). In a mailbox with `"allowPermanentFlags": false` STORE accepts exactly the flags PERMANENTFLAGS lists (`permanentFlags` and the flags its messages have or had) and ignores the others, APPEND and COPY leave them out (RFC 3501 section 7.1)
- An obsolete source route in an address (`<@route.example:a@b.c>`, RFC 5322 section 4.4) goes to the at-domain-list field of the ENVELOPE address (`(NIL "@route.example" "a" "b.c")`), the mailbox name is the local part only (RFC 9051 section 7.5.2), like Dovecot sends it

### Supported Plugins

Plugins can be enabled when starting the server but can not be unloaded or loaded when the server is already running.
All plugins are self contained and not tied to core. If you do not enable a plugin, no trace of it is left
to the system. For example, if you do not enable CONDSTORE, messages do not have a MODSEQ value set.
Plugin names are case insensitive and capability spellings like `LITERAL+` or `AUTH=PLAIN` are accepted too.
An unknown plugin name throws an error, and a plugin listed more than once is loaded only once.

- **ACL** Adds ACL [RFC4314] capability with `RIGHTS=texk` (SETACL, DELETEACL, GETACL, LISTRIGHTS and MYRIGHTS), and LIST-MYRIGHTS [RFC8440] when LIST-EXTENDED is loaded. See [ACL](#acl) below
- **APPENDLIMIT** Adds APPENDLIMIT [RFC7889] capability. The server option `appendLimit` (octets) sets the limit for every mailbox and is advertised as `APPENDLIMIT=<n>`. A mailbox in the storage can set its own `appendLimit` (a number, or `null` for no limit), then the capability is advertised without a value and clients read the limits with `STATUS (APPENDLIMIT)`. Larger messages in APPEND and REPLACE fail with `NO [TOOBIG]`, synchronizing literals are refused before the client sends them
- **AUTH-PLAIN** Adds AUTH=PLAIN capability. Supports SASL-IR [RFC4959] as well
- **BINARY** Adds BINARY [RFC3516] support: `BINARY[<part>]<<partial>>`, `BINARY.PEEK` and `BINARY.SIZE` FETCH items that remove base64 and quoted-printable encodings (`NO [UNKNOWN-CTE]` for other encodings), and APPEND, MULTIAPPEND and REPLACE with literal8 messages (`~{n}`, `~{n+}` with LITERAL+ or LITERAL-). Decoded data is sent as a literal8 only when it contains NUL. Binary parts of an appended message, and parts with NUL octets, are stored base64 encoded, so `BODY[]` stays valid IMAP4rev1
- **COMPRESS** Adds COMPRESS=DEFLATE [RFC4978] capability. Raw DEFLATE in both directions after the tagged OK, every burst of responses ends with a sync flush
- **CATENATE** Adds CATENATE [RFC4469] and URL-PARTIAL [RFC5550] capabilities. APPEND (and REPLACE) can build a message from literals and IMAP URLs of messages or message parts on the server. Only absolute-path URLs are accepted, for example `/INBOX;UIDVALIDITY=1/;UID=2/;SECTION=1.MIME/;PARTIAL=0.100`, other URLs and URLs that do not resolve fail with `NO [BADURL ...]`. A message over the literal size limit fails with `NO [TOOBIG]`. Plugins can refuse URLs of a mailbox through `server.urlAccessChecks`
- **CONDSTORE** Adds CONDSTORE [RFC7162] support, including the `SEARCH MODSEQ` search key and the `CLOSED` response code
- **CONTEXT=SEARCH** Adds CONTEXT=SEARCH [RFC5267] capability, also loads ESEARCH: the `UPDATE`, `CONTEXT` and `PARTIAL` result options of SEARCH and UID SEARCH, and the CANCELUPDATE command. With `UPDATE` the session gets `ADDTO` and `REMOVEFROM` ESEARCH updates as messages start or stop matching, whether this or another session changed them (REMOVEFROM comes before the EXPUNGE response, ADDTO after EXISTS and FETCH). Updates end with CANCELUPDATE or when the mailbox is closed. Server option `maxSearchContexts` (default 10) limits the updating searches of a session, above it the server answers with `NO [NOUPDATE "tag"]`. `CONTEXT` is accepted as a hint and ignored. Message numbers in the search program are taken as they were when the search ran (RFC 5267 section 4.3)
- **CONTEXT=SORT** Adds CONTEXT=SORT [RFC5267] capability, also loads ESORT and CONTEXT=SEARCH: `UPDATE`, `CONTEXT` and `PARTIAL` for SORT and UID SORT, the updates carry context positions in sort order
- **CREATE-SPECIAL-USE** Enables CREATE-SPECIAL-USE [RFC6154] capability. Allowed special flags can be set with server option `"special-use"`
- **ESEARCH** Adds ESEARCH [RFC4731] capability: `SEARCH RETURN (MIN MAX ALL COUNT)` and `UID SEARCH RETURN (...)` answer with an ESEARCH response. With CONDSTORE the response includes `MODSEQ` for a `MODSEQ` search
- **ESORT** Adds ESORT [RFC5267] capability, also loads SORT and ESEARCH: `SORT RETURN (MIN MAX ALL COUNT)` and `UID SORT RETURN (...)` answer with an ESEARCH response in sort order. With SEARCHRES, `SAVE` works for SORT as well
- **ENABLE** Adds ENABLE capability [RFC5161]. Can be loaded in any order with the plugins it enables (eg. CONDSTORE). Capability names are matched case-insensitively, the ENABLED response lists them as the server advertises them (`IMAP4rev2`, `UTF8=ACCEPT`)
- **ID** Adds ID [RFC2971] capability
- **IDLE** Adds IDLE [RFC2177] capability
- **IMAP4rev2** Adds IMAP4rev2 [RFC9051], advertised next to IMAP4rev1 (Appendix A). Loads the extensions that IMAP4rev2 folds in (ENABLE, NAMESPACE, UNSELECT, UIDPLUS, ESEARCH, SEARCHRES, IDLE, SASL-IR, LIST-EXTENDED, LIST-STATUS, MOVE, BINARY, SPECIAL-USE, STATUS=SIZE, AUTH=PLAIN, and LITERAL- unless LITERAL+ is loaded), and keeps the `$Forwarded`, `$MDNSent`, `$Junk`, `$NotJunk` and `$Phishing` keywords also in mailboxes that do not allow new keywords. Every session starts as IMAP4rev1; after `ENABLE IMAP4rev2` it follows RFC 9051: `STATUS DELETED` is allowed, `SEARCH` answers with `ESEARCH`, `SELECT` and `EXAMINE` send an untagged `LIST` response for the mailbox and `* OK [CLOSED]` when they close one, but no `RECENT` response, `[UNSEEN]` code or `\Recent` flag, mailbox names and quoted strings are UTF-8, SEARCH assumes UTF-8 when no `CHARSET` is given, a message with 8-bit headers can be appended, message/global parts are described and numbered like message/rfc822, and the items that RFC 9051 removed are BAD (see [Strict by design](#strict-by-design)). STARTTLS and LOGINDISABLED (RFC 9051 section 6.1.1) are not loaded, as they change how clients log in; load them when needed. Partial FETCH ranges and the LARGER and SMALLER search keys take 63-bit numbers (number64) after ENABLE, 32-bit ones before it (partial ranges up to 2^53 - 1, the largest exact JavaScript number). A server that advertises only IMAP4rev2, UTF-8 in response text, and OLDNAME are not implemented
- **LIST-EXTENDED** Adds LIST-EXTENDED [RFC5258]: selection options `SUBSCRIBED`, `REMOTE` (there are no remote mailboxes) and `RECURSIVEMATCH`, return options `SUBSCRIBED` and `CHILDREN`, multiple mailbox patterns and the `CHILDINFO` extended data item. `\Noselect` mailboxes are listed as `\NonExistent` in extended LIST responses. With SPECIAL-USE loaded, the `SPECIAL-USE` selection and return options [RFC6154] combine with the other options. The plain RFC 3501 LIST is not changed
- **LIST-STATUS** Adds LIST-STATUS [RFC5819], the `STATUS` return option of LIST. Loads LIST-EXTENDED as well
- **LITERALMINUS** Enables LITERAL- [RFC7888] capability: non-synchronizing literals up to 4096 octets. A larger one is read and dropped, and the command is answered with `BAD [TOOBIG]`. Can not be loaded together with LITERALPLUS
- **LITERALPLUS** Enables LITERAL+ [RFC7888] capability. Can not be loaded together with LITERALMINUS, but replaces the LITERAL- that IMAP4rev2 loads
- **LOGINDISABLED** Disables LOGIN support for unencrypted connections
- **MESSAGELIMIT** Adds MESSAGELIMIT [RFC9738] capability, advertised as `MESSAGELIMIT=<n>`, where the server option `messageLimit` sets n (default 1000, any positive number is accepted so that small test mailboxes can hit it). FETCH, STORE, SEARCH, MOVE, UID EXPUNGE and their UID variants only work on the n messages with the highest UIDs (UID EXPUNGE counts the `\Deleted` ones) and add `[MESSAGELIMIT n uid]` with the lowest processed UID to the tagged OK, or send it in an untagged `NO` when the tagged OK already has a response code (like `HIGHESTMODSEQ` or `MODIFIED`). SEARCH counts the searched messages, which its top level sequence set, `UID`, `UIDAFTER` and `UIDBEFORE` keys narrow down. COPY, APPEND (MULTIAPPEND), SORT and THREAD of more messages, and a FETCH `PARTIAL` range (PARTIAL plugin) of more messages, fail with `NO [MESSAGELIMIT ...]`. EXPUNGE, CLOSE and STATUS are not limited. Adds the `UIDAFTER` and `UIDBEFORE` search keys. Can not be loaded together with SAVELIMIT
- **METADATA** Adds METADATA [RFC5464] capability (GETMETADATA and SETMETADATA) for server and mailbox annotations, and loads ENABLE, which RFC 5464 section 4.1 requires for unsolicited METADATA responses. Values can be binary: SETMETADATA takes a literal8 (`~{n}`), and values with NUL are sent back as a literal8. Initial mailbox entries come from a `metadata` object on the mailbox in storage (`"INBOX": { "metadata": { "/private/comment": "My comment" } }`), server entries from the `metadata` option. Server options `metadataMaxSize` (largest value in octets, default 65536), `metadataMaxEntries` (entries per mailbox and for the server, default 100) and `metadataPrivate: false` (refuse `/private` entries with `[METADATA NOPRIVATE]`) let you test the client's error handling. `/shared/admin` on the server is read-only. Annotations move with RENAME (renaming INBOX copies them), DELETE removes them. After `ENABLE METADATA` (needs the ENABLE plugin), changes made by other sessions are announced with unsolicited `METADATA` responses. With SPECIAL-USE loaded, the read-only `/private/specialuse` entry shows the special-use attributes of a mailbox (RFC 6154 section 4)
- **MULTISEARCH** Adds MULTISEARCH [RFC7377] capability, also loads ESEARCH: the ESEARCH command, also in the authenticated state. `ESEARCH IN (mailboxes "a" subtree "b" subtree-one "c" personal subscribed inboxes selected) RETURN (...) criteria` sends one ESEARCH response with UIDs and the `TAG`, `MAILBOX` and `UIDVALIDITY` correlators for every mailbox with matches. Mailboxes that do not exist or are `\Noselect` are skipped (with ACL also those without the `r` right, and without `l` unless named under `mailboxes` or as a subtree root), a mailbox named twice is searched once, and `inboxes` is INBOX. `SAVE` is only allowed when the selected mailbox is the only one searched, `UPDATE` (with CONTEXT=SEARCH) only applies to the selected mailbox
- **METADATA-SERVER** Same as METADATA (also loads ENABLE), but only for server annotations (mailbox name `""`)
- **MOVE** Adds MOVE [RFC6851] capability (MOVE and UID MOVE commands)
- **MULTIAPPEND** Adds MULTIAPPEND [RFC3502] capability. APPEND takes several messages and appends all or none of them. With UIDPLUS, APPENDUID lists the UIDs as a UID set
- **NAMESPACE** Adds NAMESPACE [RFC2342] capability
- **NOTIFY** Adds NOTIFY [RFC5465] capability: `NOTIFY SET [STATUS] (filter events) ...` and `NOTIFY NONE` with the `selected`, `selected-delayed`, `inboxes` (same as `personal`), `personal`, `subscribed`, `subtree` and `mailboxes` filters and the MessageNew (with fetch attributes for the selected mailbox), MessageExpunge, FlagChange, MailboxName (LIST with `OLDNAME` for RENAME) and SubscriptionChange events, plus MailboxMetadataChange and ServerMetadataChange with METADATA. Events are sent as soon as they happen, also between commands, while a command runs they wait for its tagged response, and EXPUNGE (or VANISHED) waits longer with `selected-delayed` and during FETCH, STORE and SEARCH. For a new message in the selected mailbox an IMAP4rev1 session gets EXISTS, the requested FETCH and then RECENT. After the first NOTIFY a session only hears about the events it asked for, also for the selected mailbox; changes made by the session itself are not reported. Other mailboxes are reported with STATUS (UNSEEN when the `\Seen` count changed, HIGHESTMODSEQ when CONDSTORE is enabled), with ACL only mailboxes with the `l` and `r` rights, and granting or revoking `l` counts as MailboxName. Fetch attributes never set `\Seen`. `server.notifyOverflow([connection])` sends `* OK [NOTIFICATIONOVERFLOW]` and turns NOTIFY off. AnnotationChange (no ANNOTATE support) is refused with `NO [BADEVENT]`, the fetch attributes of the CONTEXT=SEARCH `UPDATE` option (RFC 5465 section 7) are not supported
- **OAUTHBEARER** Adds AUTH=OAUTHBEARER [RFC7628] capability, with or without SASL-IR. Uses the same credentials as XOAUTH2: access token `"testtoken"`, the authzid in the GS2 header (`n,a=testuser,`) is optional. A failed login gets the JSON error result as a continuation request (`invalid_token` or `invalid_request`), the client must answer it with `AQ==` (a single `%x01`)
- **OBJECTID** Adds OBJECTID [RFC8474] capability: `MAILBOXID` for CREATE, SELECT, EXAMINE and STATUS, `EMAILID` and `THREADID` for FETCH and SEARCH. Ids are generated (`F1`, `M1`, `T1`, ...) unless the storage sets a `MAILBOXID` for a mailbox or an `EMAILID` / `THREADID` for a message. COPY, MOVE and RENAME INBOX keep the EMAILID and THREADID of a message. Messages are threaded by their `Message-ID`, `In-Reply-To` and `References` headers across all mailboxes, a message joins the thread of the nearest known parent when it is added
- **PARTIAL** Adds PARTIAL [RFC9394] capability, also loads ESEARCH: the `PARTIAL` result option of SEARCH (`RETURN (PARTIAL 1:100)`, `RETURN (PARTIAL -1:-100)` counts from the last result) and of SORT with ESORT, and the `PARTIAL` modifier of FETCH and UID FETCH (`UID FETCH 1:* (FLAGS) (PARTIAL -1:-50)`), which combines with CHANGEDSINCE. With PARTIAL loaded a command takes only one PARTIAL or ALL result option
- **PREVIEW** Adds PREVIEW [RFC8970] capability (the PREVIEW FETCH data item with the LAZY modifier). Previews are generated from the first text/plain or text/html part (text/plain preferred in multipart/alternative, attachments, attached messages and encrypted content are skipped): transfer encoding and charset are decoded, HTML markup and quoted text are removed, whitespace is collapsed and the result is cut to 200 characters. A message in storage can set its own `"preview"` string instead. `PREVIEW (LAZY)` returns NIL until the preview of the message has been generated by a FETCH without LAZY, or comes from storage
- **QUOTA** Adds QUOTA [RFC9208] capability with `GETQUOTA`, `GETQUOTAROOT`, `SETQUOTA` (`QUOTASET`), the `STORAGE`, `MESSAGE` and `MAILBOX` resources and the `DELETED` and `DELETED-STORAGE` STATUS items. INBOX and the personal namespaces share one quota root, other namespaces have none. Configure it with the `quota` server option, eg. `{ "root": "User quota", "STORAGE": 10240, "MESSAGE": 1000, "MAILBOX": 100, "soft": false }` (STORAGE is in units of 1024 octets, a missing resource is not limited). APPEND, COPY and MOVE (from outside the quota root) fail with `NO [OVERQUOTA]` when they would go over a limit, and CREATE or RENAME INBOX when they would go over the MAILBOX limit. With `"soft": true` they succeed with an untagged `NO [OVERQUOTA]` warning instead. `SETQUOTA` changes the limits at runtime
- **REPLACE** Adds REPLACE [RFC8508] capability (REPLACE and UID REPLACE commands). With UIDPLUS, APPENDUID is sent in an untagged OK before the EXPUNGE. With QUOTA only the net usage counts (RFC 8508 section 3.4)
- **SASL-IR** Enables SASL-IR [RFC4959] capability
- **QRESYNC** Adds QRESYNC [RFC7162] capability, also loads CONDSTORE and ENABLE. After `ENABLE QRESYNC`: `SELECT`/`EXAMINE` with `(QRESYNC (uidvalidity modseq [known-uids] [seq-match-data]))` reports `VANISHED (EARLIER)` and the changed flags, `UID FETCH ... (CHANGEDSINCE n VANISHED)` works, and expunges (EXPUNGE, UID EXPUNGE, MOVE, other sessions, IDLE) are reported with `VANISHED` instead of `EXPUNGE`. Expunged UIDs are remembered with their mod-sequence; UIDs missing from the initial storage count as expunged before the server started
- **SAVELIMIT** Adds SAVELIMIT [RFC9738] capability, advertised as `SAVELIMIT=<n>` (server option `messageLimit`, default 1000): only COPY and APPEND (MULTIAPPEND) of more messages fail with `NO [MESSAGELIMIT ...]`. Can not be loaded together with MESSAGELIMIT
- **SAVEDATE** Adds SAVEDATE [RFC8514] capability: the `SAVEDATE` FETCH item and the `SAVEDBEFORE`, `SAVEDON`, `SAVEDSINCE` and `SAVEDATESUPPORTED` SEARCH keys. APPEND, COPY and MOVE set the save date to the current time, messages in storage can set it with a `SAVEDATE` value (a date-time string or a Date) and get the the time the storage was loaded otherwise (the current time, or the `now` option). A mailbox with `"SAVEDATE": false` in storage does not support save dates: FETCH returns NIL and the SEARCH keys use the internal date
- **SEARCHRES** Adds SEARCHRES [RFC5182] capability, also loads ESEARCH: `SEARCH RETURN (SAVE)` stores the result and `$` refers to it in FETCH, STORE, COPY, MOVE, UID EXPUNGE, SEARCH and their UID variants. `$` must be used alone, not combined with numbers like `1,$`
- **SORT** Adds SORT [RFC5256] capability (SORT and UID SORT with all RFC 5256 sort keys). Strings are compared with the i;unicode-casemap collation (RFC 5051), base subjects follow RFC 5256 section 2.1 and sent dates section 2.2. With CONDSTORE, a MODSEQ search key appends the highest mod-sequence (RFC 7162 section 3.1.9). I18NLEVEL=1 is not advertised, as SEARCH matches strings with ASCII case folding only
- **SORT=DISPLAY** Adds SORT=DISPLAY [RFC5957] capability (DISPLAYFROM and DISPLAYTO sort keys), also loads SORT
- **SPECIAL-USE** Enables SPECIAL-USE [RFC6154] capability Mailboxes need to have a "special-use" property (String or Array) that will be used as extra flag for LIST and LSUB responses
- **STARTTLS** Adds STARTTLS command
- **STATUS=SIZE** Adds STATUS=SIZE [RFC8438], the `SIZE` status item (also with LIST-STATUS). The plugin file is `status-size`
- **THREAD=ORDEREDSUBJECT** Adds THREAD=ORDEREDSUBJECT [RFC5256] capability (THREAD and UID THREAD)
- **THREAD=REFERENCES** Adds THREAD=REFERENCES [RFC5256] capability (THREAD and UID THREAD), the full REFERENCES algorithm of RFC 5256 section 3. Load both THREAD plugins to support both algorithms
- **UIDONLY** Adds UIDONLY [RFC9586] capability and loads ENABLE. After `ENABLE UIDONLY`, FETCH, STORE, SEARCH, COPY, MOVE, SORT, THREAD and REPLACE, message numbers in the criteria of UID SEARCH, UID SORT, UID THREAD and the ESEARCH command (MULTISEARCH), and the QRESYNC message sequence match data are refused with `BAD [UIDREQUIRED]` (a synchronizing literal of such a command is refused before it is sent). Every FETCH response becomes a `* <uid> UIDFETCH (...)` response (the `UID` item is only included when UID FETCH asks for it), expunges are reported with `VANISHED`, and SELECT does not send `[UNSEEN n]`. EXISTS and RECENT are not changed. Load UIDPLUS for UID EXPUNGE and COPYUID
- **UIDPLUS** Adds UIDPLUS [RFC4315] capability (APPENDUID, COPYUID and UID EXPUNGE)
- **UNAUTHENTICATE** Adds UNAUTHENTICATE [RFC8437] capability. Returns to the Not Authenticated state and resets the session: the selected mailbox is closed without expunging, ENABLEd extensions and CONDSTORE are turned off, and COMPRESS ends after the tagged OK. TLS stays
- **UNSELECT** Adds UNSELECT [RFC3691] capability
- **UTF8=ACCEPT** Adds UTF8=ACCEPT [RFC9755] capability and loads ENABLE. After `ENABLE UTF8=ACCEPT` mailbox names are UTF-8 in both directions (storage keeps modified UTF-7 names, so `&` is an ordinary character), strings that are valid UTF-8 are sent quoted, and SEARCH strings are UTF-8 without `CHARSET`. UTF8=ONLY, the obsolete `APPEND ... UTF8 (...)` data item of RFC 6855 and downgrading of 8-bit headers for clients that did not enable UTF-8 (RFC 9755 section 8) are not implemented
- **X-GM-EXT-1** Adds [Gmail specific](https://developers.google.com/workspace/gmail/imap/imap-extensions) extensions. `X-GM-MSGID` and `X-GM-THRID` work with FETCH and SEARCH (every message is its own thread unless the storage sets an `X-GM-THRID` value for it; with OBJECTID loaded, the messages of a `THREADID` share the `X-GM-THRID` of the first message of that thread, so both thread ids group the same messages). `X-GM-LABELS` works with FETCH, STORE (`+`, `-`, `.SILENT`) and SEARCH: system labels are atoms that start with `\` (`\Inbox` for INBOX, the special-use attribute for special-use mailboxes), other labels are mailbox names, sent and read in the form the session uses for mailbox names (modified UTF-7, or UTF-8 after `ENABLE UTF8=ACCEPT`) and quoted when they are not atoms. In SEARCH a label that starts with `\` is a system label. Setting a label does not change message behavior, for example the message does not get copied to another mailbox. `X-GM-RAW` supports a subset of the Gmail search syntax: words and `"phrases"` (TEXT), `-term`, `OR`, `( )`, `{ }`, `from:`, `to:`, `cc:`, `bcc:`, `subject:`, `label:`, `in:` (`inbox`, `sent`, `drafts`, `trash`, `spam`, `anywhere` or a label), `is:` (`read`, `unread`, `starred`, `important`), `larger:` and `smaller:` (with `k` or `m`), `after:` and `before:` (`YYYY/MM/DD`) and `rfc822msgid:`. Other Gmail operators (`has:`, `older_than:` ...) are answered with NO
- **XOAUTH2** Gmail XOAUTH2 login. Needs SASL-IR (load the SASL-IR plugin too), Gmail itself does not. Use `"testuser"` as the user name and `"testtoken"` as the access token to log in.

## ACL

ACL matters when users share a mailbox tree (`users[name].store`, see [Accounts](#accounts)). With the ACL plugin, the user that owns the tree has every right on every mailbox, and every other user of the group only gets the rights that the ACL of a mailbox grants to their user name or to `anyone`, minus the negative rights of `-username` and `-anyone` (RFC 4314 section 2). ACLs come from the `acl` property of a mailbox in the storage, or from SETACL:

```json
{
    "INBOX": { "acl": { "otheruser": "lrs", "anyone": "l" } },
    "": { "folders": { "Shared": { "acl": { "otheruser": "lrswikte", "-otheruser": "t" } } } }
}
```

The rights of other users are enforced as RFC 4314 section 4 describes:

- LIST and LSUB leave out mailboxes without `l`. SELECT, EXAMINE and STATUS need `r`, SUBSCRIBE needs `l`
- a mailbox is opened READ-ONLY without any of `i`, `e`, `s`, `w` and `t`, and PERMANENTFLAGS only lists the flags the user can change
- STORE changes only the flags the user has rights for (`s` for `\Seen`, `t` for `\Deleted`, `w` for the others) and answers `NO [NOPERM]` if it could change none of them; a FETCH without `s` does not set `\Seen`
- APPEND and COPY need `i` on the target and keep only the flags the user has rights for. MOVE also needs `t` and `e` on the source (RFC 6851 section 4.2), and so does REPLACE (RFC 8508 section 4.1). APPEND and REPLACE are refused before the message literal is sent, a target the user can not see like a missing one
- EXPUNGE needs `e`, CLOSE without `e` closes the mailbox without expunging
- CREATE needs `k` on the nearest existing parent (so other users can not create top level mailboxes), DELETE needs `x`, RENAME needs `x` on the mailbox and `k` on the new parent
- GETACL, SETACL, DELETEACL and LISTRIGHTS need `a`, MYRIGHTS needs any of `l`, `r`, `i`, `k`, `x`, `a`
- with LIST-STATUS, mailboxes without `r` get no STATUS response and are listed with `\Noselect` (RFC 5819 section 2)
- with METADATA, GETMETADATA and SETMETADATA on a mailbox need `l` and any of `r`, `s`, `w`, `i`, `p` (RFC 5464 section 3.3), and unsolicited METADATA responses only go to sessions with these rights
- with QUOTA, GETQUOTAROOT only lists the MAILBOX resource without `r` on the mailbox, and SETQUOTA needs `a` on every mailbox of the quota root (RFC 9208 section 6)

Missing rights are answered with `NO [NOPERM]`, or with the same error as for a mailbox that does not exist when the user does not have `l` either, so the existence of the mailbox is not disclosed (RFC 4314 section 6). The rights on the selected mailbox are taken when it is selected. A new mailbox inherits the ACL of its parent and DELETE removes the ACL. The obsolete `c` and `d` rights are accepted as `kx` and `et` and are added to ACL and MYRIGHTS responses (RFC 4314 section 2.1.1). The rights of the owner can not be changed.

## Migrating to 6.0

ImapKit 6.0.0 gives every user a mailbox tree of its own. Tests with one user work as before. Tests where several users shared mailboxes put them on one store with `users[name].store`, the `aclOwner` option is replaced by the owner of the store, `server.storage`, `server.folderCache` and `server.subscriptions` moved to `server.getStore(user)` (or `server.store`), and with several accounts the control and REST APIs need the account (`control.account(user)`, `/v1/accounts/{user}/...`). Node.js 22 is the minimum, the `imapkit/lib/*` deep imports other than `lib/corpus`, `lib/maildir`, `lib/mock-client` and `lib/users-file` are gone, and `xoauth2.sessionTimeout` is refused. See [Migrating to 6.0](https://imapkit.com/docs/reference/migrating-to-6).

## Migrating from 4.x

ImapKit 5.0.0 has two breaking changes:

- SMTP (`--smtpPort`, the `smtp` option) needs the `smtp-server` package, it is an optional peer dependency now: `npm install smtp-server`.
- The XTOYBIRD plugin was removed, the IMAP port carries IMAP traffic only. Loading `XTOYBIRD` throws an error that points here.

The XTOYBIRD commands map to the [control API](#control-api):

| XTOYBIRD command                     | Control API                                                                                  |
| ------------------------------------ | -------------------------------------------------------------------------------------------- |
| `XTOYBIRD STORAGE`                   | `server.control.snapshot()`                                                                  |
| `XTOYBIRD SERVER`                    | `server.control.listMailboxes()`, `server.control.listUsers()`                               |
| `XTOYBIRD CONNECTION`                | `server.control.sessions()`                                                                  |
| `XTOYBIRD USERADD "user" "password"` | `server.control.addUser('user', { password })`, or `updateUser()` for an existing user       |
| `XTOYBIRD USERDEL "user"`            | `server.control.deleteUser('user')`                                                          |
| `XTOYBIRD SHUTDOWN`                  | `await server.control.shutdown()`, stops accepting connections and waits for the last client |

## CONDSTORE support

- All messages have MODSEQ value
- CONDSTORE can be ENABLEd
- SELECT/EXAMINE show HIGHESTMODSEQ
- SELECT/EXAMINE support (CONDSTORE) option
- Updating flags increments MODSEQ value
- FETCH (MODSEQ) works
- FETCH (CHANGEDSINCE modseq) works
- STORE (UNCHANGEDSINCE modseq) works, messages changed since then are reported with `[MODIFIED ...]`
- SEARCH MODSEQ works, the entry name and type are checked but ignored since MODSEQ is not stored per flag
- Flag changes made by other sessions include MODSEQ once CONDSTORE is enabled
- SELECT/EXAMINE send `* OK [CLOSED]` when they close the selected mailbox

# Known issues

- **anonymous namespaces** are not supported
- **LIST** does not insert a hierarchy delimiter between a reference without one and the mailbox name (RFC 2683 section 3.4.9 recommends it), the two are concatenated as RFC 9051 section 6.3.9 describes, like Dovecot does. A pattern that starts with the `#` break out character ignores the reference
- **CHARSET** values other than US-ASCII and UTF-8 are not supported

# Running tests

The source is TypeScript in `src/`, `npm run build` compiles it into `dist/esm` (ES modules) and `dist/cjs` (CommonJS). Tests use the built-in Node.js test runner (TypeScript test files run through [tsx](https://tsx.is/)), linting uses ESLint and the TypeScript compiler, and formatting uses Prettier.

    npm install
    npm test                                       # lint, type check, build and all tests
    npm run test:unit                              # tests only
    npm run test:coverage                          # tests with coverage (Node.js 22.8 or newer)
    npm run test:bun                               # tests under Bun
    npm run test:deno                              # tests under Deno
    node --import tsx --test test/fetch.test.ts    # a single test file
    npm run format                                 # apply Prettier formatting

`compare/` holds a development tool that replays the same IMAP commands against ImapKit and a Dovecot server running in Docker and shows where the responses differ (`npm run dovecot:start`, then `npm run compare -- compare/scenarios/fetch.txt`). See [CLAUDE.md](CLAUDE.md#comparing-with-dovecot) for details.

## Example storage

The `storage` option (or `--storage=<path>` for the command) describes the mailbox tree. The keys are namespaces.

### Cyrus

storage.json:

```json
{
    "INBOX": {},
    "INBOX.": {},
    "user.": {
        "type": "user"
    },
    "": {
        "type": "shared"
    }
}
```

### Gmail

storage.json:

```json
{
    "INBOX": {},
    "": {
        "separator": "/",
        "folders": {
            "[Gmail]": {
                "flags": ["\\Noselect"],
                "folders": {
                    "All Mail": {
                        "special-use": "\\All"
                    },
                    "Drafts": {
                        "special-use": "\\Drafts"
                    },
                    "Important": {
                        "special-use": "\\Important"
                    },
                    "Sent Mail": {
                        "special-use": "\\Sent"
                    },
                    "Spam": {
                        "special-use": "\\Junk"
                    },
                    "Starred": {
                        "special-use": "\\Flagged"
                    },
                    "Trash": {
                        "special-use": "\\Trash"
                    }
                }
            }
        }
    }
}
```

## Use ImapKit for testing your client

Creating your tests in Node.js is a piece of cake, you do not even need to run the `imapkit` command. Here is a sample test using the built-in [Node.js test runner](https://nodejs.org/api/test.html).

```javascript
import { describe, it, beforeEach, afterEach } from 'node:test';
import imapkit from 'imapkit';
import myIMAPClient from '../my-imap-client.js';

describe('IMAP tests', () => {
    let server;

    // Executed before every test, creates a new blank IMAP server
    // on a random free port
    beforeEach(async () => {
        server = imapkit();
        await server.start(0);
    });

    // Executed after every test, closes the IMAP server created for the test
    afterEach(() => server.stop());

    // A new IMAP client is instantiated that tries to connect to the
    // IMAP server. If the client is connected the test is considered as passed.
    it('Connect to the server', (t, done) => {
        const client = myIMAPClient.connect('localhost', server.address().port);
        client.on('ready', () => {
            client.disconnect();
            done();
        });
    });
});
```

## Control API

`server.control` changes and inspects the server from your test, without an IMAP session. Every change reaches the connected sessions the way a change by another session would: a selected session gets `EXISTS` (and `RECENT` in IMAP4rev1) for a new message, `EXPUNGE` (or `VANISHED` after `ENABLE QRESYNC`) for a removed one, an unsolicited `FETCH` with the UID and the new flags (with `MODSEQ` after `ENABLE CONDSTORE`), and `BYE` when its mailbox is deleted. NOTIFY and CONTEXT=SEARCH sessions get their updates too. ACL does not apply to the control API, but every argument is checked.

```javascript
const server = imapkit({ plugins: ['IDLE', 'CONDSTORE'] });
const port = await server.start(); // a free port, server.start(1143, '127.0.0.1') for a fixed one

const { uid } = server.control.addMessage('INBOX', { raw: 'Subject: hello\r\n\r\nHi!\r\n', flags: ['\\Seen'] });
server.control.setFlags('INBOX', [uid], ['\\Flagged'], 'add');
server.control.expungeMessages('INBOX', [uid]);

await server.stop();
```

Mailboxes are addressed by their storage name (modified UTF-7, the name a client uses in LIST), messages by mailbox and UID. The methods return plain data and throw an `ImapKitError` (exported by the package) whose `code` is `NONEXISTENT`, `ALREADYEXISTS`, `INVALID`, or the RFC 5530 code of a failed mailbox operation (`CANNOT`, `HASCHILDREN` ...).

| Method                                                                                                               | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `snapshot()`                                                                                                         | The storage as JSON in the shape of the `storage` option, `imapkit({ storage: server.control.snapshot() })` starts from the same state                                                                                                                                                                                                                                                                                                                                                  |
| `listMailboxes()`, `getMailbox(path)`                                                                                | Mailboxes with `path`, `delimiter`, `flags`, `selectable`, `subscribed`, `messages`, `unseen`, `uidnext`, `uidvalidity`, `permanentFlags` (and `highestModseq` with CONDSTORE)                                                                                                                                                                                                                                                                                                          |
| `listMessages(path, { uids, raw })`, `getMessage(path, uid, { raw, structure })`                                     | Messages with `uid`, `flags`, `internaldate`, `size` (and `modseq` with CONDSTORE), the source as a Buffer in `raw`, with `structure` the BODYSTRUCTURE and the tree of the parts with their section numbers                                                                                                                                                                                                                                                                            |
| `sessions()`                                                                                                         | Connected sessions: `session` number, `user`, `state`, selected `mailbox`, `readOnly`, `enabled`, `secure`, `compressed`, `remoteAddress`                                                                                                                                                                                                                                                                                                                                               |
| `addMessage(path, { raw, flags, internaldate }, { checks })`                                                         | Adds a message like a delivery, returns `{ uid, uidvalidity }`. A string `raw` is encoded as UTF-8. `checks: true` refuses the message like APPEND would (QUOTA `OVERQUOTA`, APPENDLIMIT `TOOBIG`)                                                                                                                                                                                                                                                                                      |
| `setFlags(path, uids, flags, mode)`                                                                                  | `mode` is `set` (default), `add` or `remove`                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `expungeMessages(path, uids)`                                                                                        | Removes messages                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `copyMessages(path, uids, target)`, `moveMessages(...)`                                                              | Returns `{ uidvalidity, uids: [{ uid, targetUid }] }`                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `replaceMessage(path, uid, { raw, flags, internaldate })`                                                            | Adds the new message and expunges the old one. The content of a UID never changes (RFC 9051 section 2.3.1.1), so the new message gets a new UID                                                                                                                                                                                                                                                                                                                                         |
| `createMailbox(path, { subscribed })`, `deleteMailbox(path)`, `renameMailbox(path, newPath)`                         | Like CREATE, DELETE and RENAME                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `resetUidValidity(path, { uidvalidity, uids, offset, seed })`                                                        | Gives the mailbox a new, greater UIDVALIDITY. `uids` is `keep` (default), `renumber` (1 to n), `shuffle` (1 to n in a random order, repeatable with `seed`, so an old UID points to another message) or `offset` (every UID moves above the old UIDNEXT, plus `offset`, so old UIDs find nothing). A UID must not change during a session (RFC 9051 section 2.3.1.1), so sessions that have the mailbox selected get `BYE`. Returns `{ uidvalidity, uidnext, uids: [{ uid, newUid }] }` |
| `subscribe(path)`, `unsubscribe(path)`                                                                               | Return true if the subscription changed                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `account(user)`, `listAccounts()`, `stats({ accounts })`, `accountStats(user)`                                       | The control API of one account (needed for mailbox and message operations when there are several), the accounts, and the load test counters, see [Accounts](#accounts)                                                                                                                                                                                                                                                                                                                  |
| `listUsers()`, `addUser(name, { password, xoauth2, store, storage })`, `updateUser(name, {...})`, `deleteUser(name)` | `xoauth2` is `{ accessToken }` (access tokens do not expire), `storage` gives a new user its first mailboxes (the shape of the `storage` option). Deleting a user disconnects its sessions, `{ disconnect: false }` keeps them. No credentials in `listUsers()`                                                                                                                                                                                                                         |
| `deleteUsers(names)`, `renameUser(name, newName)`                                                                    | Delete many users in one pass, returns `{ deleted, sessions }`; rename a user with its store and group, returns `{ name, sessions }`. Both disconnect the sessions of the users, `{ disconnect: false }` keeps them                                                                                                                                                                                                                                                                     |
| `disconnect(session or { user }, { text, reset })`                                                                   | Disconnects sessions with an untagged `BYE`, or resets the TCP connection                                                                                                                                                                                                                                                                                                                                                                                                               |
| `inject(session, data)`                                                                                              | Writes bytes to a session as they are, e.g. `* OK [ALERT] ...` between commands                                                                                                                                                                                                                                                                                                                                                                                                         |
| `reset()`                                                                                                            | Restores the mailboxes and users of the server options and disconnects every session with `BYE`, so a long running server can be reused between tests. It clears the request journal; script rules and scripted SMTP replies stay, with their `hits` counts                                                                                                                                                                                                                             |
| `shutdown({ graceful })`                                                                                             | Stops accepting connections and resolves once the last client is gone, `graceful: false` closes the sessions                                                                                                                                                                                                                                                                                                                                                                            |

Plugins add operations for their own data, they exist only when the plugin is loaded:

| Plugin                    | Methods                                                                                                                                                                                               |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ACL                       | `getAcl(path)`, `setAcl(path, identifier, rights)` (`+rights` adds, `-rights` removes, empty rights remove the identifier), `deleteAcl(path, identifier)`, ACLs are `{ identifier: rights }`          |
| QUOTA                     | `getQuota()` (`{ root, limits, usage }`, STORAGE in units of 1024 octets), `setQuota({ STORAGE, MESSAGE, MAILBOX })` replaces the limits                                                              |
| METADATA, METADATA-SERVER | `getMetadata(path)`, `setMetadata(path, { entry: value })` (`""` is the server, null removes an entry, also the read-only `/shared/admin`). Sessions after `ENABLE METADATA` get unsolicited METADATA |
| SPECIAL-USE               | `setSpecialUse(path, ['\\Sent'])` (RFC 6154 attributes and `\Important`), `getMailbox()` has `specialUse`                                                                                             |
| OBJECTID                  | `getMailbox()` has `mailboxId`, `getMessage()` and `listMessages()` have `emailId` and `threadId`                                                                                                     |

A plugin of your own adds operations with `server.control.register(name, fn, routes)`, the routes go to the REST API.

`server.start(port, host)` resolves with the port, `server.stop()` closes the server and every session. `listen()` and `close()` still work, but are deprecated since 6.0 and will be removed in a later major release. With the `smtp` option (`imapkit({ smtp: { port, host } })`) `start()` also starts an SMTP server that appends every message it receives to INBOX, `server.smtpServer` is that server. It needs the optional `smtp-server` package (`npm install smtp-server`), `start()` rejects with an error that says so when it is missing. With the `tls` option (`imapkit({ tls: { port, host } })`) `start()` also listens for implicit TLS connections, next to the plaintext port, so one server answers on 143 and 993 alike; `server.tlsServer` is that listener.

### Events

Tests can wait for events instead of polling:

- `session`: `{ type, session }`, `type` is `open`, `login`, `select` (also when the same mailbox is selected again), `unselect` (CLOSE, UNSELECT, a failed SELECT, BYE), `logout` (UNAUTHENTICATE), `waiting` (a command waits for client input, with `command`, e.g. `IDLE` after its continuation) or `close`, `session` is the session as `sessions()` describes it.
- `command`: `{ session, tag, command, status, user }` when the tagged response of a command goes out, `status` is `OK`, `NO` or `BAD`. A line that is refused before it runs (it does not parse, or it is pipelined ambiguously) and a command that a script rule answers have no `command` event.
- `mailbox`: `{ type, path, oldPath, mailbox, origin, account }` for CREATE, DELETE, RENAME, SUBSCRIBE and UNSUBSCRIBE, `origin` is null for the control API, `account` is the user whose mailbox tree changed (the `mailbox` objects of all events have it as `mailbox.store.user`).
- `append`: `(mailbox, messages, origin)` when a message is added, by APPEND, COPY, MOVE, REPLACE, SMTP or the control API, before the sessions are told.
- `expunge`: `(mailbox, messages, origin)` before the sessions are told, and `flags`: `(mailbox, messages, origin)` for flag changes of the control API.
- `acl`: `(mailbox, previousAcl)` when the ACL of a mailbox changes (ACL plugin), `script`: `{ rule, event, session, tag, command }` when a script rule fires, `reset`: after `control.reset()`.
- `trace`: `{ session, direction, data }` for the protocol traffic of a session, `direction` is `in` or `out` and `data` a Buffer. It is the IMAP layer above TLS and COMPRESS, so a log shows plaintext commands and responses. Nothing is traced while no one listens.

```javascript
const idling = new Promise(resolve => server.on('session', event => event.type === 'waiting' && event.command === 'IDLE' && resolve(event)));
// ... let the client start IDLE ...
await idling;
server.control.addMessage('INBOX', { raw: message }); // the idling client gets * n EXISTS right away
```

## Request journal

With the `journal` option (`imapkit({ journal: true })`, `--journal`), the server records what clients asked of it, in order: every IMAP command with its parsed arguments and the status of its tagged response, and every message the SMTP listener accepted with its envelope. A test reads it to check what a client sent (how a search became SEARCH keys, which flags a STORE set, the message a client composed) rather than only what the mailboxes hold afterwards.

```javascript
const server = imapkit({ journal: true, smtp: { port: 0 } });
// ... run the client ...
server.control.journal({ type: 'imap', user: 'testuser' });
// [{ seq: 1, type: 'imap', at, session: 1, user: null, tag: 'A1', command: 'LOGIN', args: [{ type: 'ATOM', value: 'testuser' }, '[redacted]'], status: 'OK' }, ...]
server.control.journal({ type: 'smtp' });
// [{ seq: 9, type: 'smtp', at, user, mailFrom: 'ann@example.com', rcptTo: ['bob@example.com'], size: 120, message: '<base64>' }]
```

- `journal({ type, user, since })` filters by `imap` or `smtp`, by the user the session was logged in as (`null` before login), and by sequence number (`since`: only entries after one already read). `clearJournal()` forgets the entries, `control.reset()` does too, and sequence numbers are never reused.
- Over REST: `GET /v1/journal?type=imap&user=alice&since=12` and `DELETE /v1/journal`.
- The password of LOGIN and the responses of AUTHENTICATE are recorded as `"[redacted]"`. Strings longer than 4096 characters (an APPEND literal) are cut, with a note of their length, and an SMTP message is kept up to 1 MiB (`journal: { maxMessage }`), with `truncated` set when it was longer.
- What is journaled: every IMAP command the parser accepted (a line answered `BAD` for its syntax is not), and every SMTP transaction that reached DATA, with the recipients a [scripted reply](#scripted-smtp-replies) refused in `rejected`. A command a [script rule](#scripted-faults) answers on its own is not journaled; one it passes on is, when it runs.
- The newest 10,000 entries are kept (`journal: { max }`, `--journal-max`).

## Change log

With the `changeLog` option (`imapkit({ changeLog: true, plugins: ['OBJECTID'] })`), every account keeps one ordered log of the changes to its messages and mailboxes, whatever made them: IMAP commands, the SMTP listener, the control API. A message is known by its `EMAILID` (the OBJECTID plugin), which COPY and MOVE keep, so the mailboxes that hold an `EMAILID` are the labels of that message. An API that reports changes since a point, like a Gmail history id or a Graph delta token, reads them here and cannot drift from what IMAP shows.

```javascript
const server = imapkit({ changeLog: true, plugins: ['OBJECTID', 'MOVE'] });
// ... a client appends, copies, flags and moves messages ...
server.control.changes(0);
// { current: 6, changes: [{ id: 1, type: 'added', at, path: 'INBOX', uid: 1, emailId: 'M1', threadId: 'T1', flags: ['\\Seen'] }, ...] }
server.control.changes(4); // only the changes after id 4
server.control.locateEmail('M1');
// [{ path: 'Archive', uid: 1, flags: ['\\Seen'], threadId: 'T1' }, { path: 'INBOX', uid: 1, ... }]
```

- Entry types are `added`, `removed` and `flags` for messages (with `uid`, `emailId`, `threadId`, and the flags after the change) and `mailboxCreated`, `mailboxDeleted` and `mailboxRenamed` for mailboxes (a rename has `oldPath`). A MOVE is a `removed` and an `added` with the same `emailId`.
- Each account keeps the newest 10,000 entries (`changeLog: { max }`). `changes` is `null` when entries after the requested id were dropped, or for an id the log never gave: the client has to read the mailboxes again, the way Gmail answers 404 for a history id that is too old.
- Over REST: `GET /v1/changes?since=<id>` and `GET /v1/emails/{emailId}`, and per account under `/v1/accounts/{user}/`. Without the option both answer 400.

## Gmail API

With `oauth: { google: true }`, the HTTP server of the OAuth provider also answers as Google: its OAuth paths (`/o/oauth2/v2/auth`, `/token`, `/revoke`, `/oauth2/v2/userinfo`), its Gmail scopes, and the Gmail API under `/gmail/v1/` and `/upload/gmail/v1/`. A client pointed at that origin instead of `https://gmail.googleapis.com` and `https://oauth2.googleapis.com` signs in and uses the Gmail API against the same mailboxes IMAP shows. The option loads the OBJECTID plugin and turns the [change log](#change-log) on.

```javascript
const server = imapkit({
    oauth: { google: true, consent: 'approve', clients: { myapp: { secret: 's3cret', redirectUris: ['http://127.0.0.1/cb'] } } },
    users: { 'alice@example.com': { password: 'pw' } },
    storage: {
        INBOX: {},
        '': {
            folders: {
                '[Gmail]': {
                    flags: ['\\Noselect'],
                    folders: { 'All Mail': { 'special-use': '\\All' }, Sent: { 'special-use': '\\Sent' }, Trash: { 'special-use': '\\Trash' } }
                }
            }
        }
    }
});
```

- A Gmail message is one `EMAILID`: the mailboxes that hold it are its labels. INBOX is `INBOX`, a special-use mailbox is the system label of its use (`\Sent` SENT, `\Drafts` DRAFT, `\Trash` TRASH, `\Junk` SPAM, `\Important` IMPORTANT), `\All` is All Mail and no label, any other mailbox is a user label (`Label_1` ...). `UNREAD` is a message without `\Seen`, `STARRED` one with `\Flagged`.
- Adding a label copies the message into that mailbox, removing one expunges the copy there; a message whose last label is removed stays in All Mail. A send stores the message under SENT, and in the INBOX of every recipient that is a user of the server (also the sender's own).
- `users.history` comes from the change log: a new message is `messagesAdded`, a copy into another mailbox `labelsAdded`, the last copy gone `messagesDeleted`, a `\Seen` or `\Flagged` change `labelsAdded` / `labelsRemoved` of UNREAD or STARRED. A `startHistoryId` older than the log answers 404, as Gmail does.
- Routes: profile, labels (list, get, create, update, delete), messages (list with `labelIds`, `q` and paging, get in the minimal, metadata, full and raw formats, insert, import, send, modify, batchModify, trash, untrash, delete, batchDelete, attachments), threads (list, get), history, drafts (list, send), watch and stop, settings/sendAs and settings/language. The `q` operators are `from:`, `to:`, `cc:`, `bcc:`, `subject:`, `rfc822msgid:`, `after:`, `before:`, `larger:`, `smaller:`, `is:`, `label:`, `in:` and bare words; any other is a 400, so a client never believes a search narrowed a listing when it did not.
- Each scope allows what Google documents for it: `https://mail.google.com/` everything, `gmail.modify` all but permanent deletion, `gmail.readonly` every read, `gmail.metadata` reads without message content or search, `gmail.send` and `gmail.compose` sending (compose also drafts), `gmail.insert` adding messages, `gmail.labels` the labels.
- Not like Gmail yet: trash moves a message to Trash without remembering its user labels (untrash puts it in All Mail), and page tokens are offsets, so a message deleted between two pages moves the next page by one. Errors have Google's shape (`{ error: { code, message, errors, status } }`).

### Cloud Pub/Sub and service accounts

With `oauth.google`, the same server also answers as Cloud Pub/Sub under `/v1/projects/{project}/`: topics (create, get, delete, `getIamPolicy`, `setIamPolicy`, `publish`) and pull subscriptions (create, get, patch, delete, `pull`, `acknowledge`), for a token with the `pubsub` or `cloud-platform` scope. `users.watch` needs a topic whose policy grants `serviceAccount:gmail-api-push@system.gserviceaccount.com` the `roles/pubsub.publisher` role, as on Google, and then publishes `{ emailAddress, historyId }` there for every change of the account. A pull with `returnImmediately: false` is held until a message arrives or `oauth.pubsubPullWait` milliseconds pass (20,000 by default); an unacknowledged message comes again after its ack deadline.

`oauth.serviceAccounts` maps service account emails to their public keys in PEM for the JWT bearer grant (RFC 7523, Google's service account flow): an RS256 assertion from the account, for this token endpoint or `https://oauth2.googleapis.com/token`, gets an access token of the account itself, or of the user its `sub` names (domain-wide delegation). The account's own token reads no mailbox.

## Microsoft Graph mail

With `oauth: { microsoft: true }`, the HTTP server of the OAuth provider also answers as Entra ID and Microsoft Graph: the sign-in paths of any tenant (`/{tenant}/oauth2/v2.0/authorize` and `/token`), the Graph mail scopes (`Mail.Read`, `Mail.ReadWrite`, `Mail.ReadBasic`, `Mail.Send`, `User.Read` ..., short or with the `https://graph.microsoft.com/` prefix), and Graph mail under `/v1.0/me/` and `/v1.0/users/{the token's user}/`. Both options can be on at once.

- Mailboxes are mail folders. Well-known names resolve to INBOX and the special-use mailboxes (`inbox`, `sentitems` \\Sent, `deleteditems` \\Trash, `drafts`, `junkemail` \\Junk, `archive`). A folder id stays with its mailbox through a rename (whatever renamed it) and is never given to another mailbox. A message id names the folder, the UIDVALIDITY and the UID, so a move gives a message a new id, as on Graph without immutable ids.
- Routes: the user, mailFolders (list, get, childFolders, delta, create, rename, move, delete), messages of a folder or of every folder (`$filter`, `$search`, `$select`, `$top`, `$skip`, `$orderby` by receivedDateTime, `$count`, `$expand=attachments`, the `Prefer: outlook.body-content-type` header), a message (get, `$value`, update `isRead` / `flag` / `categories`, move, copy, delete to Deleted Items, permanentDelete), attachments (get, `$value`). Categories are the IMAP keywords of a message.
- `$filter` takes comparisons (eq, ne, gt, ge, lt, le), `contains()`, `categories/any(c:c eq '...')`, and, or, not and parentheses; an unknown property is a 400. Paging links name `https://graph.microsoft.com`.
- Sending: `sendMail` takes raw MIME (base64 in a `text/plain` body) or a message resource; `POST messages` creates a draft in Drafts and `messages/{id}/send` sends it; a message posted to a folder is stored there with the read and unsent flags and the delivery time of its MAPI properties (`Integer 0x0E07`, `SystemTime 0x0E06`). A sent message lands in Sent Items, and in the INBOX of every recipient that is a user of the server, without its Bcc header. `Mail.Send` is needed to send.
- `$batch` takes up to 20 requests and answers each on its own. `Mail.ReadBasic` reads messages without their body, preview, MIME source or attachments.
- Change notifications: `POST /v1.0/subscriptions` for `me/messages` or one folder's messages validates the notification URL (and the lifecycle URL) the way Graph does, posting `?validationToken=` and expecting it back within 10 seconds, then posts `created`, `updated` (flags) and `deleted` notifications with the subscription's `clientState` for every change, whatever made it. A subscription expires at most 4230 minutes ahead and is renewed with PATCH; a receiver that fails is not retried (`failures` counts it).

## Google Calendar, People and Tasks

With `oauth: { google: true }`, the provider also serves Google Calendar (`/calendar/v3/`), the People API contacts (`/v1/people`, `/v1/contactGroups`) and Google Tasks (`/tasks/v1/`) over the same calendars, contacts and tasks Microsoft Graph shows (`src/pim/store.ts`), so an item made through one is the item through the other. Scopes: `calendar`, `calendar.readonly`, `calendar.events`, `calendar.events.readonly` (calendars themselves need `calendar`), `contacts`, `contacts.readonly`, `tasks`, `tasks.readonly`, each under `https://www.googleapis.com/auth/`.

- Calendar: the calendar list (`primary` is the account itself), calendars with a description and time zone, events with an id the client chooses (a second create with it answers 409), all-day events by date, times in the event's zone with its offset, RSVP through the account's own attendee entry, `iCalUID` lookup, `freeBusy` for the users of the server, and push channels (`events/watch`, `channels/stop`; recorded, not delivered). A series is its iCalendar recurrence lines; `singleEvents=true` expands it into instances (`<series>_<YYYYMMDDTHHMMSSZ>`), changing an instance makes an exception (`recurringEventId`) and deleting one adds an EXDATE. A list gives `nextSyncToken` on its last page; with `syncToken` it lists what changed after it, a deleted event as `status: cancelled`, and an expired token answers 410 `fullSyncRequired`.
- People: a contact lives in one address book (Google's `myContacts` is the default one) and carries the other groups as labels, so a group's members are the contacts filed in it and the ones labelled with it; deleting a group keeps its contacts unless `deleteContacts=true`. Every person field EmailEngine-style clients read is kept (names, nicknames, email addresses, phone numbers, addresses, organizations, birthdays with or without a year, biographies, URLs, memberships, client data); `personFields` is required. `updateContact` names its fields and needs the current etag. `people/me/connections` with `requestSyncToken` gives a sync token, a deleted contact comes back with `metadata.deleted`, and an expired token is 400 `FAILED_PRECONDITION`. `batchGet`, `searchContacts` (by the start of a name or address) and photos (`updateContactPhoto`, `deleteContactPhoto`; a photo is served at a URL of its own on this server, as Google serves them) are there too.
- Tasks: task lists (`@default`) and tasks, open or completed, with a due date (Google keeps no due time). There is no sync token: `updatedMin` lists what changed since a time, and with `showDeleted=true` a task deleted since then comes back with `deleted: true`.

## Microsoft Graph calendars, contacts and To Do

With `oauth: { microsoft: true }`, Graph also serves the account's calendars, contacts and tasks, kept per account beside its mail (`src/pim/store.ts`), authorized by their own scopes: `Calendars.Read`, `Calendars.ReadWrite`, `Contacts.Read`, `Contacts.ReadWrite`, `Tasks.Read`, `Tasks.ReadWrite` (a Mail scope reaches none of them, and they reach no mail).

- Calendars: list, create, rename, delete (not the default one), `/me/calendar` for the default. Events: create (with `transactionId`, so a retried create answers the first event), get, update, delete, `cancel` (organizer only), `accept`, `tentativelyAccept` and `decline` (attendee only), `/me/events?$filter=iCalUId eq '...'` with `$expand=calendar($select=id)`, and `/me/calendar/getSchedule` for the users of the server (another user's busy times without subjects).
- `calendarView` lists a window (`startDateTime`, `endDateTime`) with series expanded into occurrences (daily, weekly, absolute and relative monthly and yearly patterns, ended by a date, a count or not at all). A series is stored as iCalendar recurrence lines (`RRULE`, `EXDATE`, `src/pim/recurrence.ts`), the form the other protocols of the store read, and shown to Graph as the pattern it converts to. `calendarView/delta` gives every event of the window, then what changed after the delta link, an event moved out of the window as `@removed`.
- Times are written in UTC (`2024-03-01T08:00:00.0000000`, `UTC`) and read in any IANA zone; an event keeps its zone as `originalStartTimeZone`. Extended properties are stored and returned with `$expand=singleValueExtendedProperties($filter=id eq '...')`.
- Contacts: folders (the root by its name `contacts`, folders under it listed by `/me/contactFolders`), contacts of a folder (create, get, update, delete), `/me/contacts?$filter=startswith(displayName,'...') or ...`, `photo/$value` (get and put), and `contacts/delta`. To Do: lists (the default one is `defaultList`), tasks (completing one sets `completedDateTime`) and `tasks/delta`.
- Delta and paging follow `Prefer: odata.maxpagesize`; a delta token past the account's change log answers 410 `SyncStateNotFound`. Calendars, contacts and To Do work inside `$batch` too.
- A test changes this data as the provider (another device of the user) through the control API, `pimCollections(kind)`, `pimCreateCollection(kind, name)`, `pimItems(collection)`, `pimCreateItem(collection, data)`, `pimUpdateItem(id, data)` and `pimDeleteItem(id)`, or the REST routes under `/v1/pim/` (also under `/v1/accounts/{user}/pim/`); the client then finds the change through delta.

## CalDAV and CardDAV

With `dav: {}` (`--dav-port=<port>`, `dav: { port, host, secure }`), `server.start()` also starts a CalDAV (RFC 4791) and CardDAV (RFC 6352) server over the same calendars, task lists and address books the Microsoft Graph and Google views show (`src/pim/store.ts`), at `server.davUrl`. An event PUT over CalDAV is an event in Graph and Google Calendar, and one made there is a resource here.

- Logins are HTTP Basic with a user's password, asked for with a 401 first (`WWW-Authenticate: Basic`), the way EmailEngine's client expects. Every path names its user (`/dav/principals/<user>/`, `/dav/calendars/<user>/`, `/dav/addressbooks/<user>/`), and a user reaches only its own. `/.well-known/caldav` and `/.well-known/carddav` redirect to `/dav/`, whose PROPFIND names the principal; the principal gives the homes and `calendar-user-address-set`. Bound to a loopback address, it answers only loopback host names.
- Collections: PROPFIND (Depth 0 and 1; `resourcetype`, `displayname`, `getetag`, `getctag`, `sync-token`, `supported-calendar-component-set`, `current-user-privilege-set`, `supported-report-set` and the rest), MKCALENDAR (a VTODO component set makes a task list), extended MKCOL for address books, PROPPATCH of the name, description and color (all or nothing), DELETE (not the default ones).
- Resources: GET, HEAD, PUT with `If-None-Match: *` and `If-Match` (412 on a mismatch, 403 `no-uid-conflict` for a UID already in the collection), DELETE. A resource is served back exactly as the client wrote it until another view changes the item; then it is written from the store's fields (times in the event's zone with a VTIMEZONE built from what Intl knows of it, vCard 3.0). Overrides (`RECURRENCE-ID`) are exceptions of the series in the store, as Google's changed instances are.
- REPORT: calendar-query (comp-filter VEVENT or VTODO, a time-range with series expanded, prop-filter text-match such as a UID, `calendar-data` with `expand`: every instance in the window a VEVENT of its own, in UTC), calendar-multiget, addressbook-query (prop-filter with `match-type`, `anyof` or `allof`, `limit`), addressbook-multiget, and sync-collection (RFC 6578: a token of the collection's change log, a deleted resource as 404 under the name the client gave it, 403 `valid-sync-token` for a token the collection did not give). Time ranges lie between 1900 and 2200.
- A series repeats on the wall clock of its event's zone (in every view, Graph and Google included), so a 09:00 meeting stays at 09:00 across a daylight saving change.
- Scheduling on the server (RFC 6638, `calendar-auto-schedule`): when the organizer writes or deletes an event, every attendee that is a user of this server gets the invitation, update or cancellation in its calendar and an iTIP message in its scheduling inbox (`/dav/calendars/<user>/inbox/`, the principal's `schedule-inbox-URL`); an attendee's change of `PARTSTAT` (or deleting its copy, which declines) updates the organizer's copy and sends a REPLY, unless the request carries `Schedule-Reply: F`. `SCHEDULE-AGENT=CLIENT` leaves an attendee to the client. A POST of a VFREEBUSY request to the outbox answers the busy times of the server's users. Addresses that are not users here get nothing (no iMIP email), and the Graph and Google views do not schedule.
- Managed attachments (RFC 8607, `calendar-managed-attachments`): POST `?action=attachment-add`, `attachment-update` or `attachment-remove` (with `managed-id`) on an event or task; the file is kept in the owner's store (8 MB each, 20 per resource, 64 MB per user) and readable at the URL of its `ATTACH;MANAGED-ID` property with any login of the server. `rid` is not supported: a file is attached to every instance.
- Not there: `limit-recurrence-set`, partial `calendar-data` (`comp`, `prop`), and ACLs beyond the account's own full access.

## Scripted SMTP replies

The SMTP listener accepts every message unless a rule says otherwise. Rules (the `smtpScript` option, `--smtp-script=<file>`, `server.smtpScript.add()` or `POST /v1/smtp/rules`) make it refuse a connection, a login, a sender, a recipient or a message with a chosen reply code, to test how a client handles greylisting, rejections and a server that hangs up:

```javascript
const server = imapkit({
    smtp: { port: 0 },
    smtpScript: [
        // the first two attempts for this recipient are greylisted, then it is accepted
        { stage: 'rcpt', match: 'greylisted@', code: 451, message: 'Greylisted, try again', times: 2 },
        // every message of bob is refused after DATA, and not delivered
        { stage: 'data', user: 'bob', code: 554 },
        // the next connection is closed right away
        { stage: 'connect', code: 421, times: 1 }
    ]
});
```

| Field     | Meaning                                                                                                  |
| --------- | -------------------------------------------------------------------------------------------------------- |
| `stage`   | `connect`, `auth`, `mail` (MAIL FROM), `rcpt` (each RCPT TO) or `data` (after the message)               |
| `match`   | for `mail` and `rcpt`: a part of the address, letter case ignored. Every address without it              |
| `user`    | the user the client logged in as: a name, a pattern with `*` and `?`, or a list. Every client without it |
| `code`    | the reply code, 400 to 599. `421` also closes the connection                                             |
| `message` | the reply text, a default per code class without it                                                      |
| `times`   | how many times the rule applies, every time without it                                                   |

The first rule that matches answers. `GET /v1/smtp/rules` lists the rules with their `hits` (a rule with `times` stays listed once used up), `DELETE /v1/smtp/rules/{id}` and `DELETE /v1/smtp/rules` remove them. `control.reset()` keeps them. With the [request journal](#request-journal), every message received is recorded with its `reply`: `250`, or the code of the rule that refused it.

## REST API

The REST API is the control API over HTTP, for test suites in any language. It is off unless the `rest` option (`imapkit({ rest: { port, host, token } })` with `server.start()`) or `--rest-port` turns it on:

```bash
imapkit -p 1143 --rest-port=8143
curl -X POST http://127.0.0.1:8143/v1/mailboxes/INBOX/messages \
     -H 'Content-Type: application/json' \
     -d '{"raw": "Subject: hello\r\n\r\nHi!\r\n", "flags": ["\\Seen"]}'
```

Every route about mailboxes, messages and the data of an account is also under `/v1/accounts/{user}` (`/v1/accounts/alice/mailboxes`), which a server with several accounts needs: there the routes without the prefix answer 400. `GET /v1/accounts` lists the accounts and `GET /v1/stats` the load test counters (see [Accounts](#accounts)).

The REST API controls the whole server, including the mail of every user, so it is careful by default. It listens on `127.0.0.1` unless `host` (`--rest-host`) says otherwise, and any other address than a loopback one needs a bearer token (`token`, `--rest-token`, `IMAPKIT_REST_TOKEN`) that every request sends as `Authorization: Bearer <token>`. Without a token it only answers requests for a loopback host name. It sends no CORS headers and takes JSON bodies only (`Content-Type: application/json`, at most 64 MiB), so a web page can not call it. Do not expose it outside a test environment.

Requests and responses are JSON, and every POST needs `Content-Type: application/json`, also without a body (HTTP 415 otherwise). Errors are `{ "error": { "code", "message" } }` with HTTP status 404 for `NONEXISTENT`, 409 for `ALREADYEXISTS` and the response codes of a failed mailbox operation (`CANNOT`, `HASCHILDREN` ...), 400 for `INVALID`, 401 for a missing or wrong token, 404 `NOTFOUND` and 405 `METHOD` for an unknown route or method, 413 `TOOBIG` for a body over 64 MiB (and `addMessage` checks refused by APPENDLIMIT), 500 for a server error. A mailbox is its storage name (modified UTF-7) in the URL, URL encoded with a `/` in the name as `%2F` (`/v1/mailboxes/Work%2FProjects`). Message sources are base64 in responses (`"encoding": "base64"`), a request sends `raw` as text or as base64 with `"encoding": "base64"`. `GET /v1/openapi.json` describes every endpoint.

`GET /v1/events` streams the [events](#events) as [Server-Sent Events](https://html.spec.whatwg.org/multipage/server-sent-events.html) (`event: <type>` with JSON `data`), so a test in another language can wait for "the client selected INBOX" or "a script rule fired" without polling. `?types=session,command` chooses the types (`session`, `command`, `mailbox`, `append`, `expunge`, `flags`, `acl`, `script`, `reset`, `oauth`, and `trace`, which is only sent when asked for, with base64 `data`), mailboxes are paths, messages UIDs and sessions numbers in the data:

```bash
curl -N 'http://127.0.0.1:8143/v1/events?types=session'
# event: session
# data: {"type":"select","session":{"session":1,"user":"testuser","state":"Selected","mailbox":"INBOX",...}}
```

| Endpoint                                                                                                                       | Control API                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `GET /v1/snapshot`                                                                                                             | `snapshot()`                                                                                |
| `POST /v1/reset`                                                                                                               | `reset()`                                                                                   |
| `POST /v1/shutdown` (`{ graceful }`)                                                                                           | `shutdown()`                                                                                |
| `GET /v1/sessions`, `DELETE /v1/sessions/{n}` (`{ text, reset }`)                                                              | `sessions()`, `disconnect()`                                                                |
| `POST /v1/sessions/{n}/inject` (`{ data, encoding }`)                                                                          | `inject()`                                                                                  |
| `GET`, `POST`, `DELETE /v1/users`, `PUT`, `DELETE /v1/users/{name}`, `POST /v1/users/{name}/rename`                            | `listUsers()`, `addUser()`, `deleteUsers()`, `updateUser()`, `deleteUser()`, `renameUser()` |
| `GET`, `POST /v1/mailboxes`, `GET`, `DELETE /v1/mailboxes/{path}`                                                              | `listMailboxes()`, `createMailbox()`, `getMailbox()`, `deleteMailbox()`                     |
| `POST /v1/mailboxes/{path}/rename` (`{ newPath }`)                                                                             | `renameMailbox()`                                                                           |
| `PUT`, `DELETE /v1/mailboxes/{path}/subscription`                                                                              | `subscribe()`, `unsubscribe()`                                                              |
| `POST /v1/mailboxes/{path}/uidvalidity`                                                                                        | `resetUidValidity()`                                                                        |
| `GET /v1/mailboxes/{path}/messages` (`?uids=1,2&raw=true`), `POST` (`{ raw, flags }`)                                          | `listMessages()`, `addMessage()`                                                            |
| `GET`, `DELETE /v1/mailboxes/{path}/messages/{uid}`                                                                            | `getMessage()`, `expungeMessages()`                                                         |
| `POST /v1/mailboxes/{path}/messages/flags`, `.../expunge`, `.../copy`, `.../move`                                              | `setFlags()`, `expungeMessages()`, `copyMessages()`, `moveMessages()`                       |
| `GET /v1/mailboxes/{path}/acl`, `PUT`, `DELETE /v1/mailboxes/{path}/acl/{identifier}` (`{ rights }`)                           | `getAcl()`, `setAcl()`, `deleteAcl()` (ACL)                                                 |
| `GET`, `PUT /v1/quota`                                                                                                         | `getQuota()`, `setQuota()` (QUOTA)                                                          |
| `GET`, `PUT /v1/metadata`, `GET`, `PUT /v1/mailboxes/{path}/metadata`                                                          | `getMetadata()`, `setMetadata()` (METADATA)                                                 |
| `PUT /v1/mailboxes/{path}/special-use` (`{ specialUse }`)                                                                      | `setSpecialUse()` (SPECIAL-USE)                                                             |
| `GET`, `POST`, `DELETE /v1/script/rules`, `DELETE /v1/script/rules/{id}`                                                       | [script rules](#scripted-faults) in their JSON form, so runtime faults need no restart      |
| `GET /v1/oauth`, `/v1/oauth/clients`, `/v1/oauth/consent`, `/v1/oauth/decisions`, `/v1/oauth/token-faults`, `/v1/oauth/tokens` | the [OAuth provider](#oauth-20-and-openid-connect), with the `oauth` option                 |

## Scripted faults

ImapKit is strict and correct by default. To test how a client copes with a server that is not, script rules make the server deviate from the protocol at chosen points: answer a command with a canned response, send a literal where a quoted string is expected, cut a response in the middle of a literal, delay or split output, or drop the connection. Rules come from the `script` server option (a rule or a list of rules), or are added at runtime with `server.script.add()`:

```javascript
const server = imapkit({
    plugins: ['IDLE'],
    script: [
        // the first SELECT gets NO, the next ones run as usual
        { on: 'command', command: 'SELECT', times: 1, send: '$TAG NO [UNAVAILABLE] Try again later\r\n' },
        // the body of message 1 is cut short and the connection dropped
        { on: 'response', command: 'FETCH', match: /^\* 1 FETCH .*BODY\[\]/, truncate: 40 }
    ]
});

// rules added later return handles
const [literals, late] = server.script.add([
    // every string the grammar allows is sent as a literal, valid IMAP that a client must handle
    { on: 'response', untagged: true, literals: true },
    // the FETCH response of UID 2 arrives after the tagged OK, like some servers do now and then
    { on: 'response', command: 'UID FETCH', untagged: true, match: /UID 2\b/, times: 1, defer: 'tagged' }
]);
// ... run the client
assert.strictEqual(late.hits, 1);
literals.remove();
```

Every rule watches one event (`on`):

- `greeting`: the `* OK` greeting of a new connection
- `command`: a complete command line (with its literals) from the client. The rule acts instead of the parser and the command handler, so it also matches lines that do not parse and commands that do not exist. The rule is chosen when the line arrives (matchers like `state` see the session at that moment), and acts in the order of the commands, so pipelined responses stay in order
- `input`: a line read by a command that takes over the input, like `DONE` of IDLE or a SASL response of AUTHENTICATE
- `response`: every response the server sends with `connection.send()`, tagged and untagged, as the exact bytes that are about to go out, after every plugin and the core changed the response
- `continuation`: a `+` continuation request (literals, IDLE, AUTHENTICATE)
- `quiet`: the session had no input and no output for `quietFor` milliseconds (required for this event). The output of the rule starts the next quiet time. During IDLE the event belongs to the IDLE command, so `{ on: 'quiet', command: 'IDLE', quietFor: 1800000, send: '* BYE Autologout; idle for too long\r\n', close: true }` is an autologout, and `{ on: 'quiet', state: 'Selected', quietFor: 500, times: 1, send: '* OK [ALERT] System shutdown in 10 minutes\r\n' }` an ALERT between commands. A quiet rule can `send` and `close`

The matchers of a rule all have to match. Rules are checked in the order they were added, the first rule that matches and is not used up handles the event, so a later rule can handle what an earlier one leaves alone.

| Matcher                    | Events                 | Matches                                                                                                                                                                                      |
| -------------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `command`                  | all but greeting       | the command name, or a list of names, case-insensitive (`'UID FETCH'`). An unsolicited response belongs to the command that runs, or that reads input (IDLE)                                 |
| `tag`                      | all but greeting       | the command tag, a string or a RegExp                                                                                                                                                        |
| `description`              | response, continuation | the description passed to `connection.send()`, or a list of them. Continuation requests are `LITERAL`, `IDLE`, `AUTHENTICATE PLAIN` and `AUTHENTICATE OAUTHBEARER`                           |
| `untagged`                 | response               | `true` for untagged responses only, `false` for tagged ones                                                                                                                                  |
| `session`                  | all                    | the number of the connection, or a list of numbers, 1 for the first connection the server accepted                                                                                           |
| `state`, `user`, `mailbox` | all                    | the session state (`'Not Authenticated'`, `'Authenticated'`, `'Selected'`), the authenticated user, the path of the selected mailbox                                                         |
| `match`                    | all                    | a RegExp, or a string with a regular expression, tested against the command line or the output bytes (a binary string)                                                                       |
| `when`                     | all                    | a function that gets the event context and returns true to match                                                                                                                             |
| `nth`                      | all                    | the rule fires from the nth matching event on (default 1)                                                                                                                                    |
| `times`                    | all                    | the rule fires this many times at most, then lets later rules handle the event                                                                                                               |
| `chance`                   | all                    | the rule fires on a matching event with this probability (0 to 1). The random numbers come from the `scriptSeed` option, so a run with the same seed and the same client is repeated exactly |

The actions say what happens instead of the usual behavior. Strings are sent as they are (binary strings, one character per octet, or UTF-8 when they have characters above U+00FF) without an added CRLF, and `$TAG` in a string is replaced with the tag of the command. A Buffer is sent as it is, a function gets the event context and returns a string or a Buffer.

| Action                | Events                 | Effect                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `send`                | all                    | output events: bytes sent instead of the output. command and input: bytes sent instead of processing the line                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `run`                 | command, input         | process the line as usual after `send` (to add output before the real response)                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `drop`                | all but quiet          | output events: send nothing. command and input: ignore the line, the client gets no answer                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `mutate`              | response, continuation | `(response, context)` gets a copy of the response object before it is compiled and changes it, or returns another one. Continuation requests have a response object only when a plugin sends them with `connection.send()` (the error challenges of XOAUTH2 and OAUTHBEARER), other events ignore `mutate`. A tagged response that does not compile then is sent as `NO [SERVERBUG]`, an untagged one is dropped. Use `send` for output that is not valid IMAP                                                                          |
| `literals`            | response               | sends every string of the response that the grammar allows (string, nstring, astring) as a literal. The positions that take only a quoted string stay quoted: the hierarchy delimiter of LIST, LSUB and NAMESPACE, CHILDINFO values, INTERNALDATE and SAVEDATE, and the media types `"TEXT"` and `"MESSAGE" "RFC822"` in a body structure (RFC 9051 section 9, RFC 5258 section 6). Atoms, response codes and text stay as they are. Works together with `mutate`, after it                                                             |
| `defer`               | response               | holds an untagged response back: `'tagged'` sends it right after the tagged response of its command, `'next'` with the answer to the next command, before its first response. Needs `untagged: true`. `send`, `before` and `after` change the held output, `drop`, `delay`, `chunk`, `truncate` and `close` can not be combined with it. A response that does not belong to a command (one that arrives in IDLE belongs to IDLE) is held for the next tagged response or command. Held responses are dropped when the connection closes |
| `before`, `after`     | output events          | bytes sent before or after the output, e.g. an unsolicited response                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `delay`               | all but input, quiet   | milliseconds to wait before the output goes out, all later output waits behind it. For a command, the wait before the rule acts or the command runs, later commands wait too                                                                                                                                                                                                                                                                                                                                                            |
| `chunk`, `chunkDelay` | all                    | write the bytes in pieces of `chunk` octets, `chunkDelay` milliseconds apart (default 10). `chunkDelay: 0` or `'tick'` sends each piece after the earlier one was handed to the system, on the next event loop turn, so the pieces leave as separate TCP segments without a wall clock delay (on Deno a zero timer, about 2 ms a piece)                                                                                                                                                                                                 |
| `truncate`            | all                    | send only this many octets of the bytes, then close the connection                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `close`               | all                    | close the connection after the bytes are sent, `'reset'` destroys the socket instead (a TCP RST where the runtime supports it), 20 ms after the bytes so that the RST does not overtake them. Input that arrives meanwhile is not processed                                                                                                                                                                                                                                                                                             |

A rule needs at least one action, and for command and input events `chunk` and `truncate` need `send`. A rule with only `delay` (and `run`) delays the line and then processes it as usual. Rules are checked when they are added: an unknown option, an option that does not apply to the event, or an invalid value throws a `TypeError`, so a typo can not turn into a rule that never fires.

The event context, which `when`, `mutate` and `send` functions get, has `event`, `connection`, `session`, `state`, `user`, `mailbox`, `tag`, `command`, `data` (the command line or the output bytes, as a binary string), `quiet` (milliseconds without input or output, quiet events), and for responses `description` and `response`.

`server.script.add(rule)` returns a handle with `rule`, `matched` (events that matched the rule, also before `nth`), `hits` (events the rule handled) and `remove()`, `server.script.add([rules])` returns a list of handles. `server.script.rules` lists the handles in order, `server.script.clear()` removes every rule. The server emits a `script` event `{ rule, event, session, tag, command }` every time a rule fires.

The `imapkit` command takes the rules as JSON with `--script=<path>` (or `IMAPKIT_SCRIPT`), or as `script` in the `--config` file. JSON rules use strings for `match` and `send`, functions (`when`, `mutate`, function values of `send`) work only from JavaScript:

```json
[
    { "on": "greeting", "send": "* BYE Too many connections\r\n", "close": true, "times": 1 },
    { "on": "response", "command": "FETCH", "untagged": true, "send": "* 1 FETCH (BODY[] {100}\r\nshort", "close": true }
]
```

Faults change only the output and the handling of the lines a rule matches, the state of the server stays consistent: a LOGIN answered by a rule with `OK` does not log the session in, and a dropped EXPUNGE response still removes the message. COMPRESS works with delayed output, as the output keeps the compression layer it was sent with. Script rules are for tests only, a rule can send anything.

### Quirk presets

The `quirks` option (`--quirk` for the `imapkit` command) turns on named presets that make the server behave like a known real server, so a client test reproduces that server's bug in every run, without the server itself. A preset is a set of script rules, after the rules of the `script` option, plugins it leaves out, and plugins it loads after the ones of the `plugins` option (the Yahoo presets are plugin functions, script rules can not express them). The presets are exported as data (`import { quirks } from 'imapkit'`), copy one into your own script rules to adjust it.

| Quirk                      | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `james-fetchgroup`         | Apache James FetchGroup: only the first section asked for a part in one FETCH is answered, later ones for the same part are empty (`BODY[2.MIME] BODY[2]` gives a zero-length body)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `james-late-fetch`         | Apache James: 1 in 4 FETCH responses come after the tagged OK of their command                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `yahoo-quoted-sections`    | Yahoo: short body sections (up to 100 octets without line breaks) are quoted strings instead of literals                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `yahoo-append-leak`        | Yahoo: an APPEND with a keyword outside the fixed flag set is refused before the literal with `BAD [CLIENTBUG] APPEND Command arguments invalid`. A non-synchronizing literal (`{n+}`) is then not read: every line of the message is parsed as a command, and a line that is a command runs. Loads LITERAL+. The server emits a `quirk` event `{ quirk, session, line, executed }` for every leaked line                                                                                                                                                                                                                                                                  |
| `yahoo-fixed-flags`        | Yahoo: SELECT lists `\Answered \Deleted \Draft \Flagged \Seen $Forwarded $Junk $NotJunk` in FLAGS and PERMANENTFLAGS, without `\*`. A STORE that replaces the flags keeps `$NotJunk`. STORE drops other keywords silently (an assumption, not seen on the server)                                                                                                                                                                                                                                                                                                                                                                                                          |
| `yahoo-partial`            | Yahoo: PARTIAL without ESEARCH. `SEARCH RETURN (PARTIAL 1:5)` answers a plain `* SEARCH` with the window, cut from the messages of the `UID` key before the other keys are checked (a short page is not the last page), and empty when `ALL` or a second `UID` key stands next to the `UID` key. Other result options are ignored. A FETCH with `(PARTIAL -1:-5)` answers newest first. Loads PARTIAL, hides the ESEARCH capability                                                                                                                                                                                                                                        |
| `yahoo-expunge-on-delete`  | Yahoo: a STORE that sets `\Deleted` expunges the message at once, `* n EXPUNGE` and `* n EXISTS` come before the tagged OK of the STORE                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `yahoo-fetch-order`        | Yahoo: FETCH and STORE (and the UID forms) answer newest first                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `yahoo-late-notifications` | Yahoo: a session never hears of the messages another session expunged until it selects the mailbox again, its message numbers and counts stay stale. New messages and flag changes of other sessions arrive after `quirkOptions.notifyDelay` milliseconds (default 100) as one `EXISTS` and a `FETCH (UID n FLAGS (...))` per new or changed message, without RECENT                                                                                                                                                                                                                                                                                                       |
| `yahoo-uidonly`            | Yahoo: UIDONLY the way Yahoo does it, in sessions that sent `ENABLE UIDONLY`: `BAD [CLIENTBUG] ...` instead of `BAD [UIDREQUIRED]` for FETCH, STORE and SEARCH, `NO [SERVERBUG]` for message numbers in UID SEARCH, UID FETCH and UID SEARCH of more than `messageLimit` messages return the newest ones and `NO [LIMIT] UID FETCH has partial results.`, PARTIAL pages have to start at 1 or -1, and UIDFETCH responses always have the UID item. Without ENABLE UIDONLY nothing is limited. Loads UIDONLY, advertises `MESSAGELIMIT=<n>` after login and leaves the MESSAGELIMIT plugin out. The same `NO [LIMIT]` for UID STORE, UID COPY and UID MOVE is an assumption |
| `yahoo-capabilities`       | Yahoo: the capability list. Loads ID, MOVE, NAMESPACE, UIDPLUS, LITERAL+, UNSELECT, OBJECTID, IDLE, ENABLE, UIDONLY, LIST-EXTENDED, LIST-STATUS, SPECIAL-USE, PARTIAL and APPENDLIMIT, adds `CHILDREN`, `XYMHIGHESTMODSEQ`, `X-MSG-EXT` and `X-UIDONLY`, and sends `COMPRESS=DEFLATE` (when the plugin is listed) only after login                                                                                                                                                                                                                                                                                                                                         |
| `yahoo`                    | every Yahoo preset together                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `m365-throttle`            | Microsoft 365: 1 in 10 commands (not LOGOUT) is refused with `BAD Request is throttled. Suggested Backoff Time: 1000 milliseconds`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `no-uidplus`, `no-move`    | servers without UIDPLUS or MOVE, the plugins are not loaded even when `plugins` lists them, and with IMAP4rev2 (which requires both, RFC 9051 Appendix E) the server constructor throws                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

```javascript
const server = imapkit({ plugins: ['IDLE', 'MOVE'], quirks: ['james-fetchgroup', 'm365-throttle'], scriptSeed: 42 });
```

## Repeatable tests

- `scriptSeed`: the seed of the random numbers of script rules with `chance` and the quirk presets that use them (`--script-seed`).
- `now`: the time the server uses for the dates it sets itself, the INTERNALDATE of a message without one and SAVEDATE: a Date, a timestamp, or a function that returns one. The dates are formatted in the time zone of the process.
- `resetUidValidity(path, { uids: 'shuffle', seed })` of the control API.

The `storage` option is checked when the server is built: a key that looks like a typo of a known one (`message` for `messages`, `uidValidity`) or a wrong type fails with the path of the problem, e.g. `Invalid storage at "INBOX".messages[2]: unknown key "flag", did you mean "flags"?`. A message `internaldate` (or `SAVEDATE`) must be an RFC 3501 date-time string like `"14-Sep-2013 21:22:28 -0300"` or a valid Date, a Date header value like `"Thu, 1 Jan 2026 10:00:00 +0000"` is refused. Plugins keep their own data on mailboxes and messages, so other keys are allowed. The package exports the check as `validateStorage(storage)` and the shape as a JSON Schema, `storageSchema`, for editors and fixture tooling. `server.control.snapshot()` returns the same shape.

## Creating custom plugins

A plugin can be a string as a pointer to a built in plugin or a function. Plugin function is run when the server is created and gets server instance object as an argument.

```javascript
imapkit({
    // Add two plugins, built in "IDLE" and custom function
    plugins: ['IDLE', myAwesomePlugin]
});

// Plugin handler
function myAwesomePlugin(server) {
    // Add a string to the capability listing
    server.registerCapability('XSUM');

    /**
     * Add a new command XSUM
     * If client runs this command, the response is a sum of all
     * numeric arguments provided
     *
     * A1 XSUM 1 2 3 4 5
     * * XSUM 15
     * A1 OK SUM completed
     *
     * @param {Object} connection - Session instance
     * @param {Object} parsed - Input from the client in structured form
     * @param {String} data - Input command as a binary string
     * @param {Function} callback - callback function to run
     */
    server.setCommandHandler('XSUM', function (connection, parsed, data, callback) {
        // Send untagged XSUM response
        connection.send(
            {
                tag: '*',
                command: 'XSUM',
                attributes: [
                    [].concat(parsed.attributes || []).reduce(function (prev, cur) {
                        return prev + Number(cur.value);
                    }, 0)
                ]
            },
            'XSUM',
            parsed,
            data
        );

        // Send tagged OK response
        connection.send(
            {
                tag: parsed.tag,
                command: 'OK',
                attributes: [
                    // TEXT allows to send unquoted
                    { type: 'TEXT', value: 'XSUM completed' }
                ]
            },
            'XSUM',
            parsed,
            data
        );
        callback();
    });
}
```

### Plugin methods

#### Add a capability

    server.registerCapability(name[, availability])

Where

- **name** a string displayed in the capability response
- **availability** a function which returns boolean value. Executed before displaying the capability response. If the function returns true, the capability is displayed, if false then not.

Example

```javascript
// Display in CAPABILITY only in Not Authenticated state
server.registerCapability('XAUTH', function (connection) {
    return connection.state === 'Not Authenticated';
});
```

#### Define a command

    server.setCommandHandler(name, handler[, options])

Where

- **name** is the command name
- **handler** _(connection, parsed, data, callback)_ is the handler function for the command
- **options** is an optional object, checked by the server before the handler runs:
    - **states** lists the connection states the command is valid in (`'Not Authenticated'`, `'Authenticated'`, `'Selected'`), any state if not set. A plain list is read as the states
    - **noArguments** if true, the command is refused when it has arguments
    - **mailboxArguments** lists the positions of arguments that are mailbox names, these must be valid modified UTF-7 (RFC 3501 section 5.1.3)
    - **astringArguments** lists the positions of other astring arguments (user names, identifiers). In these, in mailbox names and in search criteria an atom `NIL` reaches the handler as an atom, not as `null`
    - **searchCriteria** is the position where SEARCH style criteria start, **sequenceSet** the position of an argument with message sequence numbers. Both are used for the RFC 3501 section 5.5 pipelining check
    - **noExpunge** if true, EXPUNGE responses are held back while the command runs (like FETCH, STORE and SEARCH, RFC 3501 section 7.4.1), the notifications queued before them are still sent
    - **literal8** if true (or the name of the capability that allows it), the command accepts `~{n}` literals (RFC 3516)
    - **noPipelining** if true, the command is refused with BAD when the client sent more input after it (STARTTLS, COMPRESS), and so are the commands sent with it
    - **appendMessage** if true, the command takes a message after its mailbox argument like APPEND (REPLACE), so a message literal to a missing mailbox is refused with `NO [TRYCREATE]` before it is sent

    Without options, a command that already exists (such as a built-in one that the handler wraps) keeps its settings.

#### Inspect command options

    server.getCommandOptions(name) -> Object
    server.getCommandStates(name) -> Array|false

`getCommandOptions` returns the options of a command (see above) with every key set, `getCommandStates` only the connection states it is valid in (`false` for a command of a plugin that did not limit them).

#### Run after every plugin is loaded

A plugin that wraps commands or handlers of other plugins, whatever the load order, does it once all plugins are loaded:

```javascript
server.once('pluginsLoaded', function () {
    const move = server.getCommandHandler('MOVE');
    // ...
});
```

Handler arguments

- **connection** - Session instance
- **parsed** - Input from the client in structured form (see [imap-handler](https://github.com/postalsys/imap-handler#parse-imap-commands) for reference)
- **data** - Input command as a binary string
- **callback** - callback function to run (does not take any arguments)

The command should send data to the client with `connection.send()`

    connection.send(response, description, parsed, data, /* any additional data */)

Where

- **response** is a [imap-handler](https://github.com/postalsys/imap-handler#parse-imap-commands) compatible object. To get the correct tag for the OK, NO or BAD response, look into `parsed.tag`
- **description** is a string identifying the response to be used by other plugins
- **parsed** is the `parsed` argument passed to the handler
- **data** is the `data` argument passed to the handler
- additional arguments can be used to provide input for other plugins

#### Retrieve an existing handler

To override existing commands you should first cache the existing command, so you can use it in your own command handler.

    server.getCommandHandler(name) -> Function

Where

- **name** is the function name

Example

```javascript
const list = server.getCommandHandler('LIST');
server.setCommandHandler('LIST', function (connection, parsed, data, callback) {
    // do something
    console.log('Received LIST request');
    // run the cached command
    list(connection, parsed, data, callback);
});
```

#### Reroute input from the client

If your plugin needs to get direct input from the client, you can reroute the incoming data by defining a `connection.inputHandler` function. The function gets input data as complete lines (without the linebreaks). Once you want to reroute the input back to the command handler, just clear the function.

```
connection.inputHandler = function(line){
    console.log(line);
    connection.inputHandler = false;
}
```

See [idle.ts](https://github.com/postalsys/imapkit/blob/master/src/plugins/idle.ts) for an example

Raw output, such as a `+` continuation request, goes through `connection.write(data)`, and `connection.end()` closes the connection once all output is written. Do not use `connection.socket` for this, a COMPRESS layer (`connection.transport`) sits between the protocol and the socket.

#### Reset session state

UNAUTHENTICATE (RFC 8437) returns a connection to the Not Authenticated state. A plugin that keeps per-session state on the connection object adds a handler that clears it:

```javascript
server.resetHandlers.push(function (connection) {
    connection.mySessionState = false;
});
```

#### Override output

Any response sent to the client can be overridden or cancelled by other handlers. You should append your handler to `server.outputHandlers` array. If something is being sent to the client, the response object is passed through all handlers in this array.

Output handlers are meant for extensions that change valid responses. They run before the core finishes the response (response codes like `EXPUNGEISSUED`, mailbox names, the 7-bit status text) and before the compiler, which refuses output that is not valid IMAP. To make the server send something wrong on purpose, use [script rules](#scripted-faults) instead, they see the final bytes.

    server.outputHandlers.push(function(connection, /* arguments from connection.send */){})

`response` arguments from `connection.send` is an object and thus any modifications will be passed on. If `skipResponse` property is added to the response object, the data is not sent to the client.

```javascript
// All untagged responses are ignored and not passed to the client
server.outputHandlers.push(function (connection, response, description) {
    if (response.tag === '*') {
        response.skipResponse = true;
        console.log('Ignoring untagged response for %s', description);
    }
});
```

#### Other extension points

- `server.messageHandlers` and `server.mailboxHandlers` run on every message and mailbox when it is loaded from storage or created, `(server, message, mailbox)` and `(server, mailbox)`
- `server.statusHandlers[ITEM]` returns the value of a STATUS item that a plugin adds to `server.allowedStatus`, `(connection, mailbox, status)` where `status` holds the counters of `server.getStatus()`
- `server.appendChecks` are consulted before APPEND, COPY and MOVE add messages to a mailbox, `(connection, mailbox, messages, options)`. A check returns nothing to allow it, or `{ code, text }` to fail the command with a tagged `NO [code] text` (`{ code, text, soft: true }` only sends an untagged `NO` warning)
- `server.closedChecks` are consulted when SELECT or EXAMINE closes the selected mailbox, `(connection)`. If any returns true, `* OK [CLOSED]` marks where the responses for the new mailbox start
- `server.copyHandlers` run when COPY, MOVE or RENAME INBOX copies a message, `(server, source, properties, mailbox)`. Properties set on `properties` are given to the copy before the message handlers run

#### Other possible operations

It is possible to append messages to a mailbox; create, delete and rename mailboxes; change authentication state and so on through the `server` and `connection` methods and properties. See existing command handlers and plugins for examples.

# License

Copyright (c) 2013-2026 Postal Systems OÜ

Licensed under the MIT license.
