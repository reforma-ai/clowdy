import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { SERVER_FILES } from '@clowdy/protocol';

import { CommandError, errorMessage, unavailable } from '../errors';
import { isBelow, locate } from '../fs/paths';

import type { ServerFileProblem, ServerKind } from '@clowdy/protocol';

/** One of the files a place lists its servers in, as the protocol names them. */
export type LaunchFile = (typeof SERVER_FILES)[number];

/** The program a server runs and its arguments: what is typed into a shell, never a shell line of the file's own. */
export interface ServerCommand {
    program: string;
    args: string[];
}

/** One configuration of a launch file, read and judged. Nothing here has been run. */
export interface ServerEntry {
    name: string;
    file: LaunchFile;
    /** A `server` has a command; a `link` has a `url` and no command, and never runs. */
    kind: ServerKind;
    /** What runs. Absent when the entry has no usable command, and for a link. */
    command?: ServerCommand;
    /** The command as a person reads it; empty when the entry has none. */
    commandLine: string;
    /** The folder it runs in, relative to the place with `/` separators, `''` for the place itself; for an entry whose `cwd` is refused, what the file says. */
    cwd: string;
    /** The port as the file gives it, after its variables are filled in; for a link, the port of its address when that is on this machine. */
    port: number | null;
    /** The address to open, after its variables are filled in. */
    url: string | null;
    /** What the entry adds to the server's environment. */
    env: Record<string, string>;
    /** Why the entry cannot run, or `null`. One phrase without a period: the daemon shows it to the person as it is. */
    problem: string | null;
}

/** Where a place's launch files are read: its own directory, and for a worktree the folder's own checkout, which stands in for a file the worktree does not have. */
export interface LaunchPlace {
    path: string;
    checkoutPath?: string;
}

export interface ReadServers {
    /** The merged entries, those of `.clowdy/launch.json` first. A name can repeat only as an invalid entry that repeats an earlier one of its own file. */
    entries: ServerEntry[];
    problems: ServerFileProblem[];
}

/** A launch file is a few lines; one larger than this is not one and is not read on every poll. */
const MAX_FILE_BYTES = 256 * 1024;
/** The configurations of one file that are looked at. */
const MAX_ENTRIES = 200;
const MAX_NAME_LENGTH = 100;
const MAX_WORD_LENGTH = 4096;
const MAX_ARGS = 200;
const MAX_ENV = 200;
// biome-ignore lint/suspicious/noControlCharactersInRegex: a control character in a name or a command is a second line typed into a shell
const CONTROL = /[\u0000-\u001F\u007F]/;
/** What a launch file may set that the daemon keeps to itself (`NEVER_INHERITED` starts with the same prefix). */
const RESERVED_ENV = /^CLOWDY_/i;
const WORKSPACE_FOLDER = '${workspaceFolder}';
const PORT_PROBLEM = 'port must be a whole number from 1 to 65535';

/** What one read of the launch files shares between its entries. */
interface Scope {
    /** The place's real folder, which a `cwd` stays inside. */
    root: string;
}

/**
 * What a place lists, from `.clowdy/launch.json` and `.claude/launch.json`: both files are read (comments and trailing commas are fine), every configuration is judged, and an
 * entry of `.clowdy/launch.json` replaces the same-named entry of `.claude/launch.json`, even when the replacement cannot run: what the person wrote last is what they see. A
 * worktree that has no copy of a file reads the checkout's. A file that cannot be read or parsed is a problem of its own and does not hide the other. This only reads: no command
 * of a file is run, here or by anything that lists.
 */
export async function readServerEntries(place: LaunchPlace): Promise<ReadServers> {
    const root = await realpath(place.path).catch(() => {
        throw unavailable(`The folder ${place.path} is missing`);
    });
    const checkout =
        place.checkoutPath === undefined ? undefined : await realpath(place.checkoutPath).catch(() => undefined);
    const problems: ServerFileProblem[] = [];
    const lists: ServerEntry[][] = [];
    const scope: Scope = { root };

    for (const file of SERVER_FILES) {
        const entries: ServerEntry[] = [];

        lists.push(entries);

        try {
            const text = (await readFileIn(root, file)) ?? (checkout ? await readFileIn(checkout, file) : undefined);

            if (text !== undefined) {
                await judgeFile(text, file, scope, entries, problems);
            }
        } catch (error) {
            problems.push({ file, problem: unreadable(error) });
        }
    }

    const [clowdy, claude] = lists;
    const replaced = new Set(clowdy.map(entry => entry.name));

    return { entries: [...clowdy, ...claude.filter(entry => !replaced.has(entry.name))], problems };
}

