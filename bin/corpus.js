// The synthetic email corpus on the command line: `--corpus` for the server and the `imapkit corpus` commands.
// Progress and notes go to stderr, results (the find table, list, paths) to stdout

import v8 from 'node:v8';
import {
    CORPUS_ATTRIBUTION,
    PINNED_CORPUS,
    PINNED_CORPUS_PACK,
    cacheDir,
    cachedVersions,
    ensureCorpus,
    findInCorpus,
    loadCorpusArchive,
    removeCached
} from '../dist/esm/corpus.js';
import { zstdAvailable } from '../dist/esm/pack.js';

const MB = 1024 * 1024;
const count = value => Number(value).toLocaleString('en-US');
const megabytes = value => Math.round(value / MB) + ' MB';
const seconds = ms => (ms / 1000).toFixed(1) + 's';

/** a usage error, the command exits with status 2 */
class UsageError extends Error {}

/**
 * Shows download progress: an updating bar on a terminal, a line every 25% otherwise (CI logs)
 *
 * @param {Object} stream Output stream, stderr
 * @return {Object} `{ start(release, file), progress({ received, total }), done() }`
 */
export function progressReporter(stream = process.stderr) {
    const tty = !!stream.isTTY;
    let started = 0;
    let lastDraw = 0;
    let lastQuarter = -1;
    let partFile = '';
    const onInterrupt = () => {
        stream.write((tty ? '\n' : '') + 'Download interrupted, it continues from ' + partFile + ' next time\n');
        process.exit(130);
    };
    return {
        start(release, file) {
            started = Date.now();
            partFile = file + '.part';
            const what = release.kind === 'pack' ? ' messages pack' : '';
            stream.write('Downloading synthetic-email-corpus ' + release.version + what + ' (' + megabytes(release.size) + ') to ' + file + '\n');
            process.once('SIGINT', onInterrupt);
        },
        progress({ received, total }) {
            const fraction = total ? Math.min(received / total, 1) : 0;
            if (!tty) {
                const quarter = Math.floor(fraction * 4);
                if (quarter > lastQuarter && quarter > 0 && quarter < 4) {
                    lastQuarter = quarter;
                    stream.write('  ' + Math.round(fraction * 100) + '% (' + megabytes(received) + ' of ' + megabytes(total) + ')\n');
                }
                return;
            }
            const now = Date.now();
            if (now - lastDraw < 100 && fraction < 1) {
                return;
            }
            lastDraw = now;
            const elapsed = (now - started) / 1000;
            const rate = elapsed ? received / elapsed : 0;
            const left = rate ? Math.max(0, Math.round((total - received) / rate)) + 's left' : '';
            const status = ` ${megabytes(received)}/${megabytes(total)}  ${Math.round(fraction * 100)}%  ${(rate / MB).toFixed(1)} MB/s  ${left}`;
            const width = Math.max(10, Math.min(30, (stream.columns || 80) - status.length - 4));
            const filled = Math.round(fraction * width);
            stream.write('\r\x1b[2K  ' + '#'.repeat(filled) + '-'.repeat(width - filled) + status);
        },
        done() {
            process.removeListener('SIGINT', onInterrupt);
            if (started) {
                stream.write((tty ? '\r\x1b[2K' : '') + 'Downloaded and verified in ' + seconds(Date.now() - started) + '\n');
            }
        }
    };
}

/** ensureCorpus with progress output, `exact` downloads the pack even when the archive is cached */
async function fetchCorpus(version, exact = false) {
    const reporter = progressReporter();
    try {
        return await ensureCorpus(version, {
            exact,
            onDownload: (release, file) => reporter.start(release, file),
            onProgress: progress => reporter.progress(progress)
        });
    } finally {
        reporter.done();
    }
}

