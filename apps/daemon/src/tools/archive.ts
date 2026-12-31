import { createHash, randomUUID } from 'node:crypto';
import {
    chmodSync,
    createWriteStream,
    existsSync,
    mkdirSync,
    readdirSync,
    readlinkSync,
    realpathSync,
    renameSync,
    rmSync,
} from 'node:fs';
import { join, posix, resolve, sep } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { runProgram } from '../process/run';
import { pickRelease, scanArchive, sumOf, type TarEntry, whyNodeDoesNotRun } from '../providers/node-runtime';
import { readLimited } from '../providers/updater';
import { OFFICIAL_URLS, parseToolVersion } from './catalog';
import {
    assertLinkSlotsAvailable,
    type BinaryLinkSpec,
    ensureNpmUserPrefix,
    linkBinaries,
    localBinDir,
    managedToolsRoot,
} from './paths';

import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import type { ToolMachine } from './machine';
import type { ArchiveToolId } from './plans';

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const JSON_LIMIT = 8 * 1024 * 1024;
const SUMS_LIMIT = 512 * 1024;
/** Temurin JDK archives are ~200 MB compressed; cap at 400 MB. */
export const MAX_TOOL_ARCHIVE_BYTES = 400 * 1024 * 1024;
const METADATA_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const UNPACK_TIMEOUT_MS = 5 * 60_000;
const VERIFY_TIMEOUT_MS = 20_000;
const USER_AGENT = 'Clowdy-Daemon';

const unsafe = (name: string) => new Error(`The archive holds a path that is not safe (${name.slice(0, 80)})`);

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
 * Verifies every header in a tar archive before unpacking:
 * - No absolute paths, `..`, NUL bytes, drive prefixes, or device/special files.
 * - Every entry lives under one top-level folder (either `expectedTop` or derived from the first entry).
 * - Every symlink and hardlink resolves inside that top-level folder, and no path traverses a symlink.
 * - All `requiredRelativeFiles` exist inside the top-level folder.
 */
export function verifyTarArchive(
    entries: readonly TarEntry[],
    options: { expectedTop?: string; requiredRelativeFiles: readonly string[]; label: string }
): string {
    if (entries.length === 0) throw new Error(`The ${options.label} archive is empty`);

    let top = options.expectedTop;
    if (!top) {
        const first = inside(entries[0]!.name);
        if (!first) throw unsafe(entries[0]!.name);
        top = first.split('/')[0]!;
    }

    const links = new Set<string>();
    const names: string[] = [];
    const presentFiles = new Set<string>();

    for (const entry of entries) {
        const name = inside(entry.name);
        if (!name || !within(name, top)) throw unsafe(entry.name);

        if (entry.type === 'other') throw new Error(`The archive holds an unsupported file type (${name})`);

        if (entry.type === 'symlink') {
            const bad = !entry.link || entry.link.startsWith('/') || entry.link.includes('\0');
            const resolved = bad ? undefined : posix.join(posix.dirname(name), entry.link);
            if (!resolved || !within(resolved, top)) throw unsafe(`${name} -> ${entry.link}`);
            links.add(name);
            presentFiles.add(name.slice(top.length + 1));
        }

        if (entry.type === 'hardlink') {
            const target = inside(entry.link);
            if (!target || !within(target, top)) throw unsafe(`${name} -> ${entry.link}`);
            presentFiles.add(name.slice(top.length + 1));
        }

        if (entry.type === 'file' && name.length > top.length + 1) {
            presentFiles.add(name.slice(top.length + 1));
        }

        names.push(name);
    }

    for (const name of names) {
        for (let cut = name.indexOf('/'); cut !== -1; cut = name.indexOf('/', cut + 1)) {
            if (links.has(name.slice(0, cut))) throw unsafe(name);
        }
    }

    for (const required of options.requiredRelativeFiles) {
        if (!presentFiles.has(required)) {
            throw new Error(`The ${options.label} archive does not contain ${required}`);
        }
    }

    return top;
}

