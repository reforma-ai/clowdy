import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import {
    downloadAndVerify,
    type FetchLike,
    installArchiveTool,
    parseSingleSha256,
    verifyTarArchive,
    whyToolNodeDoesNotRun,
} from '../src/tools/archive';
import { OFFICIAL_URLS } from '../src/tools/catalog';
import { localBinDir, managedToolsRoot } from '../src/tools/paths';

import type { TarEntry } from '../src/providers/node-runtime';
import type { ToolMachine } from '../src/tools/machine';

const tempDirs: string[] = [];

function makeTemp(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
});

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

/** Builds a valid POSIX ustar tar.gz buffer in memory (no external network, deterministic). */
function makeTarGz(
    files: Array<{ name: string; content?: string; mode?: number; type?: 'file' | 'dir' | 'symlink'; link?: string }>
): Buffer {
    const blocks: Buffer[] = [];

    for (const item of files) {
        const header = Buffer.alloc(512, 0);
        const type = item.type ?? 'file';
        const data = type === 'file' ? Buffer.from(item.content ?? '', 'utf8') : Buffer.alloc(0);

        header.write(item.name, 0, 100, 'utf8');
        header.write((item.mode ?? (type === 'dir' ? 0o755 : 0o755)).toString(8).padStart(7, '0'), 100, 7, 'ascii');
        header.write('0000000', 108, 7, 'ascii');
        header.write('0000000', 116, 7, 'ascii');
        header.write(data.length.toString(8).padStart(11, '0'), 124, 11, 'ascii');
        header.write('00000000000', 136, 11, 'ascii');
        header.fill(0x20, 148, 156);
        header[156] = type === 'dir' ? '5'.charCodeAt(0) : type === 'symlink' ? '2'.charCodeAt(0) : '0'.charCodeAt(0);
        if (item.link) header.write(item.link, 157, 100, 'utf8');
        header.write('ustar\0', 257, 6, 'ascii');
        header.write('00', 263, 2, 'ascii');

        let sum = 0;
        for (let i = 0; i < 512; i++) sum += header[i]!;
        header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');

        blocks.push(header);
        if (data.length > 0) {
            blocks.push(data);
            const pad = (512 - (data.length % 512)) % 512;
            if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
        }
    }

    blocks.push(Buffer.alloc(1024, 0));
    return gzipSync(Buffer.concat(blocks));
}

function fakeMachine(home: string, overrides: Partial<ToolMachine> = {}): ToolMachine {
    return {
        platform: overrides.platform ?? (process.platform === 'darwin' ? 'darwin' : 'linux'),
        arch: overrides.arch ?? 'arm64',
        libc: overrides.libc ?? (process.platform === 'darwin' ? 'none' : 'glibc'),
        glibcVersion: overrides.glibcVersion ?? { major: 2, minor: 41 },
        isAlpine: overrides.isAlpine ?? false,
        root: false,
        home,
        which: name => Bun.which(name, { PATH: process.env.PATH ?? '/usr/bin:/bin' }) ?? undefined,
    };
}

function mockFetcher(routes: Record<string, { body: string | Buffer; status?: number; url?: string }>): FetchLike {
    return async input => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const hit = routes[url];
        if (!hit) return new Response('Not found', { status: 404 });
        const body = typeof hit.body === 'string' ? hit.body : new Uint8Array(hit.body);
        const response = new Response(body, { status: hit.status ?? 200 });
        if (hit.url) Object.defineProperty(response, 'url', { value: hit.url });
        return response;
    };
}

describe('verifyTarArchive', () => {
    test('rejects traversal, absolute paths, escaping symlinks, and missing binaries', () => {
        const badEntries: TarEntry[][] = [
            [{ name: '../outside/bin', type: 'file', link: '' }],
            [{ name: '/etc/passwd', type: 'file', link: '' }],
            [
                { name: 'top/bin', type: 'dir', link: '' },
                { name: 'top/bin/escape', type: 'symlink', link: '../../../etc/passwd' },
            ],
            [
                { name: 'top/link', type: 'symlink', link: 'sub' },
                { name: 'top/link/file', type: 'file', link: '' },
            ],
            [{ name: 'top/dev', type: 'other', link: '' }],
        ];

        for (const entries of badEntries) {
            expect(() => verifyTarArchive(entries, { requiredRelativeFiles: ['bin/tool'], label: 'tool' })).toThrow();
        }

        expect(() =>
            verifyTarArchive([{ name: 'top/README.md', type: 'file', link: '' }], {
                requiredRelativeFiles: ['bin/tool'],
                label: 'tool',
            })
        ).toThrow('does not contain bin/tool');
    });
});

