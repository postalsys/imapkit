/**
 * The Yahoo Mail quirk presets (`yahoo-*` in src/quirks.ts). Script rules can not express these, so each preset is a
 * plugin function that the `quirks` option loads after the plugins of the `plugins` option. Everything here was seen
 * on the wire of imap.mail.yahoo.com in December 2026 unless a comment says it is an assumption, the response texts
 * are the ones of that server.
 */

import imapHandler from 'imap-handler';
import { isAtom } from './arguments.js';
import { getPendingTarget } from './commands/append.js';
import { parsePartialRange, selectPartial } from './esearch.js';
import { isEnabled } from './plugins/enable.js';
import { isCandidate } from './plugins/messagelimit.js';
import { isExpungeNotification } from './vanished.js';
import type {
    Attribute,
    Callback,
    CommandHandler,
    CommandRefusal,
    IMAPConnection,
    IMAPResponse,
    IMAPServer,
    LiteralFilter,
    Mailbox,
    Message,
    MessageRange,
    Notification,
    NotifyEvent,
    ParsedCommand,
    Plugin
} from './types.js';

/** The only flags the server stores, any other keyword is refused (APPEND) or dropped (STORE) */
const YAHOO_FLAGS = ['\\Answered', '\\Deleted', '\\Draft', '\\Flagged', '\\Seen', '$Forwarded', '$Junk', '$NotJunk'];
const KNOWN_FLAGS = new Set(YAHOO_FLAGS.map(flag => flag.toLowerCase()));

/** The plugins that give the capability list of the server, see yahooCapabilities */
const YAHOO_PLUGINS = [
    'ID',
    'MOVE',
    'NAMESPACE',
    'UIDPLUS',
    'LITERAL+',
    'UNSELECT',
    'OBJECTID',
    'IDLE',
    'ENABLE',
    'UIDONLY',
    'LIST-EXTENDED',
    'LIST-STATUS',
    'SPECIAL-USE',
    'PARTIAL',
    'APPENDLIMIT'
];

const DEFAULT_LIMIT = 1000;
const DEFAULT_NOTIFY_DELAY = 100;

type Wrapper = (prevHandler: CommandHandler, connection: IMAPConnection, parsed: ParsedCommand, data: string, callback: Callback) => void;

const atom = (value: string): Attribute => ({ type: 'ATOM', value });
const commandName = (parsed: { command?: string | undefined }) => String(parsed.command || '').toUpperCase();
const isKnownFlag = (flag: unknown) => KNOWN_FLAGS.has(String(flag).toLowerCase());
const isUidonly = (connection: IMAPConnection) => isEnabled(connection, 'UIDONLY');
const isExists = (notification: Notification) => !notification.command && isAtom(notification.attributes && notification.attributes[1], 'EXISTS');
/** The command that runs, SEARCH does not pass it to `server.searchLimits` */
const runningCommand = (connection: IMAPConnection): ParsedCommand | null => (connection._runningCommand && connection._runningCommand.parsed) || null;
/** The search keys at the top level of a query tree, see commands/handlers/search.ts */
const topLevelKeys = (query: any): string[] => query.args.map((arg: any) => String(arg.key));
const clientBug = (text: string): CommandRefusal => ({ command: 'BAD', code: 'CLIENTBUG', text });

/**
 * Wraps the handlers of commands that are loaded
 *
 * @param {Object} server IMAP server
 * @param {Array} commands Command names
 * @param {Function} wrapper `(prevHandler, connection, parsed, data, callback)`
 */
function wrapCommands(server: IMAPServer, commands: string[], wrapper: Wrapper): void {
    commands.forEach(command => {
        const prevHandler = server.getCommandHandler(command) as CommandHandler | undefined;
        if (prevHandler) {
            server.setCommandHandler(command, (connection: IMAPConnection, parsed: ParsedCommand, data: string, callback: Callback) =>
                wrapper(prevHandler, connection, parsed, data, callback)
            );
        }
    });
}

// yahoo-append-leak

/**
 * Reads the flag list of an APPEND whose message literal is about to be sent
 *
 * @param {String} line The command received so far, up to the literal size marker
 * @return {Array|Boolean} flags, or false when the literal is not the message
 */