/** Walks an unpacked directory and verifies every entry and symlink stays inside it. */
export function checkUnpackedTree(root: string): void {
    const real = realpathSync(root);
    const walk = (dir: string): void => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const path = join(dir, entry.name);
            if (entry.isSymbolicLink()) {
                const target = resolve(dir, readlinkSync(path));
                if (target !== real && !target.startsWith(real + sep)) throw unsafe(path);
            } else if (entry.isDirectory()) {
                walk(path);
            } else if (!entry.isFile()) {
                throw unsafe(path);
            }
        }
    };
    walk(real);
}

async function fetchHttps(
    fetcher: FetchLike,
    url: string,
    signal: AbortSignal,
    timeoutMs: number,
    label: string
): Promise<Response> {
    if (!url.startsWith('https://')) throw new Error(`${label} must be downloaded over https`);

    const response = await fetcher(url, {
        headers: { 'user-agent': USER_AGENT },
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        redirect: 'follow',
    });

    if (!response.ok) throw new Error(`${label} could not be downloaded (HTTP ${response.status})`);
    if (response.url && !response.url.startsWith('https://')) {
        throw new Error(`${label} redirected to an address that is not https`);
    }
    return response;
}

async function fetchText(
    fetcher: FetchLike,
    url: string,
    signal: AbortSignal,
    limit: number,
    label: string
): Promise<string> {
    const response = await fetchHttps(fetcher, url, signal, METADATA_TIMEOUT_MS, label);
    const length = Number(response.headers.get('content-length') ?? 0);
    const body = length > limit ? undefined : await readLimited(response, limit);
    if (body === undefined) throw new Error(`The ${label} response is larger than expected`);
    return body;
}

async function fetchJson(
    fetcher: FetchLike,
    url: string,
    signal: AbortSignal,
    limit: number,
    label: string
): Promise<unknown> {
    const text = await fetchText(fetcher, url, signal, limit, label);
    try {
        return JSON.parse(text);
    } catch {
        throw new Error(`The ${label} metadata is not valid JSON`);
    }
}

/** Downloads `url` to `dest`, computes SHA-256 on the fly, enforces `limit`, and refuses a checksum mismatch. */
export async function downloadAndVerify(
    fetcher: FetchLike,
    url: string,
    dest: string,
    expectedSha256: string,
    options: { signal: AbortSignal; limit?: number; label: string }
): Promise<void> {
    const expected = expectedSha256.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(expected)) {
        throw new Error(`No valid SHA-256 checksum was published for ${options.label}`);
    }

    const limit = options.limit ?? MAX_TOOL_ARCHIVE_BYTES;
    const response = await fetchHttps(fetcher, url, options.signal, DOWNLOAD_TIMEOUT_MS, options.label);
    if (Number(response.headers.get('content-length') ?? 0) > limit || !response.body) {
        throw new Error(`The ${options.label} download is larger than expected`);
    }

    const hash = createHash('sha256');
    let size = 0;
    const counter = new Transform({
        transform(chunk: Buffer, _encoding, done) {
            size += chunk.length;
            if (size > limit) return done(new Error(`The ${options.label} download is larger than expected`));
            hash.update(chunk);
            done(null, chunk);
        },
    });

    try {
        await pipeline(
            Readable.fromWeb(response.body as unknown as WebReadableStream<Uint8Array>),
            counter,
            createWriteStream(dest, { mode: 0o600 }),
            { signal: options.signal }
        );
    } catch (error) {
        rmSync(dest, { force: true });
        throw error;
    }

    const actual = hash.digest('hex');
    if (actual !== expected) {
        rmSync(dest, { force: true });
        throw new Error('The download does not match its checksum, so it was not used');
    }
}

/** Parses a single-file `.sha256` file (`<hex>  <filename>` or bare `<hex>`). */
export function parseSingleSha256(text: string, expectedFilename?: string): string | undefined {
    const trimmed = text.trim();
    if (/^[0-9a-f]{64}$/i.test(trimmed)) return trimmed.toLowerCase();
    if (expectedFilename) {
        const matched = sumOf(text, expectedFilename);
        if (matched) return matched;
    }
    const line = trimmed.split('\n')[0]?.trim() ?? '';
    const match = /^([0-9a-f]{64})(?:\s|$)/i.exec(line);
    return match?.[1]?.toLowerCase();
}

