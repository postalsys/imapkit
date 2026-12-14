---
title: Quirk Presets
sidebar_position: 2
description: Named presets that make ImapKit behave like Apache James, Yahoo, Microsoft 365, or a server without MOVE or UIDPLUS.
---

# Quirk Presets

A quirk preset makes ImapKit behave like a known real server, so a client test reproduces that server's bug in every run, without access to the server itself. A preset is a set of [script rules](./scripted-faults.md), plugins it leaves out, plugins it loads, or a mix of these.

```javascript
import imapkit from 'imapkit';

const server = imapkit({
    plugins: ['IDLE', 'MOVE'],
    quirks: ['james-fetchgroup', 'm365-throttle'],
    scriptSeed: 42
});
```

From the command line, `--quirk` takes a comma separated list or can be repeated, and `IMAPKIT_QUIRKS` does the same from the environment:

```bash
imapkit -p 1143 --plugin=IDLE,MOVE --quirk=no-move --quirk=m365-throttle --script-seed=5
```

## The `quirks` option

- `quirks` takes a name or a list of names. Names are case-insensitive.
- An unknown name fails the server constructor with the list of known ones: `Unknown quirk "james". Available quirks: james-fetchgroup, james-late-fetch, yahoo-quoted-sections, yahoo-append-leak, ...`.
- The rules of the presets are added after the rules of the `script` option, in the order the presets are listed. Rules you add later with `server.script.add()` come after them. As the first matching rule handles an event, a rule of your own in `script` can take an event before a preset sees it.
- The rules of a preset are ordinary script rules: they show up in `server.script.rules`, count `hits`, emit the `script` event, and `server.script.clear()` removes them too.
- `removePlugins` of a preset keeps the plugins out even when the `plugins` option lists them. When another loaded plugin requires one of them, the server constructor throws instead. IMAP4rev2 folds in MOVE and UIDPLUS ([RFC 9051 Appendix E](https://www.rfc-editor.org/rfc/rfc9051#appendix-E), sections 6.3.12, 6.4.7, 6.4.8 and 6.4.9), so a server can not advertise IMAP4rev2 without them: `plugins: ['IMAP4rev2'], quirks: ['no-move']` throws `IMAP4rev2 requires MOVE, which the "no-move" quirk removes`, and `no-uidplus` throws the same for UIDPLUS. Use these presets with IMAP4rev1 servers.
- `plugins` of a preset are loaded after the ones of the `plugins` option, each plugin once: names of built-in plugins the preset needs (`yahoo-uidonly` loads UIDONLY), and plugin functions for behavior that script rules can not express. The Yahoo presets other than `yahoo-quoted-sections` work this way, they have no script rules and `server.script.clear()` does not remove them.
- `includes` of a preset turns other presets on. A preset that is named twice, or named and included, applies once.

## The presets

| Quirk                      | Reproduces                                                                                                                                       |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `james-fetchgroup`         | Apache James FetchGroup: only the first section asked for a part in one FETCH is answered, later ones for the same part are empty                |
| `james-late-fetch`         | Apache James: 1 in 4 FETCH responses come after the tagged OK of their command                                                                   |
| `yahoo-quoted-sections`    | Yahoo: short body sections (up to 100 octets without line breaks) are quoted strings instead of literals                                         |
| `yahoo-append-leak`        | Yahoo: an APPEND with a keyword outside the fixed flag set is refused before the literal, a non-synchronizing literal is then parsed as commands |
| `yahoo-fixed-flags`        | Yahoo: a fixed flag set without `\*`, STORE keeps `$NotJunk` and drops other keywords                                                            |
| `yahoo-partial`            | Yahoo: PARTIAL without ESEARCH, pages cut before the search keys are checked                                                                     |
| `yahoo-expunge-on-delete`  | Yahoo: a STORE that sets `\Deleted` expunges the message at once                                                                                 |
| `yahoo-fetch-order`        | Yahoo: FETCH and STORE answer newest first                                                                                                       |
| `yahoo-late-notifications` | Yahoo: no EXPUNGE for the deletes of other sessions, their new messages and flag changes arrive late                                             |
| `yahoo-uidonly`            | Yahoo: UIDONLY with its own refusals and a message limit answered with `NO [LIMIT]`                                                              |
| `yahoo-capabilities`       | Yahoo: the capability list of the server                                                                                                         |
| `yahoo`                    | every Yahoo preset together                                                                                                                      |
| `m365-throttle`            | Microsoft 365: 1 in 10 commands (not LOGOUT) is refused with `BAD Request is throttled. Suggested Backoff Time: 1000 milliseconds`               |
| `no-uidplus`               | a server without UIDPLUS: no APPENDUID, COPYUID or UID EXPUNGE                                                                                   |
| `no-move`                  | a server without MOVE                                                                                                                            |

The transcripts below come from real runs against ImapKit, with this message as UID 1 in INBOX:

```text
From: alice@example.com
Subject: parts
Content-Type: multipart/mixed; boundary=x

--x
Content-Type: text/plain

hello
--x
Content-Type: text/plain

second part
--x--
```

### james-fetchgroup

A client that wants the MIME headers and the body of an attachment often asks for both in one FETCH. Apache James answers only the first section it is asked for a part, and every later section of the same part comes back as an empty literal. `BODY[2.MIME] BODY[2]` gives a zero-length body, the reverse order loses the headers. Sections of different parts are both answered.

A client that trusts the server stores an empty attachment. A careful one notices the zero length where `BODYSTRUCTURE` promised more and fetches the section again on its own.

```text
C: A3 FETCH 1 (BODY.PEEK[2.MIME] BODY.PEEK[2])
S: * 1 FETCH (BODY[2.MIME] {28}
S: Content-Type: text/plain
S:
S:  BODY[2] {0}
S: )
S: A3 OK FETCH Completed
C: A4 FETCH 1 (BODY.PEEK[2] BODY.PEEK[2.MIME])
S: * 1 FETCH (BODY[2] {11}
S: second part BODY[2.MIME] {0}
S: )
S: A4 OK FETCH Completed
C: A5 FETCH 1 (BODY.PEEK[1] BODY.PEEK[2])
S: * 1 FETCH (BODY[1] {5}
S: hello BODY[2] {11}
S: second part)
S: A5 OK FETCH Completed
```

`HEADER`, `TEXT` and `MIME` belong to the part they are on: `2.MIME`, `2.HEADER` and `2` are the same part, `HEADER` and `TEXT` without a number belong to the message itself. The preset applies to `FETCH` and `UID FETCH`.

### james-late-fetch

Now and then an untagged FETCH response arrives after the tagged OK of its command, a quarter of the time on average. A client that collects FETCH data only until the tagged response misses those messages, or attributes them to the next command. The responses are held back with [`defer: 'tagged'`](./scripted-faults.md#defer), so every FETCH is still answered, some of them late. With `scriptSeed: 3`, six identical FETCH commands gave:

```text
C: A3 FETCH 1 (UID)
S: * 1 FETCH (UID 1)
S: A3 OK FETCH Completed
C: A4 FETCH 1 (UID)
S: A4 OK FETCH Completed
S: * 1 FETCH (UID 1)
C: A5 FETCH 1 (UID)
S: * 1 FETCH (UID 1)
S: A5 OK FETCH Completed
C: A6 FETCH 1 (UID)
S: A6 OK FETCH Completed
S: * 1 FETCH (UID 1)
C: A7 FETCH 1 (UID)
S: * 1 FETCH (UID 1)
S: A7 OK FETCH Completed
C: A8 FETCH 1 (UID)
S: * 1 FETCH (UID 1)
S: A8 OK FETCH Completed
```

### yahoo-quoted-sections

The value of a body section is an `nstring`, and a string is either quoted or a literal ([RFC 3501](https://www.rfc-editor.org/rfc/rfc3501) section 9). ImapKit sends sections as literals, Yahoo sends short ones as quoted strings. A client whose parser only expects a literal after `BODY[...]` breaks on the quoted form.

The preset quotes sections of up to 100 octets of printable ASCII. A section with a line break can not be a quoted string, so it stays a literal:

```text
C: A3 FETCH 1 (BODY.PEEK[1] BODY.PEEK[1.MIME])
S: * 1 FETCH (BODY[1] "hello" BODY[1.MIME] {28}
S: Content-Type: text/plain
S:
S: )
S: A3 OK FETCH Completed
```

### The Yahoo presets

Everything below was seen on the wire of `imap.mail.yahoo.com` in December 2026, and the response texts are the ones of that server. Where a part was not seen, the text says that it is an assumption. `quirks: ['yahoo']` turns all of them on, each one also works alone:

```javascript
import imapkit from 'imapkit';

const server = imapkit({
    quirks: ['yahoo'],
    // the n of MESSAGELIMIT=<n>, small so that a test mailbox reaches it
    messageLimit: 10,
    quirkOptions: { notifyDelay: 50 }
});
```

### yahoo-append-leak

Yahoo stores only the flags `\Answered \Deleted \Draft \Flagged \Seen $Forwarded $Junk $NotJunk`. An APPEND with any other flag is refused before the message literal with `BAD [CLIENTBUG] APPEND Command arguments invalid`. With a synchronizing literal the client gets the BAD in place of the `+` and sends nothing more. With a non-synchronizing literal ([RFC 7888](https://www.rfc-editor.org/rfc/rfc7888), `{230+}`) the message is already on its way, and Yahoo does not read it as a literal: every line of the message is parsed as a command. The first word of a line is the tag, an empty line has none, and a line that is a valid command runs. RFC 7888 section 4 says a server that refuses such a command still has to read the literal. A client that puts untrusted message content into a non-synchronizing literal gives the author of the message a way to run commands in its session.

The preset loads LITERAL+. This run appended a message whose body holds two command lines:

```text
C: 8 APPEND INBOX (custom) {96+}
C: From: a@example.com
C: To: b@example.com
C: Subject: leak
C:
C: zz1 NOOP
C: zz2 STATUS Draft (MESSAGES)
C:
S: 8 BAD [CLIENTBUG] APPEND Command arguments invalid
S: From: BAD [CLIENTBUG] Command is not a valid IMAP command
S: To: BAD [CLIENTBUG] Command is not a valid IMAP command
S: Subject: BAD [CLIENTBUG] Command is not a valid IMAP command
S: * BAD [CLIENTBUG] Command has no tag set
S: zz1 OK Completed
S: * STATUS Draft (MESSAGES 1)
S: zz2 OK Status completed
S: * BAD [CLIENTBUG] Command has no tag set
```

The last line answers the CRLF that ends the APPEND command. After it the session reads commands as usual. The tagged OK texts and the form of the STATUS response are the ones of ImapKit, Yahoo sends `zz1 OK NOOP completed` and quotes the mailbox name.

A test can tell what happened from the `quirk` event of the server, one for every leaked line: `{ quirk: 'yahoo-append-leak', session, line, executed }`, where `executed` is true for a line that ran as a command. A fixed client sends a synchronizing literal (or leaves the flag out), then there are no events:

```javascript
const leaked = [];
server.on('quirk', event => leaked.push(event));
// ... the client appends a message with a keyword
assert.deepStrictEqual(leaked, []);
```

An APPEND to a mailbox that does not exist is different: the literal is read and the answer is `NO [TRYCREATE] APPEND error - Folder does not exist or server encountered an error`. For a synchronizing literal ImapKit sends its own `NO [TRYCREATE]` in place of the `+`.

### yahoo-fixed-flags

SELECT lists the fixed flag set, and PERMANENTFLAGS has no `\*`, so the client can not create keywords. EXAMINE sends `* OK [PERMANENTFLAGS ()] No permanent flags permitted`.

```text
C: A2 SELECT INBOX
S: * FLAGS (\Answered \Deleted \Draft \Flagged \Seen $Forwarded $Junk $NotJunk)
S: * OK [PERMANENTFLAGS (\Answered \Deleted \Draft \Flagged \Seen $Forwarded $Junk $NotJunk)] Flags permitted
...
C: A3 STORE 1 FLAGS (\Seen)
S: * 1 FETCH (FLAGS (\Seen $NotJunk))
S: A3 OK STORE completed
```

A STORE that replaces the flags (`FLAGS`, not `+FLAGS` or `-FLAGS`) comes back with `$NotJunk`, unless it sets `$Junk`. On Yahoo the answer to `FLAGS (\Seen)` was `(\Seen $NotJunk)`, the rule the preset derives from it is an interpretation. What Yahoo does with an unknown keyword in STORE was not seen: the preset drops it silently and the STORE succeeds, which is an assumption. The preset does not change APPEND, that is `yahoo-append-leak`.

### yahoo-partial

Yahoo advertises PARTIAL ([RFC 9394](https://www.rfc-editor.org/rfc/rfc9394)) without ESEARCH. The preset loads PARTIAL and takes the ESEARCH capability off the list.

- `UID SEARCH RETURN (PARTIAL 1:5) UID 1:*` answers a plain `* SEARCH` response with the results of the window in ascending order, `PARTIAL -1:-3` gives the last three, also ascending.
- The page is cut from the messages of the `UID` key (or of the mailbox, without one), and the other search keys are applied to that page. `RETURN (PARTIAL 1:1000) SEEN UID 1:*` returns the seen messages among the first 1000 messages, not the first 1000 seen messages. A page with fewer results than its size is therefore not the last page: page by UID (`UID <last + 1>:*`) until a page of `UID <from>:*` alone comes back empty or short.
- A paged search finds nothing, with a tagged OK, when `ALL` or a second `UID` key stands next to the `UID` key: `RETURN (PARTIAL 1:1000) ALL UID 500:*`, `UID 500:* ALL` and `UID 500:* UID 1:*` all answer an empty `* SEARCH`.
- The other result options are ignored: `UID SEARCH RETURN (COUNT MIN MAX) ALL` answers `* SEARCH` with every match.
- `UID FETCH 1:* (UID FLAGS) (PARTIAL 1:3)` returns the three oldest messages in ascending order, `(PARTIAL -1:-5)` the five newest in descending order.

```text
C: A3 UID SEARCH RETURN (PARTIAL 1:3) SEEN UID 1:*
S: * SEARCH 1 3
S: A3 OK UID SEARCH completed
C: A4 UID FETCH 1:* (UID FLAGS) (PARTIAL -1:-2)
S: * 6 FETCH (UID 6 FLAGS (\Seen))
S: * 5 FETCH (UID 5 FLAGS (\Seen))
S: A4 OK UID FETCH Completed
```

### yahoo-expunge-on-delete

A message that gets `\Deleted` is gone at once. The EXPUNGE comes during the STORE, where [RFC 3501](https://www.rfc-editor.org/rfc/rfc3501) section 7.4.1 forbids it, followed by the new message count. A later `EXPUNGE` or `UID EXPUNGE` finds nothing and answers OK.

```text
C: A3 UID STORE 3 +FLAGS (\Deleted)
S: * 3 FETCH (FLAGS (\Deleted) UID 3)
S: * 3 EXPUNGE
S: * 4 EXISTS
S: A3 OK UID STORE completed
C: A4 UID EXPUNGE 3
S: A4 OK UID EXPUNGE completed
```

### yahoo-fetch-order

FETCH, UID FETCH, STORE and UID STORE answer from the highest UID down. A client must not rely on the order of FETCH responses, this preset shows if it does. A FETCH with the PARTIAL modifier keeps the order described under `yahoo-partial`.

### yahoo-late-notifications

- A session is never told about a message that another session removed: no EXPUNGE (or VANISHED), not in IDLE and not on NOOP, until it selects the mailbox again. Until then its message numbers and counts are stale, they still count the removed message. UID commands work on the mailbox as it is.
- New messages and flag changes of other sessions arrive late, about two minutes on Yahoo. The preset waits `quirkOptions.notifyDelay` milliseconds (default 100) from the first change and then reports everything that happened in one burst: `* n EXISTS` if there are new messages, then `* n FETCH (UID uid FLAGS (...))` for every new and every changed message in UID order. No RECENT response follows the EXISTS. In IDLE the burst goes out when the delay is over, otherwise with the next command after it. Changes whose delays ended at different times before the session could be told still go out as one burst, EXISTS first.
- `server.control.flushLateNotifications()` ends the delay for every session right away and returns the number of sessions that had something waiting. A test that must not depend on timing sets a long `notifyDelay` (an hour) and calls it at the point where the notifications are due: before that the session provably hears nothing, after it an idling session gets the burst at once and any other one with its next command. The operation exists only with this preset and has no REST route.
- Changes from the control API and from SMTP count as changes of another session. What a session changes itself is reported as usual.

With six messages, after another session expunged UID 2, flagged UID 4 and a seventh message arrived:

```text
C: A3 NOOP
S: A3 OK Completed
C: A4 IDLE
S: + idling
S: * 7 EXISTS
S: * 4 FETCH (UID 4 FLAGS (\Flagged))
S: * 7 FETCH (UID 7 FLAGS (\Recent))
```

The mailbox holds six messages at that point, the session still counts the expunged one. ImapKit marks the new message `\Recent` for an IMAP4rev1 session, Yahoo sent `FLAGS ()`.

### yahoo-uidonly

Yahoo implements UIDONLY ([RFC 9586](https://www.rfc-editor.org/rfc/rfc9586)) and a message limit in its own way. The preset loads UIDONLY, advertises `MESSAGELIMIT=<n>` after login (n is the `messageLimit` option, default 1000) and leaves the MESSAGELIMIT plugin out, as Yahoo does not follow [RFC 9738](https://www.rfc-editor.org/rfc/rfc9738). **Without `ENABLE UIDONLY` nothing is limited**: a mailbox larger than the limit is fetched and searched in full, and `PARTIAL 1:1001` returns 1001 messages. In a session that enabled UIDONLY:

| Command                                                    | Answer                                                                                                                                                                            |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FETCH 1:* (UID)`                                          | `BAD [CLIENTBUG] FETCH Message sequence number is not allowed in current mode`                                                                                                    |
| `STORE 2 +FLAGS (\Flagged)`                                | `BAD [CLIENTBUG] STORE Message sequence number based write is not supported on this mailbox`                                                                                      |
| `SEARCH ALL`                                               | `BAD [CLIENTBUG] SEARCH Command is not supported on this IMAP server`                                                                                                             |
| `UID SEARCH 1:2`                                           | `NO [SERVERBUG] UID SEARCH Server error - Please try again later`                                                                                                                 |
| UID FETCH of more than n messages, without PARTIAL         | the n newest messages, then `NO [LIMIT] UID FETCH has partial results.`                                                                                                           |
| UID SEARCH with more than n matches, without PARTIAL       | `* SEARCH` with the n highest UIDs in ascending order, then `NO [LIMIT] UID SEARCH has partial results.`                                                                          |
| UID SEARCH with `ALL` in a mailbox of more than n messages | every match (the n highest when there are more), then `NO [LIMIT] UID SEARCH has partial results.`, also when fewer than n matched                                                |
| `UID FETCH 1:* (UID) (PARTIAL 1001:2000)`                  | `BAD [CLIENTBUG] UID FETCH Valid partial range starts with 1 and is below MESSAGELIMIT. Example: (PARTIAL 1:1000) OR (PARTIAL -1:-1000)`, the same with `UID SEARCH` for a search |
| `UID FETCH 1:* (UID) (PARTIAL 1:1001)`                     | `BAD [CLIENTBUG] UID FETCH exceeds the maximum 1000 message limit`                                                                                                                |
| `UID FETCH 1,3,5:9 (UID) (PARTIAL 1:1000)`                 | `BAD [CLIENTBUG] UID FETCH Multiple sequence ranges are not valid for partial`. Without PARTIAL such a set works                                                                  |

The numbers in the texts follow the `messageLimit` option. Other commands with message numbers (COPY, MOVE, SORT) get the `BAD [UIDREQUIRED]` of the UIDONLY plugin, they were not tried on Yahoo.

The limit counts messages, not the span of a UID range: `UID SEARCH SEEN UID 878:112863` works when at most n messages match, and so does a UID FETCH of n explicit UIDs. Paging is done with the UID range: `UID FETCH <next>:* (items) (PARTIAL 1:1000)`, where `<next>` is the last UID of the previous page plus one, and `UID SEARCH RETURN (PARTIAL 1:1000) UID <next>:*` (see `yahoo-partial` for what a paged search does with other keys; without that preset the PARTIAL plugin answers with ESEARCH). `UID FETCH 5000:* ...` past the end still returns the last message, the usual `n:*` rule.

UIDFETCH responses always carry the UID item, also when the client did not ask for it:

```text
C: A4 UID STORE 2 +FLAGS (\Flagged)
S: * 2 UIDFETCH (FLAGS (\Flagged) UID 2)
S: A4 OK UID STORE completed
C: A5 UID MOVE 2 Archive
S: * OK [COPYUID 1 2 1] Copied
S: * VANISHED 2
S: A5 OK Done
```

With `yahoo-expunge-on-delete`, `UID STORE 3 +FLAGS (\Deleted)` answers `* 3 UIDFETCH (FLAGS (\Deleted) UID 3)`, `* VANISHED 3` and `* 4 EXISTS`. With `yahoo-late-notifications`, IDLE delivers `* 5 EXISTS`, `* 4 UIDFETCH (UID 4 FLAGS (\Flagged))` and no VANISHED for the deletes of other sessions.

Assumption: what Yahoo does with a UID STORE, UID COPY or UID MOVE of more than n messages could not be observed. The preset processes the n newest messages and answers `NO [LIMIT] UID STORE has partial results.` (`UID COPY`, `UID MOVE`). UID EXPUNGE is not limited.

### yahoo-capabilities

Loads the plugins behind Yahoo's capability list (ID, MOVE, NAMESPACE, UIDPLUS, LITERAL+, UNSELECT, OBJECTID, IDLE, ENABLE, UIDONLY, LIST-EXTENDED, LIST-STATUS, SPECIAL-USE, PARTIAL, APPENDLIMIT) and adds the capabilities no plugin stands for: `CHILDREN`, `XYMHIGHESTMODSEQ`, `X-MSG-EXT` and `X-UIDONLY`. These four are names only, nothing is implemented behind them. Yahoo has no ESEARCH, CONDSTORE or QRESYNC, so leave those out of `plugins`.

After login Yahoo sends:

```text
* CAPABILITY IMAP4rev1 ID MOVE NAMESPACE XYMHIGHESTMODSEQ UIDPLUS LITERAL+ CHILDREN UNSELECT X-MSG-EXT OBJECTID IDLE ENABLE UIDONLY X-UIDONLY LIST-EXTENDED LIST-STATUS SPECIAL-USE MESSAGELIMIT=1000 PARTIAL APPENDLIMIT=41697280 COMPRESS=DEFLATE
```

`quirks: ['yahoo']` gives the same set in another order, with three differences to settle in the options: `MESSAGELIMIT=<n>` comes from `yahoo-uidonly` and the `messageLimit` option, `APPENDLIMIT` has a value with `appendLimit: 41697280`, and `COMPRESS=DEFLATE` is there when `plugins` lists COMPRESS (the preset does not load it, as it does not work in the browser build). Like on Yahoo, MESSAGELIMIT and COMPRESS are only sent after login. `yahoo-partial` takes ESEARCH off the list.

### m365-throttle

Microsoft 365 refuses commands it is throttling with a tagged BAD. Many clients treat BAD as a protocol error of their own and give up or reconnect, where they should wait and send the command again. The preset refuses 1 in 10 commands, except LOGOUT. Any other command can be hit, LOGIN included, so the client's login code needs the retry too.

With `scriptSeed: 5` the fifth command was throttled. This run used an INBOX with two messages, the storage of the [scripted faults cookbook](./scripted-faults.md#cookbook):

```text
S: * OK ImapKit ready for rumble
C: A1 LOGIN testuser testpass
S: A1 OK User logged in
C: A2 SELECT INBOX
S: * FLAGS (\Answered \Flagged \Draft \Deleted \Seen)
S: * OK [PERMANENTFLAGS (\Answered \Flagged \Draft \Deleted \Seen \*)] Flags permitted
S: * 2 EXISTS
S: * 0 RECENT
S: * OK [UNSEEN 1] First unseen message
S: * OK [UIDVALIDITY 1] UIDs valid
S: * OK [UIDNEXT 3] Predicted next UID
S: A2 OK [READ-WRITE] Completed
C: A3 NOOP
S: A3 OK Completed
C: A4 FETCH 1 (FLAGS)
S: * 1 FETCH (FLAGS ())
S: A4 OK FETCH Completed
C: A5 FETCH 2 (FLAGS)
S: A5 BAD Request is throttled. Suggested Backoff Time: 1000 milliseconds
C: A6 FETCH 2 (FLAGS)
S: * 2 FETCH (FLAGS ())
S: A6 OK FETCH Completed
C: A7 LOGOUT
S: * BYE LOGOUT received
S: A7 OK Completed
[connection closed]
```

A throttled command did not run: a throttled LOGIN leaves the session unauthenticated, a throttled STORE changes no flags.

### no-uidplus and no-move

These presets leave plugins out. The client has to work without APPENDUID, COPYUID and UID EXPUNGE ([RFC 4315](https://www.rfc-editor.org/rfc/rfc4315)), and without MOVE ([RFC 6851](https://www.rfc-editor.org/rfc/rfc6851)), falling back to COPY, STORE `\Deleted` and EXPUNGE. With `plugins: ['IDLE', 'MOVE', 'UIDPLUS']` and `quirks: ['no-move', 'no-uidplus']`:

```text
C: A2 CAPABILITY
S: * CAPABILITY IMAP4rev1 IDLE
S: A2 OK Completed
C: A3 SELECT INBOX
...
S: A3 OK [READ-WRITE] Completed
C: A4 MOVE 1 INBOX
S: A4 BAD Invalid command MOVE
```

## Repeatable runs with scriptSeed

`james-late-fetch` and `m365-throttle` decide with [`chance`](./scripted-faults.md#matchers). The random numbers come from the `scriptSeed` option (`--script-seed`, `IMAPKIT_SCRIPT_SEED`): with the same seed and a client that sends the same commands in the same order, every run gets the same faults. Without a seed, each server picks a random one.

All `chance` rules of a server, from presets and from your own rules, draw from the same sequence, in the order the events happen. A client that sends one more command, or two sessions that race, shift which commands get hit. See [Repeatable tests](./repeatable-tests.md).

## Presets as data

The presets are exported, so you can read what they do and copy one when it does not fit:

```javascript
import { quirks } from 'imapkit';
// CommonJS: const { quirks } = require('imapkit');

console.log(Object.keys(quirks));
// [ 'james-fetchgroup', 'james-late-fetch', 'yahoo-quoted-sections', 'yahoo-append-leak', ..., 'm365-throttle', 'no-uidplus', 'no-move' ]

console.log(quirks['james-late-fetch']);
// {
//   description: 'Apache James: now and then (1 in 4) a FETCH response comes after the tagged OK of its command',
//   rules: [ { on: 'response', command: [ 'FETCH', 'UID FETCH' ], untagged: true, chance: 0.25, defer: 'tagged' } ]
// }
```

Each preset has a `description`, and any of `rules` (script rules), `removePlugins` (plugin names), `plugins` (plugin names and plugin functions it loads) and `includes` (other presets). The TypeScript type is `Quirk`. To change a Yahoo preset, pass its plugin functions in the `plugins` option yourself: `plugins: quirks['yahoo-fetch-order'].plugins`.

To change a preset, copy its rules into the `script` option instead of naming it in `quirks`:

```javascript
import imapkit, { quirks } from 'imapkit';

// late FETCH responses half of the time, and only for UID FETCH
const server = imapkit({
    scriptSeed: 1,
    script: quirks['james-late-fetch'].rules.map(rule => ({ ...rule, command: 'UID FETCH', chance: 0.5 }))
});
```

## Writing your own preset

A preset is nothing more than script rules and a list of plugins, so a quirk of a server you meet in the field becomes a few lines of configuration. Keep the rules in one place and spread them into the `script` option, leaving the plugins out of `plugins` yourself:

```javascript title="test/quirks/legacy-server.js"
// a server that answers NOOP with BAD now and then, sends LIST names as literals,
// and has no IDLE
export const legacyServer = {
    rules: [
        { on: 'command', command: 'NOOP', chance: 0.2, send: '$TAG BAD Try again\r\n' },
        { on: 'response', command: 'LIST', untagged: true, literals: true }
    ],
    plugins: ['MOVE', 'UIDPLUS'] // IDLE left out
};
```

```javascript
import imapkit from 'imapkit';
import { legacyServer } from './quirks/legacy-server.js';

const server = imapkit({ plugins: legacyServer.plugins, script: legacyServer.rules, scriptSeed: 7 });
```

For the command line, write the rules as JSON (strings for `match` and `send`, no functions) and pass the file with `--script`. Rules that need `mutate`, like `james-fetchgroup` and `yahoo-quoted-sections`, work only from JavaScript.
