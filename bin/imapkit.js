#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import imapkit from '../dist/esm/index.js';
import { loadMaildir } from '../dist/esm/maildir.js';
import { loadUsersFile } from '../dist/esm/users-file.js';
import { parseUserPattern } from '../dist/esm/users.js';
import { corpusSettings, corpusSummary, prepareCorpus, runCorpusCommand } from './corpus.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const packageData = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf-8'));

// Non-strict so that boolean flags also accept an explicit value (`--secure=true`, `--corpus=v1.0.2`)
const { values: argv, positionals } = parseArgs({
    strict: false,
    allowPositionals: true,
    options: {
        port: { type: 'string', short: 'p' },
        secure: { type: 'boolean', short: 's' },
        debug: { type: 'boolean', short: 'd' },
        help: { type: 'boolean', short: 'h' },
        config: { type: 'string' },
        storage: { type: 'string' },
        maildir: { type: 'string' },
        script: { type: 'string' },
        'smtp-script': { type: 'string' },
        plugin: { type: 'string', multiple: true },
        smtpPort: { type: 'string' },
        'smtp-port': { type: 'string' },
        'tls-port': { type: 'string' },
        'rest-port': { type: 'string' },
        'rest-host': { type: 'string' },
        'rest-token': { type: 'string' },
        'oauth-port': { type: 'string' },
        'oauth-host': { type: 'string' },
        'oauth-consent': { type: 'string' },
        'oauth-secure': { type: 'boolean' },
        'oauth-issuer': { type: 'string' },
        'dav-port': { type: 'string' },
        'dav-host': { type: 'string' },
        'dav-secure': { type: 'boolean' },
        quirk: { type: 'string', multiple: true },
        'script-seed': { type: 'string' },
        users: { type: 'string' },
        'user-pattern': { type: 'string' },
        'users-file': { type: 'string' },
        'max-connections': { type: 'string' },
        journal: { type: 'boolean' },
        'journal-max': { type: 'string' },
        uidvalidity: { type: 'string' },
        'debug-user': { type: 'string', multiple: true },
        // a flag that also takes a version: --corpus, --corpus=latest, --corpus=v1.0.2
        corpus: { type: 'boolean' },
        'corpus-filter': { type: 'string', multiple: true },
        'corpus-mutations': { type: 'boolean' },
        // options of the imapkit corpus commands
        limit: { type: 'string' },
        json: { type: 'boolean' }
    }
});

if (positionals[0] === 'corpus') {
    process.exit(await runCorpusCommand(positionals.slice(1), argv));
}
if (positionals.length) {
    console.error('Unknown argument "%s", see imapkit --help', positionals[0]);
    process.exit(2);
}

const isTrue = value => (value || '').toString().trim().toLowerCase() === 'true';

// a repeated option or a comma separated list, e.g. --plugin=IDLE,MOVE --plugin=ID
const listOption = value =>
    []
        .concat(value || [])
        .flatMap(item =>
            String(item)
                .trim()
                .split(/\s*,\s*/)
        )
        .filter(Boolean);

const configLocation = argv.config || process.env.IMAPKIT_CONFIG;
const storageLocation = argv.storage || process.env.IMAPKIT_STORAGE;
const maildirLocation = argv.maildir || process.env.IMAPKIT_MAILDIR;
const scriptLocation = argv.script || process.env.IMAPKIT_SCRIPT;
const smtpScriptLocation = argv['smtp-script'] || process.env.IMAPKIT_SMTP_SCRIPT;
const smtpPort = argv.smtpPort || argv['smtp-port'] || process.env.IMAPKIT_SMTPPORT;
const tlsPort = argv['tls-port'] || process.env.IMAPKIT_TLS_PORT;
const restPort = argv['rest-port'] || process.env.IMAPKIT_REST_PORT;
const restHost = argv['rest-host'] || process.env.IMAPKIT_REST_HOST;
const restToken = argv['rest-token'] || process.env.IMAPKIT_REST_TOKEN;
const oauthPort = argv['oauth-port'] || process.env.IMAPKIT_OAUTH_PORT;
const oauthHost = argv['oauth-host'] || process.env.IMAPKIT_OAUTH_HOST;
const oauthConsent = argv['oauth-consent'] || process.env.IMAPKIT_OAUTH_CONSENT;
const oauthSecure = isTrue(argv['oauth-secure'] || process.env.IMAPKIT_OAUTH_SECURE);
const oauthIssuer = argv['oauth-issuer'] || process.env.IMAPKIT_OAUTH_ISSUER;
const davPort = argv['dav-port'] || process.env.IMAPKIT_DAV_PORT;
const davHost = argv['dav-host'] || process.env.IMAPKIT_DAV_HOST;
const davSecure = isTrue(argv['dav-secure'] || process.env.IMAPKIT_DAV_SECURE);
const quirksList = listOption(argv.quirk || process.env.IMAPKIT_QUIRKS);
const scriptSeed = argv['script-seed'] || process.env.IMAPKIT_SCRIPT_SEED;
const userCount = argv.users || process.env.IMAPKIT_USERS;
const userPattern = argv['user-pattern'] || process.env.IMAPKIT_USER_PATTERN;
const usersFile = argv['users-file'] || process.env.IMAPKIT_USERS_FILE;
const maxConnections = argv['max-connections'] || process.env.IMAPKIT_MAX_CONNECTIONS;
const journalMax = argv['journal-max'] || process.env.IMAPKIT_JOURNAL_MAX;
// --journal-max implies --journal
const journal = isTrue(argv.journal || process.env.IMAPKIT_JOURNAL) || journalMax !== undefined;
const uidvalidity = argv.uidvalidity || process.env.IMAPKIT_UIDVALIDITY;
const debugUsers = listOption(argv['debug-user'] || process.env.IMAPKIT_DEBUG_USER);
const pluginsList = listOption(argv.plugin || process.env.IMAPKIT_PLUGINS).map(plugin => plugin.toUpperCase());
const secure = isTrue(argv.secure || process.env.IMAPKIT_SECURE);
const debug = isTrue(argv.debug || process.env.IMAPKIT_DEBUG);

