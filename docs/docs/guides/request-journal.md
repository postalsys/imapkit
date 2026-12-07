---
title: Request Journal
sidebar_position: 5
description: Record every IMAP command and SMTP transaction a client sends, read them over the control API or REST, and check what the client asked for rather than only what the mailboxes hold.
---

# Request journal

The request journal records what clients asked of the server: every IMAP command with its parsed arguments and the status of its tagged response, and every message the SMTP listener accepted with its envelope. It is off unless the `journal` option turns it on:

```javascript
import imapkit from 'imapkit';

const server = imapkit({ journal: true, smtp: { port: 0 } });
await server.start();
```

```bash
imapkit -p 1143 --smtpPort 2525 --rest-port 8080 --journal
```

## Reading it

`server.control.journal(query)` and `GET /v1/journal` return the entries, oldest first:

```json
[
    {
        "seq": 3,
        "type": "imap",
        "at": "2026-12-07T10:00:00.000Z",
        "session": 1,
        "user": "testuser",
        "tag": "A3",
        "command": "UID SEARCH",
        "args": [
            { "type": "ATOM", "value": "FROM" },
            { "type": "STRING", "value": "ann@example.com" },
            { "type": "ATOM", "value": "UNSEEN" }
        ],
        "status": "OK"
    },
    {
        "seq": 4,
        "type": "smtp",
        "at": "2026-12-07T10:00:01.000Z",
        "user": null,
        "mailFrom": "ann@example.com",
        "rcptTo": ["bob@example.com"],
        "size": 120,
        "message": "RnJvbTogYW5uQGV4YW1wbGUuY29t..."
    }
]
```

The query takes:

| Field   | REST          | Selects                                                                             |
| ------- | ------------- | ----------------------------------------------------------------------------------- |
| `type`  | `?type=imap`  | `imap` or `smtp` entries                                                            |
| `user`  | `?user=alice` | entries of sessions logged in as the user (an IMAP command before login has `null`) |
| `since` | `?since=12`   | entries after a sequence number already read                                        |

`args` is the command as the parser read it, so a test can compare the meaning of a command, not its spelling. `status` is `OK`, `NO` or `BAD`, and `null` while the command runs. The SMTP `message` is the message as received, base64.

## Clearing it

`server.control.clearJournal()` and `DELETE /v1/journal` forget the entries; `control.reset()` does too. Sequence numbers go on, so a `since` read before stays meaningful.

## What it leaves out

- The password of `LOGIN` and the responses of `AUTHENTICATE` are recorded as `"[redacted]"`. The user is in `user`.
- A string longer than 4096 characters, such as the message of an `APPEND`, is cut with a note of its length (`journal: { maxString }` changes the limit). An SMTP message is kept up to 1 MiB (`journal: { maxMessage }`), with `truncated` set when it was longer.
- An IMAP line the parser refused (answered `BAD` for its syntax) is not journaled, and neither is a command a script rule answers on its own; one the rule passes on is, when it runs.
- SMTP is journaled once a transaction reaches DATA. Recipients a scripted reply refused are in `rejected`, with the code; refusals at connect, login or MAIL FROM leave no entry.
- Only the newest 10,000 entries are kept (`journal: { max }`, `--journal-max`).