function pendingAppendFlags(line: string): string[] | false {
    let attributes: Attribute[];
    try {
        attributes = imapHandler.parser(line.replace(/ $/, '')).attributes || [];
    } catch {
        return false;
    }
    if (!attributes.length) {
        // the literal is the mailbox name
        return false;
    }
    return Array.isArray(attributes[1]) ? attributes[1].map((flag: Attribute) => String(flag && flag.value)) : [];
}

/**
 * Answers a line of a leaked literal the way the server answers a command line: the first word is the tag, a line
 * without one gets an untagged BAD, and a line that is a command runs
 *
 * @param {Object} connection IMAP connection
 * @param {String} line Line of the message, without CRLF
 * @return {Boolean} true if the line ran as a command
 */
function runLeakedLine(connection: IMAPConnection, line: string): boolean {
    const words = line.split(' ');
    const tag = words[0];
    if (!tag) {
        connection.sendStatus({ tag: '*' }, line, 'BAD', 'Command has no tag set', 'CLIENTBUG', 'YAHOO LEAK');
        return false;
    }
    let command = (words[1] || '').toUpperCase();
    if (command === 'UID') {
        command += ' ' + (words[2] || '').toUpperCase();
    }
    if (/^[A-Z][A-Z0-9-]*( [A-Z]+)?$/.test(command) && connection.server.getCommandHandler(command)) {
        connection.scheduleCommand(line);
        return true;
    }
    connection.sendStatus({ tag }, line, 'BAD', 'Command is not a valid IMAP command', 'CLIENTBUG', 'YAHOO LEAK');
    return false;
}

/**
 * Makes the session read the octets of a literal as command lines. The CRLF that ends the refused command is the
 * last leaked line, an empty one. Every line is reported with a `quirk` event of the server
 *
 * @param {Object} connection IMAP connection
 * @param {Number} size Size of the literal in octets
 */
function leakLiteral(connection: IMAPConnection, size: number): void {
    let remaining = size;
    connection.inputHandler = (line: string) => {
        remaining -= line.length + 2;
        if (remaining < 0) {
            connection.inputHandler = false;
        }
        const executed = runLeakedLine(connection, line);
        connection.server.emit('quirk', { quirk: 'yahoo-append-leak', session: connection.sessionNumber, line, executed });
    };
}

/**
 * An APPEND with a flag outside the fixed set is refused before the literal, and the server does not read a
 * non-synchronizing literal then: every line of the message is parsed as a command. An APPEND to a missing mailbox
 * is refused with NO [TRYCREATE] after the literal was read
 */
const yahooAppendLeak: Plugin = server => {
    const filter: LiteralFilter = (connection, command, line, size, synchronizing) => {
        const flags = command === 'APPEND' && pendingAppendFlags(line);
        if (!flags || flags.every(isKnownFlag)) {
            return false;
        }
        const path = getPendingTarget(connection, command, line);
        if (typeof path !== 'string' || !server.getMailbox(path)) {
            return false;
        }
        if (!synchronizing) {
            leakLiteral(connection, size);
        }
        return { command: 'BAD', code: 'CLIENTBUG', text: 'APPEND Command arguments invalid', leak: true };
    };
    filter.nonSync = true;
    server.literalFilters.unshift(filter);

    server.outputHandlers.push((connection: IMAPConnection, response: IMAPResponse, description: string, parsed: ParsedCommand, data: string) => {
        const code = response.attributes && response.attributes[0];
        if (
            response.tag !== '*' &&
            response.command === 'NO' &&
            code &&
            code.type === 'SECTION' &&
            isAtom(code.section[0], 'TRYCREATE') &&
            /^[^ ]+ APPEND /i.test(String(data || ''))
        ) {
            response.attributes = [code, { type: 'TEXT', value: 'APPEND error - Folder does not exist or server encountered an error' }];
        }
    });
};

// yahoo-fixed-flags

/**
 * SELECT lists the fixed flag set without `\*`, and STORE only takes these flags. Assumption: STORE drops any other
 * flag silently, this was not seen. A STORE that replaces the flags keeps $NotJunk unless it sets $Junk
 */
