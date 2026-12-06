import { isDeepStrictEqual } from 'node:util';
import { getListExtensions } from '../list-extensions.js';
import type { ListReturnOption, ListSelectionOption } from '../list-extensions.js';

/**
 * @help Adds LIST-EXTENDED [RFC5258] capability: selection options
 * @help SUBSCRIBED, REMOTE and RECURSIVEMATCH, return options SUBSCRIBED
 * @help and CHILDREN, multiple mailbox patterns and CHILDINFO.
 * @help \Noselect mailboxes are listed as \NonExistent
 */

import { isAstring } from '../arguments.js';
import type { Attribute, Callback, CommandHandler, IMAPConnection, IMAPServer, Mailbox, ParsedCommand, SubscriptionStandIn } from '../types.js';

/** A listed name: a mailbox, or with SUBSCRIBED a subscribed name that is not a mailbox */
type ListedFolder = Mailbox | SubscriptionStandIn;

/**
 * Checks if a LIST command uses the extended syntax (RFC 5258 section 1): selection options before
 * the reference, a list of patterns, or more than 2 arguments (return options)
 *
 * @param {Array} args Command arguments
 * @return {Boolean} true for an extended LIST command
 */
const isExtended = (args: Attribute[]) => Array.isArray(args[0]) || Array.isArray(args[1]) || args.length > 2;

