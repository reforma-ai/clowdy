import { createHash, randomUUID } from 'node:crypto';
import {
    createReadStream,
    createWriteStream,
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    readlinkSync,
    realpathSync,
    renameSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { delimiter, join, posix, resolve, sep } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';

import { runProgram } from '../process/run';
import { readLimited } from './updater';

import type { ReadableStream as WebReadableStream } from 'node:stream/web';

/**
 * A Node.js of Clowdy's own, for a host that has none or one older than a CLI needs (the managed npm copies of the Providers page are installed with npm, and the CLIs
 * they put in place start with `#!/usr/bin/env node`). It comes from the official distribution of nodejs.org over https into `<dataDir>/node/<version>`, as the account that
 * runs the daemon: no root, nothing outside the data folder. The person's own Node.js wins wherever it works (`chooseNode`); this one is the fallback.
 *
 * The checks: the file is the one `SHASUMS256.txt` of the same release names (a corrupted or swapped download, not a compromised nodejs.org: the sums are not signed here, so
 * the GPG signature of that file is not checked), the download stops at `ARCHIVE_LIMIT`, the archive is read header by header before anything is unpacked and refused when a
 * path is absolute or leaves the folder, when a link points out of it or a path passes through a link, or when it holds a device; the unpacked tree is walked again, and the
 * `node` in it has to print the version that was asked for.
 */

export const NODE_DIST = 'https://nodejs.org/dist';

/** The biggest archive taken: the current ones are about 30 to 50 MB. */
export const ARCHIVE_LIMIT = 100 * 1024 * 1024;
/** What an archive may unpack to, counted as the tar stream is read: a Node.js is about 200 MB. */
const UNPACKED_LIMIT = 1024 * 1024 * 1024;
const ENTRY_LIMIT = 100_000;
const LIST_LIMIT = 8 * 1024 * 1024;
const SUMS_LIMIT = 256 * 1024;
const EXTRA_LIMIT = 1024 * 1024;
const LIST_TIMEOUT_MS = 30_000;
const ARCHIVE_TIMEOUT_MS = 10 * 60_000;
const UNPACK_TIMEOUT_MS = 5 * 60_000;
const BLOCK = 512;

export const NEEDS_NODE_AND_NPM = 'Install Node.js and npm in the selected environment, then try again';

/** What the person is told where Clowdy installs no Node.js (Windows): what to install themselves. */
export const installNodeYourself = (minimum: string): string =>
    `Install Node.js ${minimum} or newer from https://nodejs.org, then check again`;

/** A stable `major.minor.patch`; anything else (a prerelease, a codename) is not compared. */
export function versionParts(value: string | undefined): number[] | undefined {
    if (!value || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)) return undefined;
    const parts = value.split('.').map(Number);

    return parts.every(Number.isSafeInteger) ? parts : undefined;
}

/** Negative when `a` is older than `b`. */
function order(a: readonly number[], b: readonly number[]): number {
    return a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!;
}

/** The highest `minNode` any provider declares, which a private Node.js has to meet to serve them all. */
export function highestMinNode(minimums: readonly (string | undefined)[]): string {
    let best: number[] = [0, 0, 0];

    for (const minimum of minimums) {
        const parts = versionParts(minimum);

        if (parts && order(parts, best) > 0) best = parts;
    }

    return best.join('.');
}

/** What the person's own environment has: the programs the search path finds and the version of `node`. */
export interface SystemNode {
    node?: string;
    npm?: string;
    version?: string;
}

export interface PrivateNode {
    version: string;
    dir: string;
    bin: string;
}

/** The Node.js Clowdy installed, if one is there: `<dataDir>/node/current` names the version, and its `bin/node` has to exist. */
export function privateNode(dataDir: string | undefined): PrivateNode | undefined {
    if (!dataDir) return undefined;

    try {
        const root = join(dataDir, 'node');
        const version = readFileSync(join(root, 'current'), 'utf8').trim();

        if (!versionParts(version)) return undefined;

        const dir = join(root, version);
        const bin = join(dir, 'bin');

        return existsSync(join(bin, 'node')) ? { version, dir, bin } : undefined;
    } catch {
        return undefined;
    }
}