let config = {};

if (configLocation) {
    config = JSON.parse(fs.readFileSync(configLocation, 'utf-8'));
}

// the `corpus` key of the config file is read here, the server does not know it
const corpus = corpusSettings(
    {
        // --corpus, --corpus=<version>, IMAPKIT_CORPUS=true or a version
        version: argv.corpus ?? process.env.IMAPKIT_CORPUS,
        filter: listOption(argv['corpus-filter'] || process.env.IMAPKIT_CORPUS_FILTER),
        mutations: argv['corpus-mutations'] ?? (process.env.IMAPKIT_CORPUS_MUTATIONS ? isTrue(process.env.IMAPKIT_CORPUS_MUTATIONS) : undefined)
    },
    config
);
if ([storageLocation, maildirLocation, corpus].filter(Boolean).length > 1) {
    console.error('Failed to start ImapKit: use only one of --storage, --maildir and --corpus');
    process.exit(1);
}

if (storageLocation) {
    config.storage = JSON.parse(fs.readFileSync(storageLocation, 'utf-8'));
}

if (scriptLocation) {
    config.script = JSON.parse(fs.readFileSync(scriptLocation, 'utf-8'));
}

if (smtpScriptLocation) {
    config.smtpScript = JSON.parse(fs.readFileSync(smtpScriptLocation, 'utf-8'));
}

if (pluginsList.length) {
    config.plugins = pluginsList;
}

if (secure) {
    config.secureConnection = true;
}

if (debug) {
    config.debug = true;
}

// secureConnection can also come from the --config file
const isSecure = secure || config.secureConnection === true;
const port = argv.port || process.env.IMAPKIT_PORT || config.port || (isSecure ? 993 : 143);