/** The text of `rel` below `root`, `undefined` when the file is not there. A link that leaves `root`, a folder in its place and a file too large to be one are errors. */
async function readFileIn(root: string, rel: string): Promise<string | undefined> {
    const target = await locate(root, rel, true);

    if (!target.stat || target.blockedBy) {
        return undefined;
    }

    if (!target.stat.isFile()) {
        throw new CommandError('invalid', `${rel} is not a file`);
    }

    if (Number(target.stat.size) > MAX_FILE_BYTES) {
        throw new CommandError('invalid', 'The file is too large');
    }

    return readFile(target.real, 'utf8');
}

/** Why a file could not be read, as a phrase. */
function unreadable(error: unknown): string {
    if (error instanceof CommandError) {
        return (error.details as { reason?: string } | undefined)?.reason === 'outside'
            ? 'The file is reached through a link that leaves the project folder'
            : error.message;
    }

    const { code } = error as NodeJS.ErrnoException;

    return code === 'EACCES' || code === 'EPERM' ? 'Not allowed to read the file' : errorMessage(error);
}

async function judgeFile(
    text: string,
    file: LaunchFile,
    scope: Scope,
    entries: ServerEntry[],
    problems: ServerFileProblem[]
): Promise<void> {
    let document: unknown;

    try {
        document = Bun.JSONC.parse(text);
    } catch (error) {
        problems.push({
            file,
            problem: `Not valid JSON: ${errorMessage(error).replace(/^JSONC Parse error:\s*/, '')}`,
        });

        return;
    }

    const configurations = isRecord(document) ? document.configurations : undefined;

    if (configurations === undefined) {
        return;
    }

    if (!Array.isArray(configurations)) {
        problems.push({ file, problem: 'configurations is not a list' });

        return;
    }

    if (configurations.length > MAX_ENTRIES) {
        problems.push({ file, problem: `Only the first ${MAX_ENTRIES} configurations are used` });
    }

    const names = new Set<string>();

    for (const [index, raw] of configurations.slice(0, MAX_ENTRIES).entries()) {
        const number = index + 1;

        if (!isRecord(raw)) {
            problems.push({ file, problem: `Configuration ${number} is not an object` });
            continue;
        }

        const name = typeof raw.name === 'string' ? raw.name.trim() : '';

        if (name === '' || name.length > MAX_NAME_LENGTH || CONTROL.test(name)) {
            problems.push({ file, problem: `Configuration ${number} has no usable name` });
            continue;
        }

        const entry = await judge(raw, name, file, scope);

        if (names.has(name)) {
            entry.problem = `The name is used twice in ${file}`;
        }

        names.add(name);
        entries.push(entry);
    }
}

/**
 * One configuration. The first thing wrong with it is its `problem`; what could be read before that is kept, so the row still says what the entry was meant to do. An entry with a
 * command is a server; one with a `url` and no command is a link.
 */
async function judge(raw: Record<string, unknown>, name: string, file: LaunchFile, scope: Scope): Promise<ServerEntry> {
    const entry: ServerEntry = {
        name,
        file,
        kind: 'server',
        commandLine: '',
        cwd: typeof raw.cwd === 'string' ? raw.cwd : '',
        port: null,
        url: null,
        env: {},
        problem: null,
    };
    const commandProblem = readCommand(raw, entry);

    if (commandProblem !== undefined) {
        entry.problem = commandProblem;

        return entry;
    }

    const envProblem = readEnv(raw, entry);

    if (entry.kind === 'link') {
        entry.cwd = '';
        entry.problem = readLink(raw, entry) ?? envProblem ?? null;
    } else {
        entry.problem =
            readPort(raw, entry) ??
            (await readCwd(raw, entry, scope.root)) ??
            envProblem ??
            readUrl(raw, entry) ??
            null;
    }

    return entry;
}