/** The folders `Discovery` puts after the person's own on the search path: the private Node.js's `bin`, when there is one. Asked each time, so an install shows at once. */
export const privateNodeDirs =
    (dataDir: string | undefined): (() => string[]) =>
    () => {
        const bin = privateNode(dataDir)?.bin;

        return bin ? [bin] : [];
    };

export type NodeChoice =
    /** The person's own Node.js (and npm, where asked) does the job: nothing is added to the search path in front of it. */
    | { source: 'system' }
    /** Clowdy's own does, and the person's does not: its `bin` goes first on the search path. */
    | { source: 'private'; bin: string; version: string }
    /** Neither does. `found` is the version of the person's, `npm` whether it has npm. */
    | { source: 'none'; state: 'missing' | 'old'; found?: string; npm: boolean };

/**
 * Which Node.js a program that needs at least `minNode` runs on. The person's own where it works (`needNpm`: an install also needs their npm), else Clowdy's private
 * copy where it works, else none.
 */
export function chooseNode(
    system: SystemNode | undefined,
    own: PrivateNode | undefined,
    minNode: string | undefined,
    needNpm: boolean
): NodeChoice {
    const minimum = versionParts(minNode);
    const meets = (version: string | undefined) => {
        const parts = versionParts(version);

        return !minimum || (!!parts && order(parts, minimum) >= 0);
    };

    // A client with no minimum runs on any Node.js, which an npm that is there comes with; one with a minimum needs the version to be read and to meet it.
    if ((!needNpm || system?.npm) && (!minimum || (system?.node && meets(system.version)))) return { source: 'system' };

    if (own && meets(own.version)) return { source: 'private', bin: own.bin, version: own.version };

    return {
        source: 'none',
        state: system?.node && versionParts(system.version) && !meets(system.version) ? 'old' : 'missing',
        ...(system?.version && { found: system.version }),
        npm: !!system?.npm,
    };
}

/** What the install button says when no Node.js works, for the job that needed one. */
export function nodeNeededMessage(
    choice: Extract<NodeChoice, { source: 'none' }>,
    minNode: string | undefined
): string {
    return !choice.npm || !minNode
        ? NEEDS_NODE_AND_NPM
        : `Install Node.js ${minNode} or newer in the selected environment`;
}

/** The search path with the private Node.js in front of it, for what the person's own cannot serve. */
export function withNodeFirst(choice: NodeChoice, path: string): string {
    return choice.source === 'private' ? `${choice.bin}${delimiter}${path}` : path;
}

/** The names nodejs.org uses for this machine: `index.json` lists `osx-arm64-tar`, the archive is `node-v22.12.0-darwin-arm64.tar.gz`. */
export function nodeTarget(platform: NodeJS.Platform, arch: string): { index: string; slug: string } | undefined {
    if (platform === 'linux' && (arch === 'x64' || arch === 'arm64'))
        return { index: `linux-${arch}`, slug: `linux-${arch}` };

    if (platform === 'darwin' && (arch === 'x64' || arch === 'arm64'))
        return { index: `osx-${arch}-tar`, slug: `darwin-${arch}` };

    return undefined;
}

/** The newest release of the list that is an LTS, has the file for this machine and is at least `minimum`; as `22.12.0`, or `undefined`. */
export function pickRelease(list: unknown, target: { index: string }, minimum: string): string | undefined {
    const lowest = versionParts(minimum);

    if (!Array.isArray(list) || !lowest) return undefined;

    let best: number[] | undefined;

    for (const item of list as unknown[]) {
        if (!item || typeof item !== 'object') continue;

        const { version, lts, files } = item as Record<string, unknown>;

        // `lts` is `false`, or the codename of the line.
        if (typeof version !== 'string' || !version.startsWith('v') || typeof lts !== 'string' || !lts) continue;

        const parts = versionParts(version.slice(1));

        if (!parts || !Array.isArray(files) || !files.includes(target.index) || order(parts, lowest) < 0) continue;

        if (!best || order(parts, best) > 0) best = parts;
    }

    return best?.join('.');
}

