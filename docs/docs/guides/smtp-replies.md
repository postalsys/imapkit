---
title: Scripted SMTP Replies
sidebar_position: 6
description: Make the ImapKit SMTP listener refuse a connection, a login, a sender, a recipient or a message with a chosen reply code, to test greylisting, rejections and dropped connections.
---

# Scripted SMTP replies

The SMTP listener (the `smtp` option, `--smtpPort`) delivers every message to the INBOX of the account it is for. Rules make it refuse instead, with the reply code a test needs:

```javascript
import imapkit from 'imapkit';

const server = imapkit({
    smtp: { port: 0 },
    smtpScript: [
        { stage: 'rcpt', match: 'greylisted@', code: 451, message: 'Greylisted, try again', times: 2 },
        { stage: 'data', user: 'bob', code: 554 },
        { stage: 'connect', code: 421, times: 1 }
    ]
});
await server.start();
```

From the command line, put the list in a JSON file:

```bash
imapkit --smtpPort 2525 --smtp-script=smtp-rules.json
```

## Rules

| Field     | Meaning                                                                                                  |
| --------- | -------------------------------------------------------------------------------------------------------- |
| `stage`   | `connect`, `auth`, `mail` (MAIL FROM), `rcpt` (each RCPT TO) or `data` (after the message)               |
| `match`   | for `mail` and `rcpt`: a part of the address, letter case ignored. Every address without it              |
| `user`    | the user the client logged in as: a name, a pattern with `*` and `?`, or a list. Every client without it |
| `code`    | the reply code, 400 to 599. `421` also closes the connection                                             |
| `message` | the reply text, a default per code class without it                                                      |
| `times`   | how many times the rule applies, every time without it                                                   |

The first rule that matches a stage answers it. A rule with `times` stays listed, with its `hits`, once it is used up, and `control.reset()` keeps the rules. A refused recipient leaves the others of the message as they are, and a message refused at `data` is not delivered.

## Over REST

| Method   | Path                  | What it does                                        |
| -------- | --------------------- | --------------------------------------------------- |
| `GET`    | `/v1/smtp/rules`      | The rules, each with its `id` and `hits`            |
| `POST`   | `/v1/smtp/rules`      | Adds a rule or a list of them, `201` with their ids |
| `DELETE` | `/v1/smtp/rules/{id}` | Removes a rule                                      |
| `DELETE` | `/v1/smtp/rules`      | Removes every rule                                  |

## With the request journal

With the [request journal](./request-journal.md), every message the listener received is recorded with its `reply`: `250`, or the code of the rule that refused it. A recipient refused at `rcpt` is not in the entry's `rcptTo`.