describe('downloadAndVerify and parseSingleSha256', () => {
    test('rejects checksum mismatch and cleans up the partial file', async () => {
        const dir = makeTemp('clowdy-sum-');
        const dest = join(dir, 'file.bin');
        const fetcher = mockFetcher({ 'https://example.com/file.bin': { body: 'tampered' } });

        await expect(
            downloadAndVerify(fetcher, 'https://example.com/file.bin', dest, '0'.repeat(64), {
                signal: AbortSignal.timeout(5000),
                label: 'file.bin',
            })
        ).rejects.toThrow('does not match its checksum');
        expect(existsSync(dest)).toBe(false);
    });

    test('rejects non-HTTPS addresses', async () => {
        const dir = makeTemp('clowdy-http-');
        const dest = join(dir, 'file.bin');
        const fetcher = mockFetcher({ 'http://example.com/file.bin': { body: 'plain' } });

        await expect(
            downloadAndVerify(fetcher, 'http://example.com/file.bin', dest, sha256('plain'), {
                signal: AbortSignal.timeout(5000),
                label: 'file.bin',
            })
        ).rejects.toThrow('over https');
    });

    test('parses single-file sha256 formats', () => {
        const h = 'a'.repeat(64);
        expect(parseSingleSha256(`${h}  ripgrep.tar.gz\n`, 'ripgrep.tar.gz')).toBe(h);
        expect(parseSingleSha256(`${h}\n`)).toBe(h);
    });

    test('whyToolNodeDoesNotRun never mentions apt on Alpine', () => {
        const alpine = fakeMachine('/home/dev', { platform: 'linux', arch: 'x64', libc: 'musl', isAlpine: true });
        const msg = whyToolNodeDoesNotRun('Error relocating bin/node: libatomic.so.1: symbol not found', alpine);
        expect(msg).toContain('apk add libatomic libstdc++');
        expect(msg).not.toMatch(/\bapt\b/i);
    });
});