export interface ResolvedArchiveAsset {
    kind: 'tar.gz' | 'binary';
    version: string;
    filename: string;
    url: string;
    sha256: string;
    expectedTop?: string;
    /** Binaries inside the unpacked directory (or single binary name for `kind: 'binary'`) to link into `~/.local/bin`. */
    links: Array<{ name: string; relPath: string; required?: boolean }>;
    /** Arguments passed to the primary binary to verify it runs after unpacking. */
    verifyArgs: readonly string[];
}

function nodeDistTarget(machine: ToolMachine): { index: string; slug: string } | undefined {
    if (machine.platform === 'darwin' && (machine.arch === 'x64' || machine.arch === 'arm64')) {
        return { index: `osx-${machine.arch}-tar`, slug: `darwin-${machine.arch}` };
    }
    if (machine.platform === 'linux') {
        if (machine.libc === 'musl' && machine.arch === 'x64') {
            return { index: 'linux-x64-musl', slug: 'linux-x64-musl' };
        }
        if (machine.libc === 'glibc' && (machine.arch === 'x64' || machine.arch === 'arm64')) {
            return { index: `linux-${machine.arch}`, slug: `linux-${machine.arch}` };
        }
    }
    return undefined;
}

async function resolveNodeAsset(
    machine: ToolMachine,
    fetcher: FetchLike,
    signal: AbortSignal
): Promise<ResolvedArchiveAsset> {
    const target = nodeDistTarget(machine);
    if (!target)
        throw new Error(`Node.js has no official archive for ${machine.platform} ${machine.arch} (${machine.libc})`);

    const list = await fetchJson(fetcher, `${OFFICIAL_URLS.nodeDist}/index.json`, signal, JSON_LIMIT, 'Node.js');
    const version = pickRelease(list, target, '20.0.0');
    if (!version) throw new Error(`nodejs.org lists no LTS release for ${target.slug}`);

    const top = `node-v${version}-${target.slug}`;
    const filename = `${top}.tar.gz`;
    const sums = await fetchText(
        fetcher,
        `${OFFICIAL_URLS.nodeDist}/v${version}/SHASUMS256.txt`,
        signal,
        SUMS_LIMIT,
        'Node.js checksums'
    );
    const sha256 = sumOf(sums, filename);
    if (!sha256) throw new Error(`nodejs.org gives no checksum for ${filename}`);

    return {
        kind: 'tar.gz',
        version,
        filename,
        url: `${OFFICIAL_URLS.nodeDist}/v${version}/${filename}`,
        sha256,
        expectedTop: top,
        links: [
            { name: 'node', relPath: 'bin/node', required: true },
            { name: 'npm', relPath: 'bin/npm', required: true },
            { name: 'npx', relPath: 'bin/npx', required: false },
        ],
        verifyArgs: ['--version'],
    };
}

interface GitHubReleaseAsset {
    name?: unknown;
    browser_download_url?: unknown;
}

interface GitHubRelease {
    tag_name?: unknown;
    assets?: unknown;
}

function ripgrepTriple(machine: ToolMachine): string | undefined {
    if (machine.platform === 'darwin') {
        if (machine.arch === 'arm64') return 'aarch64-apple-darwin';
        if (machine.arch === 'x64') return 'x86_64-apple-darwin';
    }
    if (machine.platform === 'linux') {
        const abi = machine.libc === 'musl' ? 'musl' : 'gnu';
        if (machine.arch === 'x64') return `x86_64-unknown-linux-${abi}`;
        if (machine.arch === 'arm64') return `aarch64-unknown-linux-${abi}`;
    }
    return undefined;
}