const yahooFixedFlags: Plugin = server => {
    const flagList = () => YAHOO_FLAGS.map(atom);

    server.outputHandlers.push((connection: IMAPConnection, response: IMAPResponse, description: string) => {
        if (description === 'SELECT FLAGS' || description === 'EXAMINE FLAGS') {
            response.attributes = [flagList()];
        } else if (description === 'SELECT PERMANENTFLAGS') {
            response.attributes = [{ type: 'SECTION', section: [atom('PERMANENTFLAGS'), flagList()] }, response.attributes[1]];
        }
    });

    wrapCommands(server, ['STORE', 'UID STORE'], (prevHandler, connection, parsed, data, callback) => {
        const attributes = parsed.attributes || [];
        const item = isAtom(attributes[1]) && String(attributes[1].value).match(/^([+-]?)FLAGS(\.SILENT)?$/i);
        if (item && attributes.length === 3 && attributes[2]) {
            const flags = ([] as Attribute[]).concat(attributes[2]).filter(flag => !isAtom(flag) || isKnownFlag(flag.value));
            if (!item[1] && !flags.some(flag => isAtom(flag, '$JUNK') || isAtom(flag, '$NOTJUNK'))) {
                flags.push(atom('$NotJunk'));
            }
            attributes[2] = flags;
        }
        prevHandler(connection, parsed, data, callback);
    });
};

// yahoo-partial

/**
 * PARTIAL without ESEARCH: the PARTIAL result option gives a window of a plain SEARCH response, the other result
 * options are ignored, and a FETCH with a PARTIAL range counted from the end answers newest first. A paged search
 * pages over the messages of its UID key and applies the other search keys to that page, so a page can hold fewer
 * results than its size before the last one. With ALL or a second UID key next to the UID key it finds nothing
 */
const yahooPartial: Plugin = server => {
    delete server.capabilities.ESEARCH;

    // the result options are taken off before the ESEARCH plugin sees them
    wrapCommands(server, ['SEARCH', 'UID SEARCH'], (prevHandler, connection, parsed, data, callback) => {
        const attributes = parsed.attributes || [];
        if (isAtom(attributes[0], 'RETURN') && Array.isArray(attributes[1])) {
            const options: Attribute[] = attributes[1];
            const position = options.findIndex(option => isAtom(option, 'PARTIAL'));
            try {
                parsed.yahooPartial = position >= 0 && parsePartialRange(options[position + 1], true);
            } catch (E) {
                connection.sendStatus(parsed, data, 'BAD', (E as Error).message, false, commandName(parsed) + ' FAILED');
                return callback();
            }
            parsed.attributes = attributes.slice(2);
        }
        prevHandler(connection, parsed, data, callback);
    });

    server.searchLimits.push((connection: IMAPConnection, messages: Message[], query: any) => {
        const parsed = runningCommand(connection);
        if (!parsed || !parsed.yahooPartial) {
            return false;
        }
        const keys = topLevelKeys(query);
        const uidKeys = keys.filter(key => key === 'UID').length;
        if (uidKeys > 1 || (uidKeys && keys.includes('ALL'))) {
            return [];
        }
        // the page is cut from the messages of the UID key, the other keys are checked afterwards
        return selectPartial(
            messages.filter(message => isCandidate(query, message)),
            parsed.yahooPartial
        );
    });

    server.rangeLimits.push(
        (connection: IMAPConnection, parsed: ParsedCommand, range: MessageRange) =>
            !!parsed.partialFetch && parsed.partialFetch.fromEnd && range.slice().reverse()
    );
};
yahooPartial.requires = ['PARTIAL'];

// yahoo-expunge-on-delete

/**
 * Removes messages for the session that deleted them and tells it right away, also during a STORE: EXPUNGE for
 * every message (VANISHED once UIDONLY is enabled), then the new EXISTS. Other sessions are told the usual way
 *
 * @param {Object} connection IMAP connection
 * @param {Object} mailbox Selected mailbox
 * @param {Array} deleted Messages to remove
 */
function expungeAtOnce(connection: IMAPConnection, mailbox: Mailbox, deleted: Message[]): void {
    const removed = new Set(deleted);
    const responses: Notification[] = [];
    connection.getSessionMessages().forEach((message, i) => {
        if (removed.has(message)) {
            responses.push({ tag: '*', notification: true, attributes: [i + 1 - responses.length, atom('EXPUNGE')], message });
        }
    });
    connection.expungeSpecificMessages(mailbox, deleted, true);
    responses.push({ tag: '*', notification: true, attributes: [connection.getSessionMessages().length, atom('EXISTS')] });
    connection.prepareNotifications(responses).forEach(response => connection.send(response, 'YAHOO EXPUNGE'));
}

