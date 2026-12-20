import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { SERVER_FILES } from '@clowdy/protocol';

import { CommandError, errorMessage, unavailable } from '../errors';
import { isBelow, locate } from '../fs/paths';
import { BRANCH_INPUT_DEFAULT, readLaunchBranch, readServerInputs, SERVER_INPUT_MARKER } from './inputs';

import type { ServerFileProblem, ServerInputField, ServerKind } from '@clowdy/protocol';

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
    inputs?: ServerInputField[];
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
/** An `envFile` is a few lines of `KEY=value`; one larger than this is not one and is not read on every poll. */
const MAX_ENV_FILE_BYTES = 64 * 1024;
const MAX_ENV_FILE_VARIABLES = 500;

// biome-ignore lint/suspicious/noControlCharactersInRegex: a control character in a name or a command is a second line typed into a shell
const CONTROL = /[\u0000-\u001F\u007F]/;
/** What a launch file may set that the daemon keeps to itself (`NEVER_INHERITED` starts with the same prefix). */
const RESERVED_ENV = /^CLOWDY_/i;
const WORKSPACE_FOLDER = '${workspaceFolder}';
/** `${env:NAME}`, as Visual Studio Code writes it: what a `port` and a `url` may hold. Global, so for `replace` only: `HAS_VARIABLE` asks. */
const VARIABLE = /\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;
const HAS_VARIABLE = /\$\{env:[A-Za-z_][A-Za-z0-9_]*\}/;
const PORT_PROBLEM = 'port must be a whole number from 1 to 65535';

/** A line of an env file: an optional `export`, the name and what follows the `=`. */
const ENV_LINE = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/;
const ENV_ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t', '"': '"', '\\': '\\' };

/** What one read of the launch files shares between its entries. */
interface Scope {
    /** The place's real folder, which an `envFile` and a `cwd` stay inside. */
    root: string;
    /** The env files read so far in this pass, by the text that names them: one that several entries name is read once. */
    envFiles: Map<string, Promise<EnvFile>>;
    branch?: Promise<string | undefined>;
}

/** An env file as read: its variables, or why it cannot be used (a phrase that names the file and never a value). */
type EnvFile = { path: string; vars: Map<string, string> } | { problem: string };

/** Where an entry's variables come from, in order: its own `env`, then its `envFile`. The daemon's own environment is not asked: the app does not start from the person's shell. */
interface Variables {
    env: Record<string, string>;
    file?: EnvFile;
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
    const scope: Scope = { root, envFiles: new Map() };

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
 * command is a server; one with a `url` and no command is a link. A `port` and a `url` may name a variable (`${env:PORT}`), which is looked up in the entry's own `env`, then in its `envFile`.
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

    const inputs = readServerInputs(raw.inputs, entry.command?.args);
    if (typeof inputs === 'string') {
        entry.problem = inputs;

        return entry;
    }
    if (inputs) {
        if (inputs.some(field => field.default === BRANCH_INPUT_DEFAULT)) {
            const branch = await (scope.branch ??= readLaunchBranch(scope.root));
            for (const field of inputs) {
                if (field.default === BRANCH_INPUT_DEFAULT) field.default = branch;
            }
        }
        entry.inputs = inputs;
    }

    const envProblem = readEnv(raw, entry);
    const envFile = await readEnvFile(raw, scope);
    const variables: Variables = { env: entry.env, file: envFile };
    // A file that cannot be used is a problem of every entry that names it, even one that asks nothing of it.
    const fileProblem = envFile && 'problem' in envFile ? envFile.problem : undefined;