async function resolveRipgrepAsset(
    machine: ToolMachine,
    fetcher: FetchLike,
    signal: AbortSignal
): Promise<ResolvedArchiveAsset> {
    const triple = ripgrepTriple(machine);
    if (!triple) throw new Error(`ripgrep has no official archive for ${machine.platform} ${machine.arch}`);

    const release = (await fetchJson(
        fetcher,
        OFFICIAL_URLS.ripgrepLatestApi,
        signal,
        JSON_LIMIT,
        'ripgrep'
    )) as GitHubRelease;
    const tag = typeof release?.tag_name === 'string' ? release.tag_name : undefined;
    const assets = Array.isArray(release?.assets) ? (release.assets as GitHubReleaseAsset[]) : [];
    if (!tag) throw new Error('Could not read the latest ripgrep release');

    const top = `ripgrep-${tag}-${triple}`;
    const filename = `${top}.tar.gz`;
    const asset = assets.find(a => a.name === filename);
    const sumAsset = assets.find(a => a.name === `${filename}.sha256`);

    const url = typeof asset?.browser_download_url === 'string' ? asset.browser_download_url : undefined;
    const sumUrl = typeof sumAsset?.browser_download_url === 'string' ? sumAsset.browser_download_url : undefined;
    if (!url || !sumUrl) throw new Error(`ripgrep ${tag} has no asset or checksum for ${triple}`);

    const sumText = await fetchText(fetcher, sumUrl, signal, SUMS_LIMIT, 'ripgrep checksum');
    const sha256 = parseSingleSha256(sumText, filename);
    if (!sha256) throw new Error(`Could not parse SHA-256 checksum for ${filename}`);

    return {
        kind: 'tar.gz',
        version: tag.replace(/^v/, ''),
        filename,
        url,
        sha256,
        expectedTop: top,
        links: [{ name: 'rg', relPath: 'rg', required: true }],
        verifyArgs: ['--version'],
    };
}

function jqAssetName(machine: ToolMachine): string | undefined {
    if (machine.platform === 'darwin') {
        if (machine.arch === 'arm64') return 'jq-macos-arm64';
        if (machine.arch === 'x64') return 'jq-macos-amd64';
    }
    if (machine.platform === 'linux') {
        if (machine.arch === 'x64') return 'jq-linux-amd64';
        if (machine.arch === 'arm64') return 'jq-linux-arm64';
    }
    return undefined;
}

async function resolveJqAsset(
    machine: ToolMachine,
    fetcher: FetchLike,
    signal: AbortSignal
): Promise<ResolvedArchiveAsset> {
    const filename = jqAssetName(machine);
    if (!filename) throw new Error(`jq has no official binary for ${machine.platform} ${machine.arch}`);

    const release = (await fetchJson(fetcher, OFFICIAL_URLS.jqLatestApi, signal, JSON_LIMIT, 'jq')) as GitHubRelease;
    const tag = typeof release?.tag_name === 'string' ? release.tag_name : undefined;
    const assets = Array.isArray(release?.assets) ? (release.assets as GitHubReleaseAsset[]) : [];
    if (!tag) throw new Error('Could not read the latest jq release');

    const asset = assets.find(a => a.name === filename);
    const sumAsset = assets.find(a => a.name === 'sha256sum.txt');
    const url = typeof asset?.browser_download_url === 'string' ? asset.browser_download_url : undefined;
    const sumUrl = typeof sumAsset?.browser_download_url === 'string' ? sumAsset.browser_download_url : undefined;
    if (!url || !sumUrl) throw new Error(`jq ${tag} has no asset or sha256sum.txt for ${filename}`);

    const sumText = await fetchText(fetcher, sumUrl, signal, SUMS_LIMIT, 'jq checksums');
    const sha256 = sumOf(sumText, filename);
    if (!sha256) throw new Error(`jq sha256sum.txt gives no checksum for ${filename}`);

    return {
        kind: 'binary',
        version: tag.replace(/^jq-/, ''),
        filename,
        url,
        sha256,
        links: [{ name: 'jq', relPath: 'jq', required: true }],
        verifyArgs: ['--version'],
    };
}