/** The sum `SHASUMS256.txt` names for `file`: lines of `<64 hex digits>  <file name>`. */
export function sumOf(text: string, file: string): string | undefined {
    const found = text
        .split('\n')
        .map(line => /^([0-9a-f]{64}) [ *](.+)$/i.exec(line.trim()))
        .filter(match => match?.[2] === file);

    return found.length === 1 ? found[0]![1]!.toLowerCase() : undefined;
}

/* ------------------------------------------------------------------------------------------------ */

export interface TarEntry {
    name: string;
    type: 'file' | 'dir' | 'symlink' | 'hardlink' | 'other';
    link: string;
}

const text = (block: Buffer, from: number, to: number): string => {
    const field = block.subarray(from, to);
    const end = field.indexOf(0);

    return field.subarray(0, end === -1 ? field.length : end).toString('utf8');
};

/** A number field: octal digits, or base 256 when the first byte has its high bit set (the size of a file over 8 GB). */
function number(block: Buffer, from: number, to: number): number {
    let value = 0;

    if (block[from]! & 0x80) {
        value = block[from]! & 0x7f;

        for (let at = from + 1; at < to; at++) value = value * 256 + block[at]!;
    } else {
        const digits = text(block, from, to).trim();

        if (digits && !/^[0-7]+$/.test(digits)) throw new Error('The archive is not a valid tar file');

        value = digits ? Number.parseInt(digits, 8) : 0;
    }

    if (!Number.isSafeInteger(value)) throw new Error('The archive is not a valid tar file');

    return value;
}

/** Reads the headers of a tar stream as it arrives and keeps what each says (pax and GNU long names included); the data of the files is skipped, not kept. */
export class TarScanner {
    readonly entries: TarEntry[] = [];
    private ended = false;
    private header = Buffer.alloc(BLOCK);
    private filled = 0;
    private skip = 0;
    private extra?: { kind: string; size: number; got: number; chunks: Buffer[] };
    private next: { name?: string; link?: string; size?: number } = {};

    push(chunk: Buffer): void {
        let at = 0;

        while (at < chunk.length && !this.ended) {
            if (this.extra) {
                const take = Math.min(this.extra.size - this.extra.got, chunk.length - at);

                this.extra.chunks.push(Buffer.from(chunk.subarray(at, at + take)));
                this.extra.got += take;
                at += take;

                if (this.extra.got === this.extra.size) this.finishExtra();
            } else if (this.skip > 0) {
                const take = Math.min(this.skip, chunk.length - at);

                this.skip -= take;
                at += take;
            } else {
                const take = Math.min(BLOCK - this.filled, chunk.length - at);

                chunk.copy(this.header, this.filled, at, at + take);
                this.filled += take;
                at += take;

                if (this.filled === BLOCK) {
                    this.filled = 0;
                    this.read(this.header);
                }
            }
        }
    }

    /** Throws when the stream ended inside an entry. */
    finish(): void {
        if (!this.ended && (this.filled !== 0 || this.extra || this.skip !== 0))
            throw new Error('The archive is cut short');
    }

    private read(block: Buffer): void {
        if (block.every(byte => byte === 0)) {
            this.ended = true;

            return;
        }

        let sum = 0;

        for (let at = 0; at < BLOCK; at++) sum += at >= 148 && at < 156 ? 0x20 : block[at]!;

        if (sum !== number(block, 148, 156)) throw new Error('The archive is not a valid tar file');

        const kind = String.fromCharCode(block[156]!) === '\0' ? '0' : String.fromCharCode(block[156]!);
        const size = this.next.size ?? number(block, 124, 136);
        const padded = Math.ceil(size / BLOCK) * BLOCK;

        if (['x', 'g', 'L', 'K'].includes(kind)) {
            if (size > EXTRA_LIMIT) throw new Error('The archive is not a valid tar file');

            this.extra = { kind, size, got: 0, chunks: [] };

            if (size === 0) this.finishExtra();

            return;
        }

        const prefix = text(block, 257, 262) === 'ustar' ? text(block, 345, 500) : '';
        const name = this.next.name ?? (prefix ? `${prefix}/${text(block, 0, 100)}` : text(block, 0, 100));
        const link = this.next.link ?? text(block, 157, 257);
        const type =
            kind === '0' || kind === '7'
                ? 'file'
                : kind === '5'
                  ? 'dir'
                  : kind === '2'
                    ? 'symlink'
                    : kind === '1'
                      ? 'hardlink'
                      : 'other';

        this.next = {};
        this.entries.push({ name, type, link });

        if (this.entries.length > ENTRY_LIMIT) throw new Error('The archive holds more files than Node.js does');

        // A directory or a link has no data; what POSIX leaves unnamed holds data like a file.
        this.skip = type === 'dir' || type === 'symlink' || type === 'hardlink' ? 0 : padded;
    }