function readCommand(raw: Record<string, unknown>, entry: ServerEntry): string | undefined {
    const hasExecutable = isSet(raw.runtimeExecutable);
    const hasProgram = isSet(raw.program);

    if (hasExecutable && hasProgram) {
        return 'Use runtimeExecutable or program, not both';
    }

    if (!hasExecutable && !hasProgram) {
        // A `url` and no command is a link: an address the project keeps in its list.
        if (!isSet(raw.url)) {
            return 'No command: set runtimeExecutable or program';
        }

        if (isSet(raw.runtimeArgs)) {
            return 'runtimeArgs needs runtimeExecutable';
        }

        if (isSet(raw.args)) {
            return 'args needs program';
        }

        entry.kind = 'link';

        return undefined;
    }

    const field = hasExecutable ? 'runtimeExecutable' : 'program';
    const main = raw[field];

    if (typeof main !== 'string' || main.trim() === '') {
        return `${field} must be a text`;
    }

    const extra = words(hasExecutable ? raw.runtimeArgs : raw.args, hasExecutable ? 'runtimeArgs' : 'args');

    if (typeof extra === 'string') {
        return extra;
    }

    // `program` is a script, which `node` runs.
    const command: ServerCommand = hasExecutable
        ? { program: main, args: extra }
        : { program: 'node', args: [main, ...extra] };

    entry.commandLine = [command.program, ...command.args].map(displayWord).join(' ');

    if ([command.program, ...command.args].some(word => word.length > MAX_WORD_LENGTH || CONTROL.test(word))) {
        return 'The command has a control character or is too long';
    }

    entry.command = command;

    return undefined;
}

/** The arguments of a list field: texts, with numbers written out. A string is the problem. */
function words(value: unknown, field: string): string[] | string {
    if (!isSet(value)) {
        return [];
    }

    if (!Array.isArray(value) || value.length > MAX_ARGS) {
        return `${field} must be a list of at most ${MAX_ARGS} items`;
    }

    const result: string[] = [];

    for (const item of value) {
        if (typeof item === 'string') {
            result.push(item);
        } else if (typeof item === 'number' && Number.isFinite(item)) {
            result.push(String(item));
        } else {
            return `${field} must hold texts and numbers only`;
        }
    }

    return result;
}

function readPort(raw: Record<string, unknown>, entry: ServerEntry): string | undefined {
    if (!isSet(raw.port)) {
        return undefined;
    }

    const port = portOf(raw.port);

    if (typeof port === 'string') {
        return port;
    }

    entry.port = port;
    entry.url = `http://localhost:${port}`;

    return undefined;
}

/** The port a `port` field gives, or why it gives none. */
function portOf(value: unknown): number | string {
    return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65_535 ? value : PORT_PROBLEM;
}

/** The folder the server runs in, which has to be a folder of the place that no path, link or `${workspaceFolder}` leads out of. */
async function readCwd(raw: Record<string, unknown>, entry: ServerEntry, root: string): Promise<string | undefined> {
    if (!isSet(raw.cwd) || raw.cwd === '') {
        return undefined;
    }

    if (typeof raw.cwd !== 'string') {
        return 'cwd must be a text';
    }

    if (raw.cwd.length > MAX_WORD_LENGTH || CONTROL.test(raw.cwd)) {
        return 'cwd has a control character or is too long';
    }

    // A folder that is not there can lead out of the place all the same, and that is the reason to give.
    const place = await resolveInPlace(root, raw.cwd);

    if (!place) {
        return 'cwd leads out of the project folder';
    }

    if (!place.exists) {
        return `The folder ${raw.cwd} does not exist`;
    }

    entry.cwd = place.rel;

    return (await stat(place.real)).isDirectory() ? undefined : `${raw.cwd} is not a folder`;
}

/** What a path of a launch file (`cwd`, `envFile`) leads to inside the place. */
interface InPlace {
    /** The real path, or where it would be when nothing is there. */
    real: string;
    /** The path below the place with `/` separators, `''` for the place itself. */
    rel: string;
    exists: boolean;
}

/**
 * Where `text` (relative to `root`, `${workspaceFolder}` allowed) leads, when no path, link or variable takes it out of the place; `undefined` when it does. A path that is not there
 * is judged by its spelling.
 */