/** A message that gets \Deleted is expunged by the STORE that set it, there is nothing left for EXPUNGE to remove */
const yahooExpungeOnDelete: Plugin = server => {
    server.outputHandlers.push(
        (connection: IMAPConnection, response: IMAPResponse, description: string, parsed: ParsedCommand, data: string, affected: Message[]) => {
            if (!parsed || response.tag !== parsed.tag || !/^(UID )?STORE COMPLETE$/.test(description) || !Array.isArray(affected)) {
                return;
            }
            const deleted = affected.filter(message => message.flags.includes('\\Deleted'));
            if (connection.selectedMailbox && deleted.length) {
                expungeAtOnce(connection, connection.selectedMailbox, deleted);
            }
        }
    );
};

// yahoo-fetch-order

/** FETCH and STORE answer newest first. A FETCH with a PARTIAL range has its own order, see yahooPartial */
const yahooFetchOrder: Plugin = server => {
    const commands = new Set(['FETCH', 'UID FETCH', 'STORE', 'UID STORE']);
    server.rangeLimits.push(
        (connection: IMAPConnection, parsed: ParsedCommand, range: MessageRange) =>
            commands.has(commandName(parsed)) && !parsed.partialFetch && !parsed.highestFirst && range.slice().reverse()
    );
};

// yahoo-late-notifications

/** What a session was not told yet, or is never told */
interface LateState {
    /** messages another session expunged, the session still counts them until it selects the mailbox again */
    ghosts: Message[];
    /** notifications of other sessions that wait for the delay */
    held: Notification[];
    /** notifications whose delay is over, they go out as one burst the next time the session is sent notifications */
    due: Notification[];
    timer: ReturnType<typeof setTimeout> | null;
}

const ghostsBelow = (state: LateState, uid: number) => state.ghosts.filter(ghost => ghost.uid < uid).length;

/**
 * Numbers the EXPUNGE and EXISTS responses of the session's own changes by the stale message list of the session
 *
 * @param {Object} command Notification, it is shared with other sessions and stays as it is
 * @param {Object} state Late state of the session
 * @return {Object} the notification to queue
 */
function staleNumbers(command: Notification, state: LateState): Notification {
    if (!state.ghosts.length || !(isExists(command) || isExpungeNotification(command))) {
        return command;
    }
    const shift = isExists(command) ? state.ghosts.length : ghostsBelow(state, command.message!.uid);
    return Object.assign({}, command, { attributes: [command.attributes[0] + shift, command.attributes[1]] });
}

/**
 * Queues what is due as one burst, whatever order the changes happened in and however many delays they took: EXISTS
 * when there are new messages, then one FETCH with UID and FLAGS for every new and every changed message, in UID order
 *
 * @param {Object} connection IMAP connection
 * @param {Object} state Late state of the session
 */
function queueBurst(connection: IMAPConnection, state: LateState): void {
    const due = state.due.splice(0);
    if (!due.length || !connection.selectedMailbox) {
        return;
    }
    const fresh = due.filter(isExists).map(command => command.message as Message);
    const changed = due.flatMap(command => command.flagUpdate || []);
    const messages = [...new Set(fresh.concat(changed))].filter(message => !message.ghost).sort((a, b) => a.uid - b.uid);
    const burst: Notification[] = [];
    if (fresh.length) {
        burst.push({ tag: '*', notification: true, attributes: [connection.getSessionMessages().length, atom('EXISTS')], message: fresh[fresh.length - 1] });
    }
    if (messages.length) {
        burst.push({ tag: '*', notification: true, flagUpdate: messages });
    }
    connection.notificationQueue.push(...burst, ...due.filter(command => !isExists(command) && !command.flagUpdate));
}

/**
 * Ends the delay of the held notifications of a session. An idling session gets them right away, any other one
 * with its next command
 *
 * @param {Object} connection IMAP connection
 * @param {Object} state Late state of the session
 */
function releaseHeld(connection: IMAPConnection, state: LateState): void {
    clearTimeout(state.timer || undefined);
    state.timer = null;
    state.due.push(...state.held.splice(0));
    if (connection.directNotifications && connection.isOpen()) {
        // the timer runs outside of any command, the store of the session has to be in scope
        connection.inStore(() => connection.processNotifications());
    }
}

/**
 * Takes a notification of another session: an expunge is never reported, the rest waits for the delay
 *
 * @param {Object} connection IMAP connection
 * @param {Object} state Late state of the session
 * @param {Object} command Notification
 * @param {Number} delay Milliseconds to wait
 */