    private finishExtra(): void {
        const { kind, size, chunks } = this.extra!;
        const data = Buffer.concat(chunks);

        this.extra = undefined;
        this.skip = Math.ceil(size / BLOCK) * BLOCK - size;

        if (kind === 'L') this.next.name = text(data, 0, data.length);
        else if (kind === 'K') this.next.link = text(data, 0, data.length);
        else if (kind === 'x') this.readPax(data);
    }

    /** Records of `<length> <key>=<value>\n`: the path, the link and the size of the next entry. */
    private readPax(data: Buffer): void {
        let at = 0;

        while (at < data.length) {
            const space = data.indexOf(0x20, at);
            const length = space === -1 ? 0 : Number.parseInt(data.subarray(at, space).toString('ascii'), 10);

            if (!(length > space - at) || at + length > data.length)
                throw new Error('The archive is not a valid tar file');

            const record = data.subarray(space + 1, at + length - 1).toString('utf8');
            const equals = record.indexOf('=');
            const key = record.slice(0, equals);
            const value = record.slice(equals + 1);

            if (key === 'path') this.next.name = value;
            else if (key === 'linkpath') this.next.link = value;
            else if (key === 'size') {
                const size = Number(value);

                if (!Number.isSafeInteger(size) || size < 0) throw new Error('The archive is not a valid tar file');

                this.next.size = size;
            }

            at += length;
        }
    }
}

/** The entries of a `.tar.gz`, read without unpacking it. */
export async function scanArchive(file: string): Promise<TarEntry[]> {
    const scanner = new TarScanner();
    const unzip = createGunzip();
    let total = 0;

    createReadStream(file)
        .on('error', error => unzip.destroy(error))
        .pipe(unzip);

    for await (const chunk of unzip as AsyncIterable<Buffer>) {
        total += chunk.length;

        if (total > UNPACKED_LIMIT) throw new Error('The archive unpacks to more than Node.js should');

        scanner.push(chunk);
    }

    scanner.finish();

    return scanner.entries;
}

const unsafe = (name: string) => new Error(`The archive holds a path that is not safe (${name.slice(0, 80)})`);

/** A path inside the archive as `a/b`, or `undefined` for one that is absolute, empty, holds `..` or a NUL. */
function inside(raw: string): string | undefined {
    if (!raw || raw.includes('\0') || raw.startsWith('/') || /^[A-Za-z]:/.test(raw) || raw.split('/').includes('..'))
        return undefined;

    const name = posix
        .normalize(raw)
        .replace(/^(\.\/)+/, '')
        .replace(/\/+$/, '');

    return name && name !== '.' ? name : undefined;
}

const within = (name: string, top: string) => name === top || name.startsWith(`${top}/`);

/**
 * Refuses an archive that is not one Node.js folder with its `bin/node`: a path that is absolute or has `..`, an entry outside the folder, a device, a link that points out of
 * the folder, a path through a link.
 */
export function checkArchive(entries: readonly TarEntry[], top: string): void {
    const links = new Set<string>();
    const names: string[] = [];
    let hasNode = false;

    for (const entry of entries) {
        const name = inside(entry.name);

        if (!name || !within(name, top)) throw unsafe(entry.name);

        if (entry.type === 'other') throw new Error(`The archive holds a file Node.js does not ship (${name})`);

        if (entry.type === 'symlink') {
            // A link may climb (`../lib/node_modules/npm/bin/npm-cli.js`) as long as it ends below the folder.
            const bad = !entry.link || entry.link.startsWith('/') || entry.link.includes('\0');
            const resolved = bad ? undefined : posix.join(posix.dirname(name), entry.link);

            if (!resolved || !within(resolved, top)) throw unsafe(`${name} -> ${entry.link}`);

            links.add(name);
        }

        if (entry.type === 'hardlink') {
            const target = inside(entry.link);

            if (!target || !within(target, top)) throw unsafe(`${name} -> ${entry.link}`);
        }

        if (name === `${top}/bin/node` && entry.type === 'file') hasNode = true;

        names.push(name);
    }

    for (const name of names) {
        for (let cut = name.indexOf('/'); cut !== -1; cut = name.indexOf('/', cut + 1)) {
            if (links.has(name.slice(0, cut))) throw unsafe(name);
        }
    }

    if (!hasNode) throw new Error('The archive has no bin/node');
}