    if (entry.kind === 'link') {
        entry.cwd = '';
        entry.problem = readLink(raw, entry, variables) ?? envProblem ?? fileProblem ?? null;
    } else {
        entry.problem =
            readPort(raw, entry, variables) ??
            (await readCwd(raw, entry, scope.root)) ??
            envProblem ??
            readUrl(raw, entry, variables) ??
            fileProblem ??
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
    if (main.includes(SERVER_INPUT_MARKER)) return 'Use input references in command arguments';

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

/** The port of a server: a number, or a text that names a variable. */
function readPort(raw: Record<string, unknown>, entry: ServerEntry, variables: Variables): string | undefined {
    if (!isSet(raw.port)) {
        return undefined;
    }

    const port = portOf(raw.port, variables);

    if (typeof port === 'string') {
        return port;
    }

    entry.port = port;
    entry.url = `http://localhost:${port}`;

    return undefined;
}

/** The port a `port` field gives, or why it gives none. A text counts only when it names a variable, and only whole numbers do after that. */
function portOf(value: unknown, variables: Variables): number | string {
    let port = value;

    if (typeof value === 'string') {
        if (!HAS_VARIABLE.test(value)) {
            return PORT_PROBLEM;
        }

        const filled = fillIn(value, variables);

        if ('problem' in filled) {
            return filled.problem;
        }

        port = /^\d{1,5}$/.test(filled.text.trim()) ? Number(filled.text.trim()) : undefined;
    }

    return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65_535 ? port : PORT_PROBLEM;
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
function readUrl(raw: Record<string, unknown>, entry: ServerEntry, variables: Variables): string | undefined {
    if (!isSet(raw.url)) {
        return undefined;
    }

    const url = readAddress(raw.url, variables);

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
function readLink(raw: Record<string, unknown>, entry: ServerEntry, variables: Variables): string | undefined {
    const url = readAddress(raw.url, variables);

    if (typeof url === 'string') {
        return url;
    }

    if (isLocalHost(url.hostname)) {
        const port = portOfAddress(url);

        if (port < 1) {
            return 'url has a port that cannot be used';
        }

        if (isSet(raw.port)) {
            const named = portOf(raw.port, variables);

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

/** A `url` field as an address: http or https, no credentials, its variables filled in. Why it is not one, when it is not. */
function readAddress(value: unknown, variables: Variables): URL | string {
    if (typeof value !== 'string') {
        return 'url must be a text';
    }

    if (value.length > MAX_WORD_LENGTH) {
        return 'url is too long';
    }

    const filled = fillIn(value.trim(), variables);

    if ('problem' in filled) {
        return filled.problem;
    }

    let url: URL;

    try {
        url = new URL(filled.text.trim());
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

/** The env file an entry names, read once for all the entries of a pass; `undefined` when it names none. */
function readEnvFile(raw: Record<string, unknown>, scope: Scope): Promise<EnvFile> | undefined {
    const { envFile } = raw;

    if (!isSet(envFile)) {
        return undefined;
    }

    if (typeof envFile !== 'string' || envFile.trim() === '') {
        return Promise.resolve({ problem: 'envFile must be a text' });
    }

    if (envFile.length > MAX_WORD_LENGTH || CONTROL.test(envFile)) {
        return Promise.resolve({ problem: 'envFile has a control character or is too long' });
    }

    let read = scope.envFiles.get(envFile);

    if (!read) {
        read = loadEnvFile(scope.root, envFile);
        scope.envFiles.set(envFile, read);
    }

    return read;
}

/** Reads an env file of the place. It is the place's own file, never the checkout's behind a worktree: a `.env` is not committed, and each worktree keeps its own. */
async function loadEnvFile(root: string, text: string): Promise<EnvFile> {
    const place = await resolveInPlace(root, text);

    if (!place) {
        return { problem: 'envFile leads out of the project folder' };
    }

    const path = place.rel === '' ? '.' : place.rel;

    if (!place.exists) {
        return { problem: `${path} does not exist` };
    }

    try {
        const info = await stat(place.real);

        if (!info.isFile()) {
            return { problem: `${path} is not a file` };
        }

        if (info.size > MAX_ENV_FILE_BYTES) {
            return { problem: `${path} is too large` };
        }

        const vars = parseEnvFile(await readFile(place.real, 'utf8'));

        return vars ? { path, vars } : { problem: `${path} has more than ${MAX_ENV_FILE_VARIABLES} variables` };
    } catch (error) {
        const { code } = error as NodeJS.ErrnoException;

        return {
            problem: code === 'EACCES' || code === 'EPERM' ? `Not allowed to read ${path}` : `Couldn't read ${path}`,
        };
    }
}

/**
 * The variables of a dotenv file: `KEY=value` lines, `#` comments, an optional `export`, single or double quotes. A value never runs over a line and nothing in it is interpolated; a line
 * that is none of these is skipped. `undefined` when there are more variables than a file may have.
 */
function parseEnvFile(text: string): Map<string, string> | undefined {
    const vars = new Map<string, string>();

    for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
        const match = ENV_LINE.exec(line.trim());
        const value = match ? envValue(match[2]) : undefined;

        if (match && value !== undefined) {
            vars.set(match[1], value);

            if (vars.size > MAX_ENV_FILE_VARIABLES) {
                return undefined;
            }
        }
    }

    return vars;
}

/** The value after the `=` of a line: what is inside the quotes, or the text up to a ` #` comment. `undefined` for a quote that is not closed on the line (a value over several lines is not read). */
function envValue(text: string): string | undefined {
    const quote = text[0];

    if (quote !== '"' && quote !== "'") {
        return text.startsWith('#') ? '' : (text.split(/\s#/, 1)[0] ?? '').trim();
    }

    let value = '';

    for (let index = 1; index < text.length; index++) {
        const char = text[index];

        if (char === quote) {
            return value;
        }

        if (quote === '"' && char === '\\' && index + 1 < text.length) {
            const next = text[++index];

            value += ENV_ESCAPES[next] ?? `\\${next}`;
        } else {
            value += char;
        }
    }

    return undefined;
}

/** `text` with each `${env:NAME}` replaced by what the entry's variables say, or the first thing that is missing. Nothing in a value is expanded again. */
function fillIn(text: string, variables: Variables): { text: string } | { problem: string } {
    let problem: string | undefined;
    const filled = text.replace(VARIABLE, (_match, name: string) => {
        const value = lookUp(name, variables);

        if (value === undefined) {
            problem ??= missingVariable(name, variables);
        }

        return value ?? '';
    });

    return problem === undefined ? { text: filled } : { problem };
}

/** The value of a variable: the entry's own `env` first, then its `envFile`. A variable set to nothing is not set. */
function lookUp(name: string, { env, file }: Variables): string | undefined {
    const own = Object.hasOwn(env, name) ? env[name] : undefined;

    return own || (file && 'vars' in file ? file.vars.get(name) : undefined) || undefined;
}

/** Why a variable has no value: the name, and where it was looked for. A file that could not be read is the reason when there is one. */
function missingVariable(name: string, { env, file }: Variables): string {
    if (file && 'problem' in file) {
        return file.problem;
    }

    if (!file) {
        return `${name} is not set in env`;
    }

    return `${name} is not set in ${Object.keys(env).length > 0 ? 'env or ' : ''}${file.path}`;
}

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