if (argv.help) {
    const help = fs.readFileSync(path.join(__dirname, 'help.txt'), 'utf-8');
    // the @help lines of every plugin, collected by the build (scripts/build.js)
    const pluginHelp = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'dist', 'plugin-help.json'), 'utf-8'));
    const plugins = Object.keys(pluginHelp).map(key => ({ key, value: pluginHelp[key] }));

    const indent = Math.max(0, ...plugins.map(plugin => plugin.key.length)) + 2;
    const pluginText = plugins.flatMap(plugin => [
        ' ' + plugin.key.padEnd(indent - 1) + (plugin.value[0] || ''),
        ...plugin.value.slice(1).map(line => ' '.repeat(indent) + line)
    ]);

    console.log(
        help
            .replace(/__PLUGINS__/g, pluginText.join('\n'))
            .replace(/__VERSION__/g, packageData.version)
            .replace(/__VBAR__/g, '='.repeat(packageData.version.length))
            .replace(/__HOMEPAGE__/g, packageData.homepage)
            .replace(/__BUGS__/g, packageData.bugs.url)
            .trim()
    );
} else {
    if (quirksList.length) {
        config.quirks = quirksList;
    }
    if (scriptSeed !== undefined) {
        config.scriptSeed = Number(scriptSeed);
    }
    if (userCount !== undefined) {
        config.userTemplate = parseUserPattern(userCount, userPattern);
    }
    if (maxConnections !== undefined) {
        config.maxConnections = Number(maxConnections);
    }
    if (journal) {
        config.journal = journalMax !== undefined ? { max: Number(journalMax) } : true;
    }
    if (debugUsers.length) {
        // --debug-user turns on --debug for the sessions of matching users
        config.debug = true;
        config.debugUser = debugUsers;
    }
    if (uidvalidity !== undefined) {
        // --uidvalidity=per-account or perAccount
        config.uidvalidity = /^per-?account$/i.test(uidvalidity) ? 'perAccount' : uidvalidity;
    }
    if (tlsPort) {
        config.tls = { port: Number(tlsPort) };
    }
    if (restPort) {
        config.rest = { port: Number(restPort), host: restHost, token: restToken };
    }
    if (oauthPort) {
        // the other oauth options (clients, scopes ...) come from the --config file
        config.oauth = Object.assign({}, config.oauth, { port: Number(oauthPort) });
        for (const [key, value] of Object.entries({ host: oauthHost, consent: oauthConsent, issuer: oauthIssuer })) {
            if (value) {
                config.oauth[key] = value;
            }
        }
        if (oauthSecure) {
            config.oauth.secure = true;
        }
    }
    if (davPort) {
        config.dav = { port: Number(davPort), ...(davHost ? { host: davHost } : {}), ...(davSecure ? { secure: true } : {}) };
    }
    if (smtpPort) {
        // smtp-server is an optional dependency, start() loads it only when SMTP is enabled
        config.smtp = { port: Number(smtpPort) };
    }
    let server;
    let loadedCorpus = null;
    try {
        if (maildirLocation) {
            // read here, not with the other files above, so that --help does not read a large directory
            config.storage = loadMaildir(maildirLocation);
        }
        if (corpus) {
            loadedCorpus = await prepareCorpus(corpus);
            config.storage = loadedCorpus.corpus.storage;
        }
        if (usersFile) {
            // users of the file come on top of the users of the --config file
            config.users = Object.assign({}, config.users, loadUsersFile(usersFile));
        }
        server = imapkit(config);
    } catch (err) {
        // an unknown plugin or quirk name, invalid storage ...
        console.error('Failed to start ImapKit: %s', err.message);
        process.exit(1);
    }
    console.log('Starting ImapKit ...');
    server.start(Number(port)).then(
        listening => {
            // the actual port, also for -p 0
            console.log('ImapKit successfully%s listening on port %s', isSecure ? ' and securely' : '', listening);
            const accounts = server.control.listAccounts();
            if (accounts.length > 1) {
                console.log('%s users in %s accounts, each account is built on first use', Object.keys(server.users).length, accounts.length);
            }
            if (loadedCorpus) {
                corpusSummary(loadedCorpus).forEach(line => console.log(line));
                if (accounts.length > 50) {
                    // every account gets a copy of the message objects (the sources are shared), built on first login
                    const messages = Object.values(loadedCorpus.corpus.counts).reduce((sum, value) => sum + value, 0);
                    console.warn(
                        'Warning: %s accounts with a copy of the corpus each, up to %s messages in memory once every account logged in',
                        accounts.length,
                        (messages * accounts.length).toLocaleString('en-US')
                    );
                }
            }
            if (server.tlsServer) {
                console.log('ImapKit listening for TLS connections on port %s', server.tlsServer.address().port);
            }
            if (server.restServer) {
                console.log('REST API listening on %s:%s', (config.rest && config.rest.host) || '127.0.0.1', server.restServer.address().port);
            }
            if (server.oauthServer) {
                const clients = server.control.listOAuthClients().map(client => client.id);
                const consent = server.oauth.consent;
                console.log(
                    'OAuth provider listening on %s (clients: %s; default consent: %s)',
                    server.oauth.issuer,
                    clients.join(', '),
                    typeof consent === 'string' ? consent : 'error ' + consent.error
                );
                if (!server.capabilities['AUTH=XOAUTH2'] && !server.capabilities['AUTH=OAUTHBEARER']) {
                    console.log('Load the XOAUTH2 or OAUTHBEARER plugin (with SASL-IR) to log in to IMAP with its tokens');
                }
            }
            if (server.davServer) {
                console.log('CalDAV and CardDAV listening on %s/dav/', server.davUrl);
            }
            if (server.smtpServer) {
                console.log('Incoming SMTP server up and running on port %s', server.smtpServer.server.address().port);
            }
        },
        err => {
            console.error('Failed to start ImapKit: %s', err.message);
            process.exit(1);
        }
    );
}