/** Walks what was unpacked: only files, folders and links that stay inside it. */
function checkTree(root: string): void {
    const real = realpathSync(root);
    const walk = (dir: string): void => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const path = join(dir, entry.name);

            if (entry.isSymbolicLink()) {
                const target = resolve(dir, readlinkSync(path));

                if (target !== real && !target.startsWith(real + sep)) throw unsafe(path);
            } else if (entry.isDirectory()) walk(path);
            else if (!entry.isFile()) throw unsafe(path);
        }
    };

    walk(real);
}

/* ------------------------------------------------------------------------------------------------ */

async function fetchOk(fetcher: typeof fetch, url: string, signal: AbortSignal, timeoutMs: number): Promise<Response> {
    const response = await fetcher(url, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        redirect: 'follow',
    });

    if (!response.ok) throw new Error(`Node.js could not be downloaded (HTTP ${response.status})`);

    if (response.url && !response.url.startsWith('https://'))
        throw new Error('Node.js was sent from an address that is not https');

    return response;
}

async function fetchText(fetcher: typeof fetch, url: string, signal: AbortSignal, limit: number): Promise<string> {
    const response = await fetchOk(fetcher, url, signal, LIST_TIMEOUT_MS);
    const length = Number(response.headers.get('content-length') ?? 0);
    const body = length > limit ? undefined : await readLimited(response, limit);

    if (body === undefined) throw new Error('The Node.js release list is larger than it should be');

    return body;
}

/** Writes the body to `file`, stopping the moment it is longer than `limit`; answers with the SHA-256 of what was written. */
async function download(response: Response, file: string, limit: number, signal: AbortSignal): Promise<string> {
    if (Number(response.headers.get('content-length') ?? 0) > limit || !response.body)
        throw new Error('The Node.js download is larger than it should be');

    const hash = createHash('sha256');
    let size = 0;
    const count = new Transform({
        transform(chunk: Buffer, _encoding, done) {
            size += chunk.length;

            if (size > limit) return done(new Error('The Node.js download is larger than it should be'));

            hash.update(chunk);
            done(null, chunk);
        },
    });

    await pipeline(
        Readable.fromWeb(response.body as unknown as WebReadableStream<Uint8Array>),
        count,
        createWriteStream(file, { mode: 0o600 }),
        { signal }
    );

    return hash.digest('hex');
}

export interface NodeInstallOptions {
    dataDir: string;
    fetcher: typeof fetch;
    signal: AbortSignal;
    platform: NodeJS.Platform;
    arch: string;
    /** The lowest version the release has to be: the highest `minNode` of the providers. */
    minimum: string;
    /** The search path `tar` is looked for in. */
    path: string;
    onProgress?: (message: string) => void;
    /** For tests: a smaller `ARCHIVE_LIMIT`. */
    archiveLimit?: number;
}

/**
 * What the person is told when the Node.js that was downloaded cannot start. The official Linux builds link `libatomic.so.1`, which a bare Debian or Ubuntu host (a container image)
 * lacks and only an administrator can add (seen on Ubuntu 24.04 arm64, 2026-12-03); other loader errors are shown in the loader's own words.
 */
export function whyNodeDoesNotRun(error: string): string {
    if (/libatomic/i.test(error))
        return 'Node.js needs the libatomic1 package on this server: install it as an administrator (Debian and Ubuntu: `sudo apt install libatomic1`), then try again';

    const said = error
        .split('\n')
        .map(line => line.trim())
        .find(Boolean);

    return `The Node.js that was downloaded does not run on this system${said ? `: ${said.slice(0, 160)}` : ''}`;
}