function adoptiumTarget(machine: ToolMachine): { os: string; arch: string; binPrefix: string } | undefined {
    const arch = machine.arch === 'arm64' ? 'aarch64' : machine.arch === 'x64' ? 'x64' : undefined;
    if (!arch) return undefined;

    if (machine.platform === 'darwin') return { os: 'mac', arch, binPrefix: 'Contents/Home/bin' };
    if (machine.platform === 'linux') {
        const os = machine.libc === 'musl' ? 'alpine-linux' : 'linux';
        return { os, arch, binPrefix: 'bin' };
    }
    return undefined;
}

async function resolveJavaAsset(
    machine: ToolMachine,
    fetcher: FetchLike,
    signal: AbortSignal
): Promise<ResolvedArchiveAsset> {
    const target = adoptiumTarget(machine);
    if (!target) throw new Error(`Temurin JDK has no official archive for ${machine.platform} ${machine.arch}`);

    const info = (await fetchJson(
        fetcher,
        OFFICIAL_URLS.adoptiumReleasesApi,
        signal,
        JSON_LIMIT,
        'Eclipse Temurin'
    )) as { most_recent_lts?: unknown };
    const lts = typeof info?.most_recent_lts === 'number' ? info.most_recent_lts : undefined;
    if (!lts) throw new Error('Could not determine the latest Temurin LTS release');

    const assetsUrl = `${OFFICIAL_URLS.adoptiumAssetsApi}/${lts}/hotspot?image_type=jdk&os=${target.os}&architecture=${target.arch}`;
    const assets = await fetchJson(fetcher, assetsUrl, signal, JSON_LIMIT, 'Eclipse Temurin');
    const first = Array.isArray(assets) ? (assets[0] as Record<string, unknown> | undefined) : undefined;
    const binary = first?.binary as Record<string, unknown> | undefined;
    const pkg = binary?.package as Record<string, unknown> | undefined;

    const url = typeof pkg?.link === 'string' ? pkg.link : undefined;
    const sha256 = typeof pkg?.checksum === 'string' ? pkg.checksum : undefined;
    const filename = typeof pkg?.name === 'string' ? pkg.name : undefined;
    const releaseName = typeof first?.release_name === 'string' ? first.release_name : undefined;
    const versionData = first?.version as Record<string, unknown> | undefined;
    const version =
        (typeof versionData?.openjdk_version === 'string'
            ? parseToolVersion(versionData.openjdk_version)
            : undefined) ??
        (releaseName ? parseToolVersion(releaseName) : undefined) ??
        String(lts);

    if (!url || !sha256 || !filename) {
        throw new Error(`Adoptium lists no Temurin ${lts} JDK archive for ${target.os}/${target.arch}`);
    }

    return {
        kind: 'tar.gz',
        version,
        filename,
        url,
        sha256,
        links: [
            { name: 'java', relPath: `${target.binPrefix}/java`, required: true },
            { name: 'javac', relPath: `${target.binPrefix}/javac`, required: false },
        ],
        verifyArgs: ['-version'],
    };
}

function goTarget(machine: ToolMachine): { os: string; arch: string } | undefined {
    const os = machine.platform === 'darwin' ? 'darwin' : machine.platform === 'linux' ? 'linux' : undefined;
    const arch = machine.arch === 'arm64' ? 'arm64' : machine.arch === 'x64' ? 'amd64' : undefined;
    return os && arch ? { os, arch } : undefined;
}