function holdNotification(connection: IMAPConnection, state: LateState, command: Notification, delay: number): void {
    if (isExpungeNotification(command)) {
        // a message that came and went before it was reported is never mentioned
        const list = [state.held, state.due].find(waiting => waiting.some(held => isExists(held) && held.message === command.message));
        if (list) {
            list.splice(
                list.findIndex(held => isExists(held) && held.message === command.message),
                1
            );
        } else {
            state.ghosts.push(command.message as Message);
        }
        return;
    }
    if (isExists(command) && !command.message) {
        // the message count after the expunges of the other session
        return;
    }
    state.held.push(command);
    if (!state.timer) {
        state.timer = setTimeout(() => releaseHeld(connection, state), delay);
        state.timer.unref?.();
    }
}

/**
 * Gives a session its stale view: the message list keeps the messages other sessions expunged, so message
 * numbers and counts stay as the client knows them. UID commands do not find these messages
 *
 * @param {Object} connection IMAP connection
 * @param {Object} state Late state of the session
 */
function keepStaleView(connection: IMAPConnection, state: LateState): void {
    const getSessionMessages = connection.getSessionMessages;
    connection.getSessionMessages = function () {
        const messages = getSessionMessages.call(this);
        if (!state.ghosts.length) {
            return messages;
        }
        const known = new Set(messages);
        return messages.concat(state.ghosts.filter(ghost => !known.has(ghost))).sort((a, b) => a.uid - b.uid);
    };

    const getMessageRange = connection.getMessageRange;
    connection.getMessageRange = function (range: string | number | null | undefined, isUid: boolean) {
        const result = getMessageRange.call(this, range, isUid);
        return isUid && state.ghosts.length ? result.filter(entry => !state.ghosts.includes(entry[1])) : result;
    };
}

/**
 * Reads the delay of yahoo-late-notifications from the "quirkOptions" server option
 *
 * @param {Object} server IMAP server
 * @return {Number} milliseconds
 */
function getNotifyDelay(server: IMAPServer): number {
    const options = server.options.quirkOptions || {};
    const delay = options.notifyDelay === undefined ? DEFAULT_NOTIFY_DELAY : options.notifyDelay;
    if (!Number.isSafeInteger(delay) || delay < 0) {
        throw new TypeError('Invalid quirkOptions.notifyDelay option, expecting a non-negative integer');
    }
    return delay;
}

/**
 * A session is never told about the messages another session expunged, until it selects the mailbox again. New
 * messages and flag changes of other sessions arrive after a delay, in one burst
 */
const yahooLateNotifications: Plugin = server => {
    const delay = getNotifyDelay(server);

    const reset = (connection: IMAPConnection) => {
        const state: LateState | undefined = connection.yahooLate;
        if (state) {
            clearTimeout(state.timer || undefined);
            state.timer = null;
            state.held.length = 0;
            state.due.length = 0;
            state.ghosts.length = 0;
        }
    };

    server.connectionHandlers.push((connection: IMAPConnection) => {
        const state: LateState = { ghosts: [], held: [], due: [], timer: null };
        connection.yahooLate = state;

        const queueNotification = connection.queueNotification;
        connection.queueNotification = function (command: Notification, notification?: NotifyEvent) {
            if (!notification || notification.origin === this) {
                return queueNotification.call(this, staleNumbers(command, state), notification);
            }
            holdNotification(this, state, command, delay);
        };

        // what is due joins the queue as one burst when the session is sent its notifications
        const processNotifications = connection.processNotifications;
        connection.processNotifications = function (...args) {
            queueBurst(this, state);
            return processNotifications.apply(this, args);
        };

        keepStaleView(connection, state);
        // no RECENT after the late EXISTS
        connection.sendRecent = () => {};
    });

    // the flag changes are numbered by the current message list, see IMAPConnection#sendFlagUpdate
    server.outputHandlers.push(
        (connection: IMAPConnection, response: IMAPResponse, description: string, parsed: ParsedCommand, data: string, message: Message) => {
            const state: LateState | undefined = connection.yahooLate;
            if (description === 'FLAG NOTIFICATION' && state && state.ghosts.length && message) {
                response.attributes[0] += ghostsBelow(state, message.uid);
            }
        }
    );

    // UID SEARCH works on the mailbox as it is, like the other UID commands
    server.searchLimits.push((connection: IMAPConnection, messages: Message[]) => {
        const state: LateState | undefined = connection.yahooLate;
        const parsed = runningCommand(connection);
        return (
            !!state && state.ghosts.length > 0 && !!parsed && /^UID /.test(commandName(parsed)) && messages.filter(message => !state.ghosts.includes(message))
        );
    });

    // ends the delay for every session, so that a test does not have to wait for it (or can run with a long delay
    // and decide itself when the notifications arrive)
    server.control.register('flushLateNotifications', () => {
        let sessions = 0;
        for (const connection of server.connections) {
            const state: LateState | undefined = connection.yahooLate;
            if (state && state.held.length) {
                sessions++;
                releaseHeld(connection, state);
            }
        }
        return sessions;
    });

    wrapCommands(server, ['SELECT', 'EXAMINE', 'CLOSE', 'UNSELECT'], (prevHandler, connection, parsed, data, callback) => {
        reset(connection);
        prevHandler(connection, parsed, data, callback);
    });
    server.resetHandlers.push(reset);
};