describe('installArchiveTool (offline synthetic archives)', () => {
    test('installs Node.js archive, verifies SHA-256, links ~/.local/bin, and sets bundled npmrc without creating ~/.npmrc', async () => {
        const home = makeTemp('clowdy-node-archive-');
        const machine = fakeMachine(home, { platform: 'linux', arch: 'x64', libc: 'glibc' });
        const top = 'node-v26.15.1-linux-x64';
        const file = `${top}.tar.gz`;
        const archive = makeTarGz([
            { name: `${top}/`, type: 'dir' },
            { name: `${top}/bin/`, type: 'dir' },
            { name: `${top}/bin/node`, content: '#!/bin/sh\necho v26.15.1\n', mode: 0o755 },
            { name: `${top}/bin/npm`, content: '#!/bin/sh\necho 11.0.0\n', mode: 0o755 },
            { name: `${top}/bin/npx`, content: '#!/bin/sh\necho 11.0.0\n', mode: 0o755 },
            { name: `${top}/lib/node_modules/npm/`, type: 'dir' },
        ]);

        const fetcher = mockFetcher({
            [`${OFFICIAL_URLS.nodeDist}/index.json`]: {
                body: JSON.stringify([{ version: 'v26.15.1', lts: 'Lithium', files: ['linux-x64'] }]),
            },
            [`${OFFICIAL_URLS.nodeDist}/v26.15.1/SHASUMS256.txt`]: {
                body: `${sha256(archive)}  ${file}\n`,
            },
            [`${OFFICIAL_URLS.nodeDist}/v26.15.1/${file}`]: { body: archive },
        });

        const installed = await installArchiveTool({
            tool: 'node',
            machine,
            fetcher,
            signal: AbortSignal.timeout(15_000),
            path: process.env.PATH ?? '/usr/bin:/bin',
        });

        expect(installed.version).toBe('26.15.1');
        expect(installed.dir).toBe(join(managedToolsRoot(home), 'node', '26.15.1'));
        expect(readlinkSync(join(localBinDir(home), 'node'))).toBe(join(installed.dir, 'bin', 'node'));
        expect(readlinkSync(join(localBinDir(home), 'npm'))).toBe(join(installed.dir, 'bin', 'npm'));
        expect(existsSync(join(home, '.npmrc'))).toBe(false);
        expect(readFileSync(join(installed.dir, 'lib', 'node_modules', 'npm', 'npmrc'), 'utf8')).toBe(
            `prefix=${join(home, '.npm-global')}\n`
        );
    });

    test('installs jq single binary, refuses occupied ~/.local/bin before downloading, and re-checks at link time', async () => {
        const home = makeTemp('clowdy-jq-bin-');
        const machine = fakeMachine(home, { platform: 'darwin', arch: 'arm64', libc: 'none' });
        const binary = Buffer.from('#!/bin/sh\necho jq-1.8.2\n', 'utf8');
        const url = 'https://github.com/jqlang/jq/releases/download/jq-1.8.2/jq-macos-arm64';
        const sumUrl = 'https://github.com/jqlang/jq/releases/download/jq-1.8.2/sha256sum.txt';

        const routes = {
            [OFFICIAL_URLS.jqLatestApi]: {
                body: JSON.stringify({
                    tag_name: 'jq-1.8.2',
                    assets: [
                        { name: 'jq-macos-arm64', browser_download_url: url },
                        { name: 'sha256sum.txt', browser_download_url: sumUrl },
                    ],
                }),
            },
            [sumUrl]: { body: `${sha256(binary)}  jq-macos-arm64\n` },
            [url]: { body: binary },
        };
        const fetcher = mockFetcher(routes);

        const installed = await installArchiveTool({
            tool: 'jq',
            machine,
            fetcher,
            signal: AbortSignal.timeout(15_000),
            path: process.env.PATH ?? '/usr/bin:/bin',
        });

        expect(installed.version).toBe('1.8.2');
        expect(readlinkSync(join(localBinDir(home), 'jq'))).toBe(join(managedToolsRoot(home), 'jq', '1.8.2', 'jq'));

        // A home with an existing user-owned ~/.local/bin/jq fails BEFORE making any fetch request.
        const protectedHome = makeTemp('clowdy-jq-protected-');
        mkdirSync(localBinDir(protectedHome), { recursive: true });
        writeFileSync(join(localBinDir(protectedHome), 'jq'), 'custom-user-jq');
        let fetches = 0;
        const countingFetcher: FetchLike = async (input, init) => {
            fetches++;
            return fetcher(input, init);
        };

        await expect(
            installArchiveTool({
                tool: 'jq',
                machine: fakeMachine(protectedHome, { platform: 'darwin', arch: 'arm64', libc: 'none' }),
                fetcher: countingFetcher,
                signal: AbortSignal.timeout(15_000),
                path: process.env.PATH ?? '/usr/bin:/bin',
            })
        ).rejects.toThrow('file Clowdy did not create');
        expect(fetches).toBe(0);
        expect(readFileSync(join(localBinDir(protectedHome), 'jq'), 'utf8')).toBe('custom-user-jq');

        // A foreign file that appears mid-download is still caught at link time without replacing it.
        const raceHome = makeTemp('clowdy-jq-race-');
        const racingFetcher: FetchLike = async (input, init) => {
            const target = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
            if (target === url) {
                mkdirSync(localBinDir(raceHome), { recursive: true });
                writeFileSync(join(localBinDir(raceHome), 'jq'), 'appeared-mid-download');
            }
            return fetcher(input, init);
        };

        await expect(
            installArchiveTool({
                tool: 'jq',
                machine: fakeMachine(raceHome, { platform: 'darwin', arch: 'arm64', libc: 'none' }),
                fetcher: racingFetcher,
                signal: AbortSignal.timeout(15_000),
                path: process.env.PATH ?? '/usr/bin:/bin',
            })
        ).rejects.toThrow('file Clowdy did not create');
        expect(readFileSync(join(localBinDir(raceHome), 'jq'), 'utf8')).toBe('appeared-mid-download');
    });

    test('installs ripgrep, Temurin Java (macOS layout), and Go archives', async () => {
        const home = makeTemp('clowdy-multi-archive-');
        const mac = fakeMachine(home, { platform: 'darwin', arch: 'arm64', libc: 'none' });

        const rgArchive = makeTarGz([
            { name: 'ripgrep-16.0.0-aarch64-apple-darwin/', type: 'dir' },
            {
                name: 'ripgrep-16.0.0-aarch64-apple-darwin/rg',
                content: '#!/bin/sh\necho ripgrep 16.0.0\n',
                mode: 0o755,
            },
        ]);
        const javaArchive = makeTarGz([
            { name: 'jdk-25.0.5.1+2/', type: 'dir' },
            { name: 'jdk-25.0.5.1+2/Contents/Home/bin/', type: 'dir' },
            {
                name: 'jdk-25.0.5.1+2/Contents/Home/bin/java',
                content: '#!/bin/sh\necho \'openjdk version "25.0.5.1"\' >&2\n',
                mode: 0o755,
            },
            {
                name: 'jdk-25.0.5.1+2/Contents/Home/bin/javac',
                content: '#!/bin/sh\necho javac 25.0.5.1\n',
                mode: 0o755,
            },
        ]);
        const goArchive = makeTarGz([
            { name: 'go/', type: 'dir' },
            { name: 'go/bin/', type: 'dir' },
            { name: 'go/bin/go', content: '#!/bin/sh\necho go version go1.27.5 darwin/arm64\n', mode: 0o755 },
            { name: 'go/bin/gofmt', content: '#!/bin/sh\n', mode: 0o755 },
        ]);

        const fetcher = mockFetcher({
            [OFFICIAL_URLS.ripgrepLatestApi]: {
                body: JSON.stringify({
                    tag_name: '16.0.0',
                    assets: [
                        {
                            name: 'ripgrep-16.0.0-aarch64-apple-darwin.tar.gz',
                            browser_download_url:
                                'https://github.com/BurntSushi/ripgrep/releases/download/16.0.0/rg.tar.gz',
                        },
                        {
                            name: 'ripgrep-16.0.0-aarch64-apple-darwin.tar.gz.sha256',
                            browser_download_url:
                                'https://github.com/BurntSushi/ripgrep/releases/download/16.0.0/rg.sha256',
                        },
                    ],
                }),
            },
            'https://github.com/BurntSushi/ripgrep/releases/download/16.0.0/rg.sha256': {
                body: `${sha256(rgArchive)}  ripgrep-16.0.0-aarch64-apple-darwin.tar.gz\n`,
            },
            'https://github.com/BurntSushi/ripgrep/releases/download/16.0.0/rg.tar.gz': { body: rgArchive },

            [OFFICIAL_URLS.adoptiumReleasesApi]: { body: JSON.stringify({ most_recent_lts: 25 }) },
            [`${OFFICIAL_URLS.adoptiumAssetsApi}/25/hotspot?image_type=jdk&os=mac&architecture=aarch64`]: {
                body: JSON.stringify([
                    {
                        release_name: 'jdk-25.0.5.1+2',
                        version: { openjdk_version: '25.0.5.1+2-LTS' },
                        binary: {
                            package: {
                                name: 'OpenJDK25U-jdk_aarch64_mac_hotspot_25.0.5.1_2.tar.gz',
                                link: 'https://github.com/adoptium/temurin25-binaries/releases/download/jdk-25/jdk.tar.gz',
                                checksum: sha256(javaArchive),
                            },
                        },
                    },
                ]),
            },
            'https://github.com/adoptium/temurin25-binaries/releases/download/jdk-25/jdk.tar.gz': { body: javaArchive },

            [OFFICIAL_URLS.goDownloadsJson]: {
                body: JSON.stringify([
                    {
                        version: 'go1.27.5',
                        stable: true,
                        files: [
                            {
                                filename: 'go1.27.5.darwin-arm64.tar.gz',
                                os: 'darwin',
                                arch: 'arm64',
                                sha256: sha256(goArchive),
                                kind: 'archive',
                            },
                        ],
                    },
                ]),
            },
            [`${OFFICIAL_URLS.goDownloadsBase}/go1.27.5.darwin-arm64.tar.gz`]: { body: goArchive },
        });

        const rg = await installArchiveTool({
            tool: 'ripgrep',
            machine: mac,
            fetcher,
            signal: AbortSignal.timeout(15_000),
            path: process.env.PATH ?? '/usr/bin:/bin',
        });
        expect(rg.version).toBe('16.0.0');
        expect(readlinkSync(join(localBinDir(home), 'rg'))).toBe(join(rg.dir, 'rg'));

        const java = await installArchiveTool({
            tool: 'java',
            machine: mac,
            fetcher,
            signal: AbortSignal.timeout(15_000),
            path: process.env.PATH ?? '/usr/bin:/bin',
        });
        expect(java.version).toBe('25.0.5.1+2');
        expect(readlinkSync(join(localBinDir(home), 'java'))).toBe(join(java.dir, 'Contents', 'Home', 'bin', 'java'));
        expect(readlinkSync(join(localBinDir(home), 'javac'))).toBe(join(java.dir, 'Contents', 'Home', 'bin', 'javac'));

        const go = await installArchiveTool({
            tool: 'go',
            machine: mac,
            fetcher,
            signal: AbortSignal.timeout(15_000),
            path: process.env.PATH ?? '/usr/bin:/bin',
        });
        expect(go.version).toBe('1.27.5');
        expect(readlinkSync(join(localBinDir(home), 'go'))).toBe(join(go.dir, 'bin', 'go'));
        expect(readlinkSync(join(localBinDir(home), 'gofmt'))).toBe(join(go.dir, 'bin', 'gofmt'));
    });
});