export default function listExtendedPlugin(server: IMAPServer) {
    const extensions = getListExtensions(server);
    if (extensions.enabled) {
        // already loaded by LIST-STATUS
        return;
    }
    extensions.enabled = true;

    server.registerCapability('LIST-EXTENDED');

    // RFC 5258 section 3.1. There are no remote mailboxes, so REMOTE changes nothing
    extensions.selectionOptions.SUBSCRIBED = {
        type: 'base',
        returnOption: 'SUBSCRIBED',
        includeNonExistent: true,
        match: (folder: Mailbox) => !!folder.subscribed
    };
    extensions.selectionOptions.REMOTE = { type: 'independent' };
    extensions.selectionOptions.RECURSIVEMATCH = { type: 'modifier' };

    // RFC 5258 section 3.2. Children attributes are always returned, so CHILDREN needs no handling
    extensions.returnOptions.SUBSCRIBED = {};
    extensions.returnOptions.CHILDREN = {};

    /**
     * Parses selection or return options (RFC 5258 section 6, option-extension = tag [SP option-value])
     *
     * @param {Array} list Parsed option list
     * @param {Object} registry Known options
     * @param {String} kind "selection" or "return", for error messages
     * @param {Object} connection IMAPConnection instance
     * @return {Map} option name to value (true for options without a value)
     */
    const parseOptions = (list: Attribute[], registry: Record<string, ListSelectionOption | ListReturnOption>, kind: string, connection: IMAPConnection) => {
        const options = new Map<string, any>();
        for (let i = 0; i < list.length; i++) {
            const item = list[i];
            if (!item || item.type !== 'ATOM') {
                throw new Error('Invalid ' + kind + ' option');
            }
            const name = item.value.toUpperCase();
            // only return options take a value (parse)
            const option = registry[name] as ListReturnOption | undefined;
            if (!option) {
                // RFC 5258 section 3: "A server MUST respond to options it does not recognize with a BAD response"
                throw new Error('Unknown ' + kind + ' option ' + name);
            }

            let value: any = true;
            if (option.parse) {
                if (!Array.isArray(list[i + 1])) {
                    throw new Error(name + ' ' + kind + ' option requires a value');
                }
                value = option.parse(list[++i], connection);
            } else if (Array.isArray(list[i + 1])) {
                throw new Error(name + ' ' + kind + ' option takes no value');
            }

            // RFC 5258 section 3: a repeated option counts once, so it can not have different values
            if (options.has(name) && !isDeepStrictEqual(options.get(name), value)) {
                throw new Error(name + ' ' + kind + ' option is repeated with a different value');
            }
            options.set(name, value);
        }
        return options;
    };

    /**
     * Parses the arguments of an extended LIST command:
     * list = "LIST" [SP list-select-opts] SP mailbox SP mbox-or-pat [SP list-return-opts]
     *
     * @param {Array} args Command arguments
     * @param {Object} connection IMAPConnection instance
     * @return {Object} `{ selection, reference, patterns, returns }`
     */
    const parseArguments = (args: Attribute[], connection: IMAPConnection) => {
        let selection = new Map<string, any>();
        let returns = new Map<string, any>();
        let pos = 0;

        if (Array.isArray(args[0])) {
            selection = parseOptions(args[0], extensions.selectionOptions, 'selection', connection);
            pos++;
        }

        const reference = args[pos];
        let patterns: Attribute = args[pos + 1];
        const rest = args.slice(pos + 2);

        if (!isAstring(reference)) {
            throw new Error('LIST expects a reference name');
        }

        // patterns = "(" list-mailbox *(SP list-mailbox) ")"
        patterns = Array.isArray(patterns) ? patterns : [patterns];
        if (!patterns.length || !patterns.every(isAstring)) {
            throw new Error('LIST expects a mailbox pattern or a list of patterns');
        }

        // list-return-opts = "RETURN" SP "(" [return-option *(SP return-option)] ")"
        if (rest.length) {
            if (rest.length !== 2 || !rest[0] || rest[0].type !== 'ATOM' || rest[0].value.toUpperCase() !== 'RETURN' || !Array.isArray(rest[1])) {
                throw new Error('LIST expects RETURN and a list of return options after the patterns');
            }
            returns = parseOptions(rest[1], extensions.returnOptions, 'return', connection);
        }

        // RFC 5258 section 3.1: RECURSIVEMATCH (any list-select-mod-opt) needs a list-select-base-opt
        const types = [...selection.keys()].map(name => extensions.selectionOptions[name].type);
        if (types.includes('modifier') && !types.includes('base')) {
            throw new Error('RECURSIVEMATCH must be used together with a selection option like SUBSCRIBED');
        }

        // a selection option implies its return option, eg. SUBSCRIBED
        selection.forEach((value, name) => {
            const implied = extensions.selectionOptions[name].returnOption;
            if (implied && !returns.has(implied)) {
                returns.set(implied, true);
            }
        });

        return {
            selection,
            reference: reference.value as string,
            // RFC 5258 section 3: an empty pattern is ignored in an extended LIST command
            patterns: (patterns as Attribute[]).map(pattern => pattern.value).filter((pattern: string) => pattern) as string[],
            returns
        };
    };

    const exists = (folder: ListedFolder) => folder.flags.indexOf('\\Noselect') < 0;

    /**
     * Mailbox attributes for an extended LIST response. \NonExistent replaces \Noselect (RFC 5258
     * section 3, \NonExistent implies \Noselect), children attributes are computed (RFC 5258 section 4),
     * \Subscribed is only listed with the SUBSCRIBED return option (RFC 5258 section 3.2)
     */
    const getAttributes = (folder: ListedFolder, isExisting: boolean, hasChildren: boolean, returns: Map<string, any>) =>
        server
            .listAttributes(folder, { exists: isExisting, subscribed: returns.has('SUBSCRIBED') && folder.subscribed, hasChildren })
            .map(flag => ({ type: 'ATOM', value: flag }));

    const listHandler = server.getCommandHandler('LIST') as CommandHandler;

    server.setCommandHandler('LIST', (connection: IMAPConnection, parsed: ParsedCommand, data: string, callback: Callback) => {
        const args = parsed.attributes || [];
        if (!isExtended(args)) {
            // RFC 3501 LIST
            return listHandler(connection, parsed, data, callback);
        }

        let request: ReturnType<typeof parseArguments>;
        try {
            request = parseArguments(args, connection);
        } catch (err) {
            connection.sendStatus(parsed, data, 'BAD', (err as Error).message, false, 'INVALID COMMAND');
            return callback();
        }

        const selection = [...request.selection.keys()].map(name => ({ name, ...extensions.selectionOptions[name] }));
        const filters = selection.filter(option => option.match);
        const includeNonExistent = selection.some(option => option.includeNonExistent);
        const recursive = request.selection.has('RECURSIVEMATCH');
        // RFC 5258 section 6: CHILDINFO lists the list-select-base-opt options, always quoted
        const childInfo = selection.filter(option => option.type === 'base').map(option => ({ type: 'STRING', value: option.name }));

        // does a mailbox satisfy the selection criteria. Without options that means an existing mailbox
        // the match functions also get the subscribed names that are not mailboxes
        const matches = (folder: ListedFolder) =>
            (includeNonExistent || exists(folder)) && filters.every(option => option.match!(folder as Mailbox, connection));

        // RFC 5258 section 3.1: SUBSCRIBED lists subscribed names, also the ones that are not mailboxes
        let folders: Record<string, ListedFolder> = server.store.folderCache;
        if (includeNonExistent) {
            folders = Object.assign(Object.create(null), folders, server.getSubscriptionTree());
        }

        // RFC 5258 section 3: a mailbox that matches several patterns is listed once
        const candidates = new Set<ListedFolder>();
        request.patterns.forEach((pattern: string) => {
            server
                .matchFolders(request.reference, pattern, (path: string) => connection.exportMailboxName(path), folders)
                .forEach(folder => candidates.add(folder));
        });

        candidates.forEach(folder => {
            const isExisting = exists(folder);
            const isMatch = matches(folder);
            const descendants = server.getDescendants(folder.path, folders);
            const hasChildren = descendants.some(exists);

            let hasChildInfo = false;
            if (recursive) {
                // RFC 5258 section 3.5: a matching mailbox gets CHILDINFO if a descendant matches as well.
                // A mailbox that does not match is only listed for a matching descendant that is not
                // listed itself (redundant CHILDINFO SHOULD be suppressed)
                hasChildInfo = descendants.some(descendant => matches(descendant) && (isMatch || !candidates.has(descendant)));
            }

            // RFC 5258 section 3.5: without selection filters a mailbox that does not exist but has
            // existing descendants is listed as "\NonExistent \HasChildren"
            const listed = isMatch || hasChildInfo || (!filters.length && !isExisting && hasChildren);
            if (!listed) {
                return;
            }

            const attributes: Attribute[] = [
                getAttributes(folder, isExisting, hasChildren, request.returns),
                server.getSeparator(folder),
                connection.exportMailboxName(folder.path)
            ];
            if (hasChildInfo) {
                // mbox-list-extended = "(" mbox-list-extended-item *(SP mbox-list-extended-item) ")"
                attributes.push([{ type: 'STRING', value: 'CHILDINFO' }, childInfo]);
            }

            connection.send(
                {
                    tag: '*',
                    command: 'LIST',
                    attributes
                },
                'LIST ITEM',
                parsed,
                data,
                folder
            );

            request.returns.forEach((value, name) => {
                const option = extensions.returnOptions[name];
                if (option.onItem) {
                    option.onItem(connection, folder as Mailbox, value, { matched: isMatch, exists: isExisting }, parsed, data);
                }
            });
        });

        connection.sendStatus(parsed, data, 'OK', 'Completed', false, 'LIST');
        return callback();
    });
}
