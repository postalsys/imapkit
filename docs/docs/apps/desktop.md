---
title: ImapKit Desktop
sidebar_label: ImapKit Desktop
description: Download ImapKit Desktop for Windows, the Mac or Linux, a mock IMAP and SMTP server with a live protocol log, a mail view and a BODYSTRUCTURE editor, and learn how to use it.
---

import TabItem from '@theme/TabItem';
import PlatformTabs from '@site/src/components/PlatformTabs';

# ImapKit Desktop

ImapKit Desktop is a mock mail server for testing email clients and apps that send or read mail, for Windows, the Mac and Linux. It runs ImapKit for IMAP and an SMTP server that delivers into the same mailboxes, and shows everything that happens in a native app: which clients are connected, every line of the protocol they speak, the mail in the mailboxes, and each message the way IMAP describes it to a client. A built-in plaintext client lets you type IMAP and SMTP commands yourself.

It is free and open source under the MIT license, the source code is at [postalsys/imapkit-desktop](https://github.com/postalsys/imapkit-desktop). The download links always get the latest release; release notes and earlier versions are on the [releases page](https://github.com/postalsys/imapkit-desktop/releases).

## Download

<PlatformTabs>
<TabItem value="windows" label="Windows">

<div className="margin-vert--md"><a className="button button--primary button--lg" href="https://github.com/postalsys/imapkit-desktop/releases/latest/download/ImapKitDesktop-Setup.exe">Download for Windows</a></div>

**Requirements:** Windows 10 1809 or newer, or Windows 11, 64-bit (x64). Message bodies are shown with the Microsoft Edge WebView2 runtime, which is part of Windows 11 and comes with Windows Update on Windows 10.

**Installing:** run `ImapKitDesktop-Setup.exe`. It installs for the current user without administrator rights, into `%LOCALAPPDATA%\Programs\ImapKit Desktop`, with a Start menu shortcut and an entry in Installed apps. The setup, the app and the uninstaller are signed by **Postal Systems OÜ**. `ImapKitDesktop-Setup.exe /S` installs silently.

**Updating:** running the setup of a newer version updates the installed app in place. A running copy is closed first and saves its mailboxes, and your mailboxes and settings are kept.

**Uninstalling:** remove ImapKit Desktop in Installed apps. The uninstaller asks whether to delete the mailboxes and settings too.

![ImapKit Desktop on Windows, the Overview section](/img/desktop/win-overview.png)

</TabItem>
<TabItem value="mac" label="Mac">

<div className="margin-vert--md"><a className="button button--primary button--lg" href="https://github.com/postalsys/imapkit-desktop/releases/latest/download/ImapKitDesktop.dmg">Download for Mac</a></div>

**Requirements:** macOS 26 or newer on a Mac with Apple silicon.

**Installing:** open `ImapKitDesktop.dmg` and drag ImapKit Desktop to Applications. The app is signed with the Developer ID of **Postal Systems OÜ** and notarized by Apple, so it opens without warnings.

**Updating:** drag the app of a newer version to Applications to replace the old one. Your mailboxes and settings are kept.

**Uninstalling:** move the app to the Trash. The mailboxes and settings stay in `~/Library/Application Support/ImapKit Desktop` until you delete that folder.

![ImapKit Desktop on the Mac, the Overview section](/img/desktop/mac-overview.png)

</TabItem>
<TabItem value="linux" label="Linux">

<div className="margin-vert--md"><a className="button button--primary button--lg margin-right--sm margin-bottom--sm" href="https://github.com/postalsys/imapkit-desktop/releases/latest/download/ImapKitDesktop-amd64.deb">.deb for x86_64</a><a className="button button--primary button--lg margin-right--sm margin-bottom--sm" href="https://github.com/postalsys/imapkit-desktop/releases/latest/download/ImapKitDesktop-arm64.deb">.deb for arm64</a><a className="button button--secondary button--lg margin-right--sm margin-bottom--sm" href="https://github.com/postalsys/imapkit-desktop/releases/latest/download/ImapKitDesktop-linux-x86_64.tar.gz">.tar.gz for x86_64</a><a className="button button--secondary button--lg margin-bottom--sm" href="https://github.com/postalsys/imapkit-desktop/releases/latest/download/ImapKitDesktop-linux-arm64.tar.gz">.tar.gz for arm64</a></div>

**Requirements:** x86_64 or arm64, with GTK 4, libadwaita and WebKitGTK 6 from the distribution. The `.deb` is for Debian 13, Ubuntu 26.04 and newer.

**Installing the .deb:** `sudo apt install ./ImapKitDesktop-amd64.deb` (or `-arm64.deb`) installs the app into `/usr/lib/imapkit-desktop` with the libraries it needs. Installing the `.deb` of a newer version updates it, `sudo apt remove imapkit-desktop` removes it.

**Installing the tarball,** on other distributions or without administrator rights: unpack it and run `./install.sh`. It installs into `~/.local` (or `$PREFIX`) with a menu entry. When a library is missing it installs nothing and says which packages to install, for apt, dnf, pacman and zypper. `~/.local/lib/imapkit-desktop/uninstall.sh` removes it again.

![ImapKit Desktop on Linux, the Overview section](/img/desktop/linux-overview.png)

</TabItem>
</PlatformTabs>

Every package brings its own Node.js, nothing else needs to be installed. Each release also has a `hashes.txt` with the SHA-256 checksum of every download, signed with the Postal Systems release GPG key, if you want to check one. **Check for updates** tells you when a newer version is out and offers the download for your platform.

The app comes with a few open source libraries, each under its own permissive license. **Third-party notices** shows their license texts.

## Getting started

The server starts as soon as the app opens. With the default settings it listens on this computer only:

| Service                | Address          | Security          |
| ---------------------- | ---------------- | ----------------- |
| IMAP                   | `localhost:1143` | STARTTLS, or none |
| IMAP with implicit TLS | `localhost:1993` | SSL/TLS           |
| SMTP                   | `localhost:1025` | STARTTLS, or none |

Log in to IMAP as `testuser` with the password `testpass`. The **Overview** section lists the settings to enter in an email client, each with a Copy button, and Copy all puts them all on the clipboard.

The certificate is self-signed for `localhost`, so an email client asks you to accept it the first time, or needs its certificate check turned off for this server.

Then:

1. Add the account to the email client or point your app at the server.
2. Open **Connections** to watch the client log in, select mailboxes and fetch messages.
3. Send a message through the SMTP port and see it arrive in **Messages**, and in the email client.

## The window

A sidebar on the left shows the state of the server at the top, Running or Stopped with a Start or Stop button and where IMAP listens, and the sections in three groups. Ctrl+1 to Ctrl+4 select Overview, Connections, Messages and Client, Ctrl+R starts or restarts the server and Ctrl+. stops it; on the Mac these keys use Command.

The menu commands this page names are in the menu bar on Windows and the Mac (Check for updates and Settings in the ImapKit Desktop menu on the Mac), and in the main menu of the header bar on Linux.

Settings that need a restart show a bar at the top: "Restart the server to apply the changes. Connected clients are disconnected." with **Restart** and **Discard**. Mailboxes are kept over a restart.

### Server

- **Overview:** the email client settings, and where the server listens: Listen on (this computer only, `127.0.0.1`, or all network interfaces, `0.0.0.0`, to test from a phone, a virtual machine or another computer), the IMAP port, and the IMAPS and SMTP ports, each with a switch.
- **Accounts:** the test accounts and their passwords. Every account has mailboxes of its own. The first account receives incoming mail that names no account.
- **Extensions:** the IMAP capabilities the server advertises, with what each does and a search field. Turn an extension off to see how a client copes without it. An extension another one needs is switched on with it. See [Extensions](../extensions/overview.md).
- **Limits & ID:** the largest message, a quota for storage and messages, the messages per command and the largest literal, each naming the extension that enforces it. Below them the answer to the ID command, which is `ID NIL` unless you turn it on and fill in fields like `name` and `version`.
- **Faults:** [quirk presets](../faults/quirk-presets.md) that make the server behave like a known real server, and [script rules](../faults/scripted-faults.md) that make it misbehave on purpose, like dropping the connection or answering slowly.
- **SMTP:** rules for testing how an app handles refused mail. **Require a login** answers `530` to a client that sends without logging in. The largest message is advertised with `SIZE`, larger mail gets `552`. **Rejected recipients** are addresses that `RCPT TO` refuses with the reply code and text you choose, `*` matches anything, so `*@blocked.test` refuses a whole domain.
- **OAuth:** a test [OAuth 2.0 and OpenID Connect provider](../guides/oauth.md), so an email client can sign in through the browser without a real Google or Microsoft account. A sign-in asks on a consent page, or is always allowed or always denied; the outcome of the next sign-in only can be queued, to test the error paths of a client. Set the access token lifetime short to test how a client refreshes tokens. The clients start with `imapkit`, `imapkit-approve` (always allows) and `imapkit-deny` (always denies); add the client ID your app uses. Issued tokens can be expired or revoked while clients use them. The ID token names the account by its user name, so add a test account named like an address, such as `alice@example.com`.
- **REST API:** turns on the [REST API](../rest-api/overview.md) of ImapKit, so a test script can change the mailboxes while the app runs.

### Connections

The IMAP and SMTP sessions, with the user, the state, the selected mailbox and whether the connection is encrypted. Closed sessions stay in the list, grayed out, until you clear them. Above the list are the IMAP counters: sessions, logins, commands with how many got `NO` and `BAD`, the 95th percentile of the command latency, and the traffic in and out.

Under it is the protocol log of the selected session, or of all of them, in plain text also when the connection uses TLS or COMPRESS. Client lines and server lines have their own colors. Filter shows only lines that contain a text; Copy, Copy data only and Save take the log with you. **Disconnect** closes the selected session as a server would, and **Send raw data** writes your own line to an IMAP session, like `* OK [ALERT] Maintenance in 5 minutes`, to test how a client handles unexpected responses.

### Messages

Three panes: the folders, the message list and the reading pane. The account picker above the folders picks the test account to show. Changes that clients make show up right away, and changes you make here reach connected clients as changes by another client would.

<PlatformTabs>
<TabItem value="windows" label="Windows">

![The Messages section on Windows with the folders, the list and a message](/img/desktop/win-messages.png)

</TabItem>
<TabItem value="mac" label="Mac">

![The Messages section on the Mac with the folders, the list and a message](/img/desktop/mac-messages.png)

</TabItem>
<TabItem value="linux" label="Linux">

![The Messages section on Linux with the folders, the list and a message](/img/desktop/linux-messages.png)

</TabItem>
</PlatformTabs>

- **The list** sorts by date, sender, subject, size, flagged or unread, has a search field, and flags are set right in the list.
- **The reading pane** shows HTML messages locked down: scripts do not run, and pictures from the internet are blocked until you click the bar above the message. Quoted reply history and forwarded messages are folded behind **Show quoted text**. Attachments, embedded images too, can be saved.
- **The toolbar** of the reading pane marks a message read or unread, flags, moves, deletes and saves it as an `.eml` file. **New message** writes a message into a mailbox (nothing is sent), **Import** adds `.eml` files, and you can also drop them onto the list. Folders can be created, renamed and deleted.
- **The layout** follows the width of the window: on a narrower window the folders fold into a picker over the list, and on a narrow one a single pane shows at a time. **Reading pane** in the View menu puts the reading pane on the right, at the bottom or turns it off, **Show folders** hides the folders, and **Focus on message** (Ctrl+Shift+Enter, Command+Shift+Return on the Mac, or a double click) gives the message the whole width.
- **Message, Structure and Source** at the top of the reading pane switch between the message, the [Structure editor](#the-structure-editor) and the raw source with its line numbers.

#### Inbox and Outbox

What happens to mail that arrives over SMTP depends on whether the client logged in:

- **Without a login** the mail counts as incoming mail and is delivered to the **Inbox** of the test account a recipient names (its user name, or the part of the address before `@`), else of the first test account, like mail from the internet.
- **With a login** the client is sending mail, like through the submission server of a mail provider. The message goes to the **Outbox** with its SMTP envelope, Bcc recipients included, and is not delivered anywhere.

So an app under test can send real mail through ImapKit Desktop and you can check what it sent, without any message leaving your computer. Moving an Outbox message into a mailbox delivers it there as if it had arrived, and **Empty Outbox** deletes everything in the Outbox.

### The Structure editor

Structure shows the open message the way IMAP describes it to a client, for developers of email clients who need to see what `FETCH BODYSTRUCTURE` gives and which section number fetches which part.

- **Outline** has one row per part, with its section number in the gutter, the media type in its color, the encoding, the size with a bar scaled to the whole message, and details like the disposition, the file name, the charset and the Content-ID.
- **Wire** is the BODYSTRUCTURE as the server sends it, laid out over lines with syntax colors and the section numbers in the gutter. Dim hints name the positional fields (`size:`, `encoding:`, `disposition:`), **Hints** turns them off. **Copy BODYSTRUCTURE** always copies the plain list.
- **Headers** lists the header fields in their order.

<PlatformTabs>
<TabItem value="windows" label="Windows">

![The Outline of a message with an inline image and a PDF attachment on Windows](/img/desktop/win-structure-outline.png)

![The same message in Wire mode on Windows](/img/desktop/win-structure-wire.png)

</TabItem>
<TabItem value="mac" label="Mac">

![The Outline of a message with an inline image and a PDF attachment on the Mac](/img/desktop/mac-structure-outline.png)

![The same message in Wire mode on the Mac](/img/desktop/mac-structure-wire.png)

</TabItem>
<TabItem value="linux" label="Linux">

![The Outline of a message with an inline image and a PDF attachment on Linux](/img/desktop/linux-structure-outline.png)

![The same message in Wire mode on Linux](/img/desktop/linux-structure-wire.png)

</TabItem>
</PlatformTabs>

Multiparts and embedded messages fold, **Expand all** and **Collapse all** do it for the whole message, and the filter finds parts by type, file name or Content-ID. The **inspector** under the editor shows the FETCH names of the selected part (`BODY[1.2]`, `BODY[1.2.MIME]`) and a ready `UID FETCH` command, each with Copy, and the part's content, **Raw** as `BODY[]` gives it or **Decoded** as `BINARY[]` gives it: text as text, pictures as pictures, anything else as hex.

**Problems** points out what trips clients up, such as a text part without a charset, a `cid:` reference that no part matches, an inline part without a Content-ID, a file name only in the `name` parameter, or an unknown Content-Transfer-Encoding.

To try it, choose **Import sample messages** in the menu of a folder. It adds a set of messages with tricky structures: mixed, alternative and related parts, a forward chain three deep, signed and encrypted messages, a calendar invite, a delivery report, UTF-8 headers, a missing closing boundary and nesting twelve levels deep.

### Client

A plaintext client like `telnet` or `openssl s_client`, for typing IMAP or SMTP commands by hand. It connects to any host and port; the presets fill in the servers of this app.

- **SSL/TLS** starts the connection with TLS. Every certificate is accepted, self-signed and expired ones too, and the session shows the certificate, the verification result, the protocol and the cipher.
- In a plaintext session, sending `STARTTLS` (IMAP `a STARTTLS`, SMTP `STARTTLS`) upgrades the connection to TLS once the server agrees, and shows the same details.
- Type a command and press Enter to send it with CRLF. Up and Down recall earlier lines.

A session with this app's own servers also shows up in Connections, with its protocol log.

## Appearance

ImapKit Desktop follows the system's light or dark mode, or stays in the one you pick: View > Appearance on Windows, the three buttons at the top of the main menu on Linux, and Settings on the Mac. Message previews follow the app; **Show messages as sent** shows them in their own colors, because what a message really looks like is often the point of the test.

<PlatformTabs>
<TabItem value="windows" label="Windows">

![ImapKit Desktop on Windows in dark mode](/img/desktop/win-dark.png)

</TabItem>
<TabItem value="mac" label="Mac">

![ImapKit Desktop on the Mac in dark mode](/img/desktop/mac-dark.png)

</TabItem>
<TabItem value="linux" label="Linux">

![ImapKit Desktop on Linux in dark mode](/img/desktop/linux-dark.png)

</TabItem>
</PlatformTabs>

## Closing the window

ImapKit Desktop is a server, and each platform keeps it running its own way:

| Platform | Closing the window                                                                                                                                                                                                                              |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Windows  | While the server runs, the app goes on in the notification area of the taskbar (on Windows 11 under the ^ arrow until you pin it). Click the icon to open the window, right-click it to stop or start the server or to exit. File > Exit quits. |
| Mac      | The app and the server stay running in the Dock until you quit it.                                                                                                                                                                              |
| Linux    | Closing the window quits the app and stops the server.                                                                                                                                                                                          |

## Where the data is

The mailboxes and settings are saved and survive restarts and updates:

| Platform | Folder                                                                     |
| -------- | -------------------------------------------------------------------------- |
| Windows  | `%APPDATA%\ImapKitDesktop`                                                 |
| Mac      | `~/Library/Application Support/ImapKit Desktop`                            |
| Linux    | `$XDG_DATA_HOME/imapkit-desktop`, usually `~/.local/share/imapkit-desktop` |

- **Export mailboxes** saves the mailboxes and messages as a JSON file in the format of the [`storage` option](../guides/storage.md), so a test suite can start ImapKit with exactly the mailboxes you prepared in the app.
- **Import mailboxes** replaces the mailboxes with such a file.
- **Reset mailboxes** goes back to the mailboxes of a fresh install.

They are in the File menu.

## Help

**The email client can not connect.** Check that the sidebar says Running and that the client uses the same port and security as the Overview section lists. Port 1143 expects STARTTLS or no encryption, port 1993 expects SSL/TLS from the start. Use `localhost` or `127.0.0.1` as the server name.

**The server does not start, the port is in use.** Another program, or another copy of ImapKit Desktop, already listens on that port. Enter a free port in Overview and restart the server.

**The email client warns about the certificate.** That is expected, the certificate is self-signed. Accept it for this server.

**Login fails.** IMAP accepts only the test accounts in Accounts. The protocol log in Connections shows the exact answer the server sent.

**A client on another computer, phone or virtual machine can not connect.** Set Listen on to all network interfaces, restart the server, allow the connections if the firewall asks, and connect to the IP address of the computer the app runs on.

**Message bodies are empty on Windows.** The WebView2 runtime is missing. Install the Evergreen runtime from [Microsoft](https://developer.microsoft.com/microsoft-edge/webview2/) and restart the app.

**Mail sent by my app is not in the Inbox.** The app logged in to SMTP, so its mail is in the Outbox. See [Inbox and Outbox](#inbox-and-outbox).

**Start over with clean mailboxes.** Reset mailboxes, see [Where the data is](#where-the-data-is).

**A limit has no effect.** Most limits need their extension: Limits & ID says next to each one which extension enforces it. Turn it on in Extensions and restart the server.

Found a bug or missing a feature? Open an issue at [postalsys/imapkit-desktop](https://github.com/postalsys/imapkit-desktop/issues). Problems with the IMAP behavior itself belong to [ImapKit](https://github.com/postalsys/imapkit/issues).