// yahoo-uidonly

const SEQUENCE_REFUSALS: Record<string, string> = {
    FETCH: 'FETCH Message sequence number is not allowed in current mode',
    STORE: 'STORE Message sequence number based write is not supported on this mailbox',
    SEARCH: 'SEARCH Command is not supported on this IMAP server'
};

/** The commands that only process the newest messages once UIDONLY is enabled, COPY and MOVE are an assumption */
const LIMITED_COMMANDS = new Set(['UID FETCH', 'UID STORE', 'UID COPY', 'UID MOVE']);

/**
 * Reads the message limit from the "messageLimit" server option, like the MESSAGELIMIT plugin
 *
 * @param {Object} server IMAP server
 * @return {Number} limit
 */
function getMessageLimit(server: IMAPServer): number {
    const limit = 'messageLimit' in server.options ? server.options.messageLimit : DEFAULT_LIMIT;
    if (!Number.isSafeInteger(limit) || (limit as number) < 1) {
        throw new TypeError('Invalid messageLimit option, expecting a positive integer');
    }
    return limit as number;
}

/**
 * Finds the PARTIAL range of a UID FETCH (fetch modifier) or a UID SEARCH (result option)
 *
 * @param {String} command Upper case command name
 * @param {Array} attributes Parsed arguments
 * @return {Object|undefined} the argument of PARTIAL
 */
function partialArgument(command: string, attributes: Attribute[]): Attribute | undefined {
    const list = command === 'UID FETCH' ? attributes[2] : isAtom(attributes[0], 'RETURN') && attributes[1];
    if (!Array.isArray(list)) {
        return undefined;
    }
    const position = list.findIndex(item => isAtom(item, 'PARTIAL'));
    return position >= 0 ? list[position + 1] : undefined;
}

/**
 * Checks the PARTIAL range of a UID FETCH or UID SEARCH in a UIDONLY session: one range of UIDs only, a page that
 * starts at 1 or -1 and is not longer than the limit
 *
 * @param {String} command Upper case command name
 * @param {Object} parsed Parsed command
 * @param {Number} limit Message limit
 * @return {Object|Boolean} the refusal, or false
 */
function partialRefusal(command: string, parsed: ParsedCommand, limit: number): CommandRefusal | false {
    const attributes = parsed.attributes || [];
    const argument = (command === 'UID FETCH' || command === 'UID SEARCH') && partialArgument(command, attributes);
    if (!argument) {
        return false;
    }
    let range;
    try {
        range = parsePartialRange(argument, true);
    } catch {
        // the PARTIAL plugin answers an invalid range
        return false;
    }
    if (command === 'UID FETCH' && String(attributes[0] && attributes[0].value).includes(',')) {
        return clientBug(command + ' Multiple sequence ranges are not valid for partial');
    }
    if (range.from !== 1) {
        return clientBug(
            command + ' Valid partial range starts with 1 and is below MESSAGELIMIT. Example: (PARTIAL 1:' + limit + ') OR (PARTIAL -1:-' + limit + ')'
        );
    }
    return range.to > limit && clientBug(command + ' exceeds the maximum ' + limit + ' message limit');
}

/**
 * UIDONLY the way the server does it, in sessions that enabled UIDONLY: its own refusals for message sequence
 * numbers, a message limit that cuts UID FETCH and UID SEARCH to the newest messages with NO [LIMIT], and PARTIAL
 * pages that have to start at 1 or -1. Without ENABLE UIDONLY nothing is limited. Replaces the MESSAGELIMIT plugin.
 * Assumption: UID STORE, UID COPY and UID MOVE of more messages process the newest ones and answer NO [LIMIT] too
 */