async function resolveInPlace(root: string, text: string): Promise<InPlace | undefined> {
    const wanted = resolve(root, text.replaceAll(WORKSPACE_FOLDER, root));

    if (!isBelow(root, wanted, { allowSelf: true })) {
        return undefined;
    }

    let real: string;

    try {
        real = await realpath(wanted);
    } catch {
        return { real: wanted, rel: below(root, wanted), exists: false };
    }

    if (!isBelow(root, real, { allowSelf: true }) || isAbsolute(relative(root, real))) {
        return undefined;
    }

    return { real, rel: below(root, real), exists: true };
}

/** The path of `path` below `root`, with `/` separators. */
const below = (root: string, path: string): string => relative(root, path).split(sep).join('/');

function readEnv(raw: Record<string, unknown>, entry: ServerEntry): string | undefined {
    if (!isSet(raw.env)) {
        return undefined;
    }

    if (!isRecord(raw.env) || Object.keys(raw.env).length > MAX_ENV) {
        return `env must be an object of at most ${MAX_ENV} variables`;
    }

    for (const [key, value] of Object.entries(raw.env)) {
        if (key === '' || key.includes('=') || key.includes('\0')) {
            return 'env has a variable name that cannot be one';
        }

        if (RESERVED_ENV.test(key)) {
            return `env sets ${key}, which a server cannot set`;
        }

        if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
            return `env ${key} must be a text`;
        }

        if (String(value).includes('\0')) {
            return `env ${key} has a character it cannot have`;
        }

        entry.env[key] = String(value);
    }

    return undefined;
}

/** The address a server says to open: on this machine, and at the port of `port`. The default is `http://localhost:<port>`, set with the port. */
function readUrl(raw: Record<string, unknown>, entry: ServerEntry): string | undefined {
    if (!isSet(raw.url)) {
        return undefined;
    }

    const url = readAddress(raw.url);

    if (typeof url === 'string') {
        return url;
    }

    if (!isLocalHost(url.hostname)) {
        return 'url must be on this machine, at localhost';
    }

    if (entry.port === null) {
        return 'url needs port to be set too';
    }

    if (portOfAddress(url) !== entry.port) {
        return 'The port of url is not port';
    }

    entry.url = shown(url);

    return undefined;
}

/**
 * The address of a link, on this machine or not. One on this machine gives the entry its port (the address's own, the scheme's default when it has none), which `port` may name but
 * not change; one elsewhere has no port the daemon can look at, and a `port` the entry names is left unread.
 */
function readLink(raw: Record<string, unknown>, entry: ServerEntry): string | undefined {
    const url = readAddress(raw.url);

    if (typeof url === 'string') {
        return url;
    }

    if (isLocalHost(url.hostname)) {
        const port = portOfAddress(url);

        if (port < 1) {
            return 'url has a port that cannot be used';
        }

        if (isSet(raw.port)) {
            const named = portOf(raw.port);

            if (typeof named === 'string') {
                return named;
            }

            if (named !== port) {
                return 'The port of url is not port';
            }
        }

        entry.port = port;
    }

    entry.url = shown(url);

    return undefined;
}

/** A `url` field as an address: http or https, no credentials. Why it is not one, when it is not. */
function readAddress(value: unknown): URL | string {
    if (typeof value !== 'string') {
        return 'url must be a text';
    }

    if (value.length > MAX_WORD_LENGTH) {
        return 'url is too long';
    }

    let url: URL;

    try {
        url = new URL(value.trim());
    } catch {
        return 'url is not an address';
    }

    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        return 'url must start with http or https';
    }

    if (url.username !== '' || url.password !== '') {
        return 'url must not have a user name or a password';
    }

    return url;
}

/** The port an address names, the scheme's own when it names none. */
const portOfAddress = (url: URL): number => Number(url.port || (url.protocol === 'https:' ? 443 : 80));

/** An address as the row shows it: the origin alone when there is nothing after it. */
const shown = (url: URL): string =>
    url.pathname === '/' && url.search === '' && url.hash === '' ? url.origin : url.href;

/** `localhost` and the names that end in it, and the loopback addresses: the machine the daemon runs on. */
function isLocalHost(hostname: string): boolean {
    const host = hostname.toLowerCase();

    return host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '[::1]';
}

/** A word of the command line as a shell would need it written; only a person reads it. */
function displayWord(word: string): string {
    return /^[\w@%+=:,./\\-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** A field the file gives a value to: `null` is as good as leaving it out. */
const isSet = (value: unknown): boolean => value !== undefined && value !== null;