/** Makes `<dataDir>/node/current` point at `version`, in one step. */
function point(root: string, version: string): void {
    const next = join(root, `current-${randomUUID()}`);

    writeFileSync(next, version, { mode: 0o600 });
    renameSync(next, join(root, 'current'));
}

/**
 * Installs the newest LTS release of Node.js that has a file for this machine and is at least `minimum`, and makes it the private one. Releases already there stay (a running
 * agent may be using one). Throws with a message for the card.
 */
export async function installPrivateNode(options: NodeInstallOptions): Promise<{ version: string }> {
    const { dataDir, fetcher, signal, onProgress } = options;
    const target = nodeTarget(options.platform, options.arch);

    if (!target) throw new Error(`Node.js has no download for ${options.platform} on ${options.arch}`);

    const tar = Bun.which('tar', { PATH: options.path });

    if (!tar) throw new Error('Install tar in the selected environment, then try again');

    const root = join(dataDir, 'node');

    mkdirSync(root, { recursive: true, mode: 0o700 });

    for (const entry of readdirSync(root)) {
        if (entry.startsWith('.tmp-')) rmSync(join(root, entry), { recursive: true, force: true });
    }

    onProgress?.('Looking for the newest Node.js');

    let list: unknown;

    try {
        list = JSON.parse(await fetchText(fetcher, `${NODE_DIST}/index.json`, signal, LIST_LIMIT));
    } catch (error) {
        if (error instanceof SyntaxError) throw new Error('The Node.js release list is not valid');

        throw error;
    }

    const version = pickRelease(list, target, options.minimum);

    if (!version)
        throw new Error(
            `nodejs.org lists no Node.js ${options.minimum} or newer for ${target.slug} that Clowdy can install`
        );

    const dest = join(root, version);

    if (existsSync(join(dest, 'bin', 'node'))) {
        point(root, version);

        return { version };
    }

    const top = `node-v${version}-${target.slug}`;
    const file = `${top}.tar.gz`;
    const sum = sumOf(await fetchText(fetcher, `${NODE_DIST}/v${version}/SHASUMS256.txt`, signal, SUMS_LIMIT), file);

    if (!sum) throw new Error(`nodejs.org gives no checksum for ${file}`);

    const work = join(root, `.tmp-${randomUUID()}`);
    const unpacked = join(work, 'unpacked');
    const archive = join(work, file);

    mkdirSync(unpacked, { recursive: true, mode: 0o700 });

    try {
        onProgress?.(`Downloading Node.js ${version}`);

        const response = await fetchOk(fetcher, `${NODE_DIST}/v${version}/${file}`, signal, ARCHIVE_TIMEOUT_MS);
        const actual = await download(response, archive, options.archiveLimit ?? ARCHIVE_LIMIT, signal);

        if (actual !== sum) throw new Error('The download does not match its checksum, so it was not used');

        onProgress?.('Checking the archive');
        checkArchive(await scanArchive(archive), top);

        onProgress?.('Unpacking Node.js');

        const run = await runProgram(
            tar,
            ['-xzf', archive, '-C', unpacked, '--strip-components=1', '--no-same-owner'],
            {
                env: { PATH: options.path },
                cwd: work,
                timeoutMs: UNPACK_TIMEOUT_MS,
                maxChars: 8192,
                signal,
            }
        );

        if (run.error === 'stopped') throw new Error('The installation was interrupted');

        if (run.code !== 0) throw new Error('Node.js could not be unpacked');

        checkTree(unpacked);

        const shown = await runProgram(join(unpacked, 'bin', 'node'), ['--version'], {
            env: { PATH: '/usr/bin:/bin', HOME: work },
            cwd: work,
            timeoutMs: 20_000,
            maxChars: 1024,
            signal,
        });

        if (shown.code !== 0 || shown.stdout.trim() !== `v${version}`) throw new Error(whyNodeDoesNotRun(shown.stderr));

        rmSync(dest, { recursive: true, force: true });
        renameSync(unpacked, dest);
        point(root, version);

        return { version };
    } finally {
        rmSync(work, { recursive: true, force: true });
    }
}