async function resolveGoAsset(
    machine: ToolMachine,
    fetcher: FetchLike,
    signal: AbortSignal
): Promise<ResolvedArchiveAsset> {
    const target = goTarget(machine);
    if (!target) throw new Error(`Go has no official archive for ${machine.platform} ${machine.arch}`);

    const list = await fetchJson(fetcher, OFFICIAL_URLS.goDownloadsJson, signal, JSON_LIMIT, 'Go');
    if (!Array.isArray(list)) throw new Error('The Go download list is not valid');

    for (const item of list as Array<Record<string, unknown>>) {
        if (item?.stable !== true || !Array.isArray(item.files)) continue;
        const file = (item.files as Array<Record<string, unknown>>).find(
            f => f.kind === 'archive' && f.os === target.os && f.arch === target.arch
        );
        if (!file) continue;

        const filename = typeof file.filename === 'string' ? file.filename : undefined;
        const sha256 = typeof file.sha256 === 'string' ? file.sha256 : undefined;
        const rawVersion = typeof item.version === 'string' ? item.version : '';
        const version = rawVersion.replace(/^go/, '');
        if (!filename || !sha256 || !version) continue;

        return {
            kind: 'tar.gz',
            version,
            filename,
            url: `${OFFICIAL_URLS.goDownloadsBase}/${filename}`,
            sha256,
            expectedTop: 'go',
            links: [
                { name: 'go', relPath: 'bin/go', required: true },
                { name: 'gofmt', relPath: 'bin/gofmt', required: false },
            ],
            verifyArgs: ['version'],
        };
    }

    throw new Error(`go.dev lists no stable archive for ${target.os}/${target.arch}`);
}

export async function resolveArchiveAsset(
    tool: ArchiveToolId,
    machine: ToolMachine,
    fetcher: FetchLike,
    signal: AbortSignal
): Promise<ResolvedArchiveAsset> {
    switch (tool) {
        case 'node':
            return resolveNodeAsset(machine, fetcher, signal);
        case 'ripgrep':
            return resolveRipgrepAsset(machine, fetcher, signal);
        case 'jq':
            return resolveJqAsset(machine, fetcher, signal);
        case 'java':
            return resolveJavaAsset(machine, fetcher, signal);
        case 'go':
            return resolveGoAsset(machine, fetcher, signal);
    }
}

export interface InstallArchiveOptions {
    tool: ArchiveToolId;
    machine: ToolMachine;
    fetcher: FetchLike;
    signal: AbortSignal;
    path: string;
    onProgress?: (message: string) => void;
    archiveLimit?: number;
}

const REQUIRED_ARCHIVE_BINS: Record<ArchiveToolId, readonly string[]> = {
    node: ['node', 'npm'],
    ripgrep: ['rg'],
    jq: ['jq'],
    java: ['java'],
    go: ['go'],
};

/** Platform-appropriate explanation when a downloaded Node.js binary fails to start (never naming apt on Alpine/musl). */
export function whyToolNodeDoesNotRun(stderr: string, machine: ToolMachine): string {
    if (machine.libc === 'musl' || machine.isAlpine) {
        if (/libatomic|libstdc\+\+/i.test(stderr)) {
            return machine.isAlpine
                ? 'Node.js needs the libatomic and libstdc++ packages on Alpine: install them as an administrator (`apk add libatomic libstdc++`), then try again'
                : 'Node.js needs libatomic and libstdc++ on this system: install them as an administrator, then try again';
        }
        const firstLine = stderr
            .split('\n')
            .map(line => line.trim())
            .find(Boolean);
        return `The Node.js that was downloaded does not run on this system${firstLine ? `: ${firstLine.slice(0, 160)}` : ''}`;
    }

    return whyNodeDoesNotRun(stderr);
}

/**
 * Installs an official archive or standalone binary into `~/.local/share/clowdy-tools/<tool>/<version>`
 * and links its programs into `~/.local/bin` (never replacing files Clowdy did not create).
 */