/**
 * The corpus settings from the command line and the environment (`options`: `version` is true, false, `true`,
 * `false` or a version; `filter` a list of terms; `mutations` true, false or undefined), with the `corpus` key of
 * the config file (true, a version, or `{ version, filter, mutations }`) for what they leave out. The key is removed
 * from the config, the server does not know it
 *
 * @return {Object|null} `{ version, filter, mutations }`, null when the corpus is not used
 */
export function corpusSettings(options, config) {
    let fromConfig = config.corpus;
    delete config.corpus;
    if (fromConfig && typeof fromConfig !== 'object') {
        fromConfig = { version: fromConfig };
    }
    const version = options.version ?? fromConfig?.version;
    if (version === undefined || version === false || version === 'false' || version === '') {
        return null;
    }
    return {
        version: version === true || version === 'true' ? undefined : version,
        filter: options.filter.length ? options.filter : [].concat(fromConfig?.filter || []),
        mutations: !!(options.mutations ?? fromConfig?.mutations)
    };
}

/**
 * Downloads (when needed) and loads the corpus for `--corpus`, with notes on stderr
 *
 * @return {Object} the loaded corpus and how long loading took
 */
export async function prepareCorpus(settings) {
    const { version, file } = await fetchCorpus(settings.version);
    if (file.endsWith('.tar.gz') && zstdAvailable()) {
        // an archive downloaded by ImapKit 5.5, or of a release without a pack
        process.stderr.write('Tip: imapkit corpus pull downloads the messages pack, which loads about twice as fast as the archive\n');
    }
    // the whole corpus takes about 1 GB of heap once every message is parsed
    const limit = v8.getHeapStatistics().heap_size_limit;
    if (!settings.filter.length && limit < 1.5 * 1024 * MB) {
        process.stderr.write(
            `Note: the Node.js heap limit is ${megabytes(limit)} and the corpus needs about 1 GB. If ImapKit runs out of memory, start it with NODE_OPTIONS=--max-old-space-size=4096\n`
        );
    }
    process.stderr.write(`Loading corpus ${version}${settings.filter.length ? ' (' + settings.filter.join(' ') + ')' : ''} ...\n`);
    const started = Date.now();
    const corpus = await loadCorpusArchive(file, { filter: settings.filter, mutations: settings.mutations, version });
    return { corpus, loadTime: Date.now() - started };
}

/** the lines printed after the server started */
export function corpusSummary({ corpus, loadTime }) {
    const counts = Object.entries(corpus.counts);
    const total = counts.reduce((sum, [, value]) => sum + value, 0);
    return [
        `Corpus ${corpus.version}: ${count(total)} messages in ${counts.length} mailboxes, loaded in ${seconds(loadTime)}`,
        '  ' + counts.map(([name, value]) => name + ' ' + count(value)).join(', '),
        '  ' + CORPUS_ATTRIBUTION
    ];
}

/** pads table columns */
function table(rows) {
    const widths = rows[0].map((_, i) => Math.max(...rows.map(row => String(row[i]).length)));
    return rows.map(row => row.map((cell, i) => (i === row.length - 1 ? String(cell) : String(cell).padEnd(widths[i]))).join('  ')).join('\n');
}

const COMMANDS_HELP = `Usage: imapkit corpus <command> [options]

Commands:
  pull [version]          Downloads a corpus release into the cache (the
                          pinned ${PINNED_CORPUS.version} without a version, or latest)
  list                    Lists the cached releases
  find <terms...>         Shows the mailbox and UID of the messages that match,
                          as --corpus serves them. Terms are key:value, the same
                          key means OR, different keys AND:
                            imapkit corpus find quirk:bare-cr
                            imapkit corpus find category:spam lang:et
                          Keys: id, category, lang, thread, spam, folder and the
                          feature tags of the manifest (ct, cs, cte, ew, ext,
                          size, quirk)
  clean [version]         Removes cached releases (all without a version)

Options:
  --corpus=<version>      Release that find uses (default ${PINNED_CORPUS.version})
  --limit=<n>             Rows that find shows, default 20, 0 for all
  --json                  Machine readable output for list and find

The cache is ${cacheDir()}
(IMAPKIT_CACHE_DIR changes it)`;

