---
title: Load Testing
sidebar_position: 4
description: Run an IMAP or email application against hundreds or thousands of ImapKit accounts on one port, with generated users, users files, connection limits, faults for some accounts, per-account counters and the benchmark.
---

# Load testing

One ImapKit process serves many [accounts](./accounts.md) on one host and port, so an application that syncs many mailboxes (a mail client backend, an email API, a migration tool) can be tested against hundreds or thousands of them at once. Each account is built when it is first used, so only the accounts the test touches cost memory.

## Many users

Generate users from a pattern:

```bash
imapkit -p 1143 --storage=mailbox.json --users=1000
# user1/pass1 ... user1000/pass1000, each with a copy of mailbox.json
imapkit -p 1143 --users=500 --user-pattern='load{n}@example.com:pw{n}:token{n}'
# with an XOAUTH2 / OAUTHBEARER access token for each user
```

From code, the `userTemplate` option does the same:

```javascript
const server = imapkit({
    storage,
    userTemplate: { count: 1000, user: 'user{n}', password: 'pass{n}', accessToken: 'token{n}', start: 1 }
});
```

`{n}` is the number of the user, `user` must contain it. Users of the `users` option are added on top, and a name in both takes the `users` entry, so a few accounts can have their own storage, quota or connection limit. With a template there is no default `testuser`.

### Users files

`--users-file` reads users from a file, `loadUsersFile()` of `imapkit/lib/users-file` does the same from code:

```text
user,password,accessToken
alice@example.com,secret
bob@example.com,"pa,ss",bob-token
# comments and empty lines are skipped
```

A `.json` file is an object in the shape of the `users` option (so `store`, `storage`, `quota` and `maxConnections` work), or an array of `{ user, password, accessToken }` objects. Other extensions are read as CSV: one user per line, `user,password[,accessToken]`, an optional header line, double quotes around fields with commas. An error names the file and the line.

```javascript
import imapkit from 'imapkit';
import { loadUsersFile } from 'imapkit/lib/users-file';

const server = imapkit({ users: loadUsersFile('users.csv') });
```

## Connection limits

Real providers limit the sessions of an account (Gmail allows 15). `maxConnections` (`--max-connections`) sets the limit for every user, `users[name].maxConnections` for one user:

```javascript
imapkit({ userTemplate: { count: 100, user: 'user{n}', password: 'pass{n}' }, maxConnections: 15 });
```

A login over the limit, with LOGIN or any AUTHENTICATE mechanism, gets:

```text
A1 NO [LIMIT] Too many simultaneous connections for this user
```

and the session stays in the Not Authenticated state (`LIMIT` is a [RFC 5530](https://www.rfc-editor.org/rfc/rfc5530) response code). The count is per user, also within a shared group. There is no limit unless one is set.

## Faults for some accounts

[Script rules](../faults/scripted-faults.md) match the logged in user with `user`: a name, a list, or patterns with `*` (any run of characters) and `?` (one character):

```javascript
imapkit({
    userTemplate: { count: 1000, user: 'user{n}', password: 'pass{n}' },
    scriptSeed: 42,
    script: [
        // every account from user100 to user199 is throttled now and then
        { on: 'command', user: 'user1??', chance: 0.05, send: '$TAG NO [UNAVAILABLE] Try again later\r\n' },
        // two accounts have a slow server
        { on: 'response', user: ['user7', 'user8'], delay: 500 }
    ]
});
```

A rule with `chance` draws from a random sequence of its own for every user, seeded with `scriptSeed` and the user name. The same accounts get the same faults on every run, whatever order the sessions of the load test run in. Events before login use the sequence of the server.

## Counters

`server.control.stats()` and `GET /v1/stats` report the server and every account that was used:

```json
{
    "sessions": 2000,
    "connections": 2014,
    "logins": 2003,
    "commands": { "total": 29000, "OK": 28990, "NO": 7, "BAD": 3 },
    "bytes": { "in": 1220000, "out": 9800000 },
    "latency": { "count": 28997, "avg": 0.009, "max": 2.7, "p50": 0.25, "p95": 0.25, "p99": 1 },
    "accounts": [
        {
            "user": "user1",
            "sessions": 2,
            "logins": 2,
            "commands": { "total": 31, "OK": 31, "NO": 0, "BAD": 0 },
            "bytes": { "in": 610, "out": 4900 },
            "latency": {}
        }
    ]
}
```

- `sessions` are open now, `connections` and `logins` are counted since the start (or the last `control.reset()`).
- `commands` counts every tagged response by result, also of commands that never ran (a syntax error).
- Latency is in milliseconds, from the start of a command to its tagged response, for the commands that ran. The percentiles are the upper bounds of fixed buckets (0.25, 0.5, 1, 2, 5, 10, 20, 50 ms and up).

`stats({ accounts: false })` and `GET /v1/stats?accounts=false` leave the list of accounts out, `control.accountStats(user)` and `GET /v1/accounts/{user}/stats` report one account. `control.reset()` sets the counters back to zero.

## Debug output for some users

`--debug` with thousands of sessions floods the console. `--debug-user` (the `debugUser` option) writes only the traffic of sessions logged in as a matching user, from the login on:

```bash
imapkit -p 1143 --users=1000 --debug-user='user7,user99?'
```

Input lines start with `RECV:` and responses with `SEND:`.

## The other side of the test

- **File descriptors.** 2,000 sockets is more than the default limit of open files on macOS (256) and of some Linux shells. Raise it (`ulimit -n 10000`) in the shell that runs the load generator and the one that runs ImapKit.
- **Memory.** Every account that logs in gets a copy of the message objects of the storage. Message sources are shared, so a small storage costs little per account, but a large one adds up: `--corpus` with many accounts warns how many messages all accounts would hold.
- **In-process tests.** `server.connect()` opens a session over an in-memory socket, with no file descriptor and no port, which is how the benchmark below drives 2,000 sessions.

## Benchmark

`npm run bench` in a checkout of ImapKit runs `test/bench/accounts.ts`: 1,000 accounts and 2,000 in-memory sessions, half of them in IDLE and the others fetching, storing flags, searching and asking for STATUS, while 200 messages arrive over SMTP for random accounts. It prints one JSON line with the time, the heap and the counters, and fails when a command fails, and with `BENCH_BUDGET=1` (as in CI) when it takes longer or uses more heap than the budget in the script. `BENCH_ACCOUNTS`, `BENCH_SESSIONS`, `BENCH_ROUNDS` and `BENCH_SMTP` change its size. The CI runs it on Node.js 24.