export async function installArchiveTool(options: InstallArchiveOptions): Promise<{ version: string; dir: string }> {
    const { tool, machine, fetcher, signal, onProgress } = options;
    const toolsRoot = managedToolsRoot(machine.home);
    const toolRoot = join(toolsRoot, tool);
    const binDir = localBinDir(machine.home);

    // Fail before any network request if a required ~/.local/bin slot belongs to a file Clowdy did not create.
    assertLinkSlotsAvailable(binDir, toolsRoot, REQUIRED_ARCHIVE_BINS[tool]);

    mkdirSync(toolRoot, { recursive: true, mode: 0o755 });

    for (const entry of readdirSync(toolRoot)) {
        if (entry.startsWith('.tmp-')) rmSync(join(toolRoot, entry), { recursive: true, force: true });
    }

    onProgress?.(`Looking for the latest ${tool} release`);
    const asset = await resolveArchiveAsset(tool, machine, fetcher, signal);
    const dest = join(toolRoot, asset.version);
    const primaryLink = asset.links[0]!;
    const installedPrimary = join(dest, primaryLink.relPath);

    const makeLinkSpecs = (dir: string): BinaryLinkSpec[] =>
        asset.links
            .filter(item => existsSync(join(dir, item.relPath)))
            .map(item => ({
                name: item.name,
                target: join(dir, item.relPath),
                required: item.required,
            }));

    if (existsSync(installedPrimary)) {
        onProgress?.(`Linking ${tool} ${asset.version} into ~/.local/bin`);
        linkBinaries(binDir, toolsRoot, makeLinkSpecs(dest));
        if (tool === 'node') ensureNpmUserPrefix(machine.home, dest);
        return { version: asset.version, dir: dest };
    }

    const work = join(toolRoot, `.tmp-${randomUUID()}`);
    const staged = join(work, 'unpacked');
    mkdirSync(work, { recursive: true, mode: 0o700 });
    try {
        chmodSync(work, 0o700);
    } catch {
        // Ignore on filesystems without POSIX permissions.
    }
    mkdirSync(staged, { recursive: true, mode: 0o755 });

    try {
        onProgress?.(`Downloading ${asset.filename}`);
        const downloadTarget = asset.kind === 'binary' ? join(staged, primaryLink.relPath) : join(work, asset.filename);
        await downloadAndVerify(fetcher, asset.url, downloadTarget, asset.sha256, {
            signal,
            limit: options.archiveLimit,
            label: asset.filename,
        });

        if (asset.kind === 'tar.gz') {
            const tar = machine.which('tar');
            if (!tar) throw new Error('Install tar on this device, then try again');

            onProgress?.('Checking archive safety');
            const entries = await scanArchive(downloadTarget);
            verifyTarArchive(entries, {
                expectedTop: asset.expectedTop,
                requiredRelativeFiles: asset.links.filter(l => l.required !== false).map(l => l.relPath),
                label: tool,
            });

            onProgress?.(`Unpacking ${asset.filename}`);
            const unpack = await runProgram(
                tar,
                ['-xzf', downloadTarget, '-C', staged, '--strip-components=1', '--no-same-owner'],
                {
                    env: { PATH: options.path },
                    cwd: work,
                    timeoutMs: UNPACK_TIMEOUT_MS,
                    maxChars: 8192,
                    signal,
                }
            );
            if (unpack.error === 'stopped') throw new Error('The installation was interrupted');
            if (unpack.code !== 0) throw new Error(`Could not unpack ${asset.filename}`);

            checkUnpackedTree(staged);
        } else {
            chmodSync(downloadTarget, 0o755);
        }

        const stagedPrimary = join(staged, primaryLink.relPath);
        onProgress?.(`Verifying ${tool} ${asset.version}`);
        const check = await runProgram(stagedPrimary, [...asset.verifyArgs], {
            env: { PATH: options.path, HOME: machine.home },
            cwd: work,
            timeoutMs: VERIFY_TIMEOUT_MS,
            maxChars: 4096,
            signal,
        });
        if (check.code !== 0) {
            if (tool === 'node') throw new Error(whyToolNodeDoesNotRun(check.stderr, machine));
            const detail = (check.stderr || check.stdout).trim().split('\n')[0];
            throw new Error(
                `The downloaded ${tool} binary did not run on this system${detail ? `: ${detail.slice(0, 160)}` : ''}`
            );
        }

        // Re-check ~/.local/bin at link time in case a non-Clowdy file appeared during the download.
        onProgress?.(`Linking ${tool} ${asset.version} into ~/.local/bin`);
        rmSync(dest, { recursive: true, force: true });
        renameSync(staged, dest);
        linkBinaries(binDir, toolsRoot, makeLinkSpecs(dest));

        if (tool === 'node') {
            ensureNpmUserPrefix(machine.home, dest);
        }

        return { version: asset.version, dir: dest };
    } finally {
        rmSync(work, { recursive: true, force: true });
    }
}