const yahooUidonly: Plugin = server => {
    const limit = getMessageLimit(server);
    // the capability is only sent after login
    server.registerCapability('MESSAGELIMIT=' + limit, (connection: IMAPConnection) => connection.state !== 'Not Authenticated');
    // UIDFETCH responses always have the UID data item, see the UIDONLY plugin
    server.uidfetchKeepsUid = true;

    // before the check of the UIDONLY plugin, which answers BAD [UIDREQUIRED]
    server.commandChecks.unshift((connection: IMAPConnection, parsed: ParsedCommand) => {
        if (!isUidonly(connection)) {
            return false;
        }
        const command = commandName(parsed);
        if (Object.hasOwn(SEQUENCE_REFUSALS, command)) {
            return clientBug(SEQUENCE_REFUSALS[command]);
        }
        if (command === 'UID SEARCH' && connection.usesSequenceNumbers(parsed)) {
            return { command: 'NO', code: 'SERVERBUG', text: 'UID SEARCH Server error - Please try again later' };
        }
        return partialRefusal(command, parsed, limit);
    });

    server.rangeLimits.push((connection: IMAPConnection, parsed: ParsedCommand, range: MessageRange) => {
        if (!isUidonly(connection) || !LIMITED_COMMANDS.has(commandName(parsed)) || parsed.partialFetch || range.length <= limit) {
            return false;
        }
        // the range may be in either order, see yahooFetchOrder
        const lowest = range.map(entry => entry[1].uid).sort((a, b) => b - a)[limit - 1];
        parsed.yahooLimited = true;
        return range.filter(entry => entry[1].uid >= lowest);
    });

    // a UID SEARCH with ALL counts the messages of the mailbox, not the matches: it sends its matches and NO [LIMIT]
    server.searchLimits.push((connection: IMAPConnection, messages: Message[], query: any) => {
        const parsed = runningCommand(connection);
        const counted = !!parsed && isUidonly(connection) && commandName(parsed) === 'UID SEARCH' && !parsed.yahooPartial && messages.length > limit;
        if (counted && topLevelKeys(query).includes('ALL')) {
            parsed.yahooLimited = true;
        }
        return false;
    });

    server.outputHandlers.push((connection: IMAPConnection, response: IMAPResponse, description: string, parsed: ParsedCommand) => {
        if (!parsed || !isUidonly(connection)) {
            return;
        }
        const command = commandName(parsed);
        const isSearch = response.tag === '*' && response.command === 'SEARCH' && command === 'UID SEARCH';
        if (isSearch && !response.skipResponse && !parsed.yahooPartial && Array.isArray(response.attributes)) {
            // the highest UIDs, in ascending order
            const uids = response.attributes.filter(value => typeof value === 'number').sort((a, b) => a - b);
            if (uids.length > limit) {
                response.attributes = uids.slice(-limit);
                parsed.yahooLimited = true;
            }
        } else if (parsed.yahooLimited && response.tag === parsed.tag && response.command === 'OK') {
            parsed.yahooLimited = false;
            response.command = 'NO';
            response.attributes = [
                { type: 'SECTION', section: [atom('LIMIT')] },
                { type: 'TEXT', value: command + ' has partial results.' }
            ];
        }
    });
};
yahooUidonly.requires = ['UIDONLY'];

// yahoo-capabilities

/** The capabilities of the server that no plugin stands for, and COMPRESS=DEFLATE (when loaded) only after login */
const yahooCapabilities: Plugin = server => {
    ['CHILDREN', 'XYMHIGHESTMODSEQ', 'X-MSG-EXT', 'X-UIDONLY'].forEach(name => server.registerCapability(name));
    if (server.capabilities['COMPRESS=DEFLATE']) {
        server.registerCapability('COMPRESS=DEFLATE', (connection: IMAPConnection) => connection.state !== 'Not Authenticated');
    }
};

export {
    YAHOO_FLAGS,
    YAHOO_PLUGINS,
    yahooAppendLeak,
    yahooCapabilities,
    yahooExpungeOnDelete,
    yahooFetchOrder,
    yahooFixedFlags,
    yahooLateNotifications,
    yahooPartial,
    yahooUidonly
};