/**
 * Runs `imapkit corpus <command>`
 *
 * @param {String[]} args Positionals after "corpus"
 * @param {Object} argv Parsed options
 * @return {Number} exit status
 */
export async function runCorpusCommand(args, argv) {
    const [command, ...rest] = args;
    try {
        switch (command) {
            case 'pull': {
                if (rest.length > 1) {
                    throw new UsageError('imapkit corpus pull takes one version');
                }
                const { version, file, downloaded } = await fetchCorpus(rest[0] ?? argv.corpus, true);
                process.stdout.write((downloaded ? '' : version + ' is cached at ') + file + '\n');
                return 0;
            }
            case 'list': {
                const cached = cachedVersions();
                if (argv.json) {
                    process.stdout.write(JSON.stringify(cached.map(item => ({ ...item, pinned: item.version === PINNED_CORPUS.version }))) + '\n');
                    return 0;
                }
                if (!cached.length) {
                    process.stdout.write(
                        `No corpus is cached in ${cacheDir()}\n` +
                            `imapkit corpus pull downloads ${PINNED_CORPUS.version} (${megabytes((zstdAvailable() ? PINNED_CORPUS_PACK : PINNED_CORPUS).size)}), imapkit --corpus also starts a server with it\n`
                    );
                    return 0;
                }
                const rows = [['VERSION', 'FORMAT', 'SIZE', 'PINNED', 'FILE']].concat(
                    cached.map(item => [item.version, item.kind, megabytes(item.size), item.version === PINNED_CORPUS.version ? 'yes' : '', item.file])
                );
                process.stdout.write(table(rows) + '\n');
                return 0;
            }
            case 'find': {
                if (!rest.length) {
                    throw new UsageError('imapkit corpus find needs at least one key:value term, e.g. imapkit corpus find quirk:bare-cr');
                }
                const { version, file } = await fetchCorpus(argv.corpus);
                const matches = await findInCorpus(file, rest);
                if (argv.json) {
                    process.stdout.write(
                        JSON.stringify(matches.map(({ id, path, uid, category, language, thread }) => ({ id, path, uid, category, language, thread }))) + '\n'
                    );
                    return 0;
                }
                const limit = argv.limit === undefined ? 20 : Number(argv.limit);
                if (!Number.isInteger(limit) || limit < 0) {
                    throw new UsageError('--limit must be a number, 0 shows every match');
                }
                const shown = limit ? matches.slice(0, limit) : matches;
                if (shown.length) {
                    const rows = [['ID', 'MAILBOX', 'UID', 'CATEGORY', 'LANG', 'THREAD']].concat(
                        shown.map(item => [item.id, item.path, item.uid, item.category, item.language, item.thread || ''])
                    );
                    process.stdout.write(table(rows) + '\n');
                }
                const more = matches.length > shown.length ? `, showing ${shown.length} (--limit=0 shows all)` : '';
                process.stderr.write(`${count(matches.length)} messages in ${version} match${more}\n`);
                return 0;
            }
            case 'clean': {
                // the archives and the parts interrupted downloads left, of the versions given or of all
                const { removed, size } = removeCached(rest);
                const names = removed.map(item => item.version + ' ' + item.kind + (item.partial ? ' (partial download)' : ''));
                process.stdout.write(names.length ? `Removed ${names.join(', ')}, ${megabytes(size)}\n` : `Nothing to remove in ${cacheDir()}\n`);
                return 0;
            }
            case undefined:
            case 'help':
                process.stdout.write(COMMANDS_HELP + '\n');
                return 0;
            default:
                throw new UsageError(`Unknown command "imapkit corpus ${command}"\n\n` + COMMANDS_HELP);
        }
    } catch (err) {
        process.stderr.write((err instanceof UsageError ? '' : 'imapkit corpus: ') + err.message + '\n');
        return err instanceof UsageError ? 2 : 1;
    }
}
