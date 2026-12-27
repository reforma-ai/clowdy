import { afterEach, describe, expect, test } from 'bun:test';
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { Discovery } from '../src/engine/acp/discovery';
import { AgentRegistry } from '../src/engine/acp/registry';
import { PROVIDERS } from '../src/providers/builtin';
import { Maintenance } from '../src/providers/maintenance';
import {
    ARCHIVE_LIMIT,
    checkArchive,
    chooseNode,
    highestMinNode,
    installPrivateNode,
    nodeTarget,
    pickRelease,
    privateNode,
    privateNodeDirs,
    scanArchive,
    sumOf,
    TarScanner,
} from '../src/providers/node-runtime';
import { ProvidersService } from '../src/providers/service';
import { fakeDist, gzipOf, nodeFiles, tarOf, topOf } from './node-dist';

import type { FakeEntry } from './node-dist';

const dirs: string[] = [];

afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const scratch = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'clowdy-node-'));

    dirs.push(dir);

    return dir;
};

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** The npm of the fake machine: puts a `pi` that prints the version it was asked for, and writes the search path it ran with to `log`. */
const fakeNpm = (log: string) => `#!/bin/sh
prefix="$3"
for arg in "$@"; do version="\${arg##*@}"; done
/bin/mkdir -p "$prefix/node_modules/.bin"
printf '#!/bin/sh\\necho %s\\n' "$version" > "$prefix/node_modules/.bin/pi"
/bin/chmod +x "$prefix/node_modules/.bin/pi"
printf '%s' "$PATH" > "${log}"
`;

/**
 * A machine with the programs a test asks for and nothing else: no Node.js unless `systemNode` says, no npm unless `systemNpm`. Its search path is its own `bin`, a folder with
 * `tar` alone, and what the private Node.js adds.
 */
function machine(options: { systemNode?: string; systemNpm?: boolean } = {}) {
    const dir = scratch();
    const bin = join(dir, 'bin');
    const tools = join(dir, 'tools');
    const dataDir = join(dir, 'data');
    const npmLog = join(dir, 'npm.path');

    mkdirSync(bin);
    mkdirSync(tools);
    symlinkSync(Bun.which('tar')!, join(tools, 'tar'));

    if (options.systemNode)
        writeFileSync(join(bin, 'node'), `#!/bin/sh\necho v${options.systemNode}\n`, { mode: 0o755 });

    if (options.systemNpm) writeFileSync(join(bin, 'npm'), fakeNpm(npmLog), { mode: 0o755 });

    const providers = ['pi', 'codex'].map(id => {
        const original = PROVIDERS.find(provider => provider.spec.id === id)!;

        return { ...original, latestRelease: async () => (id === 'pi' ? '1.7.0' : '0.173.0') };
    });
    const discovery = new Discovery({
        env: { PATH: `${bin}${delimiter}${tools}` },
        loginPath: async () => '',
        installDirs: [],
        fallbackDirs: privateNodeDirs(dataDir),
    });
    const registry = new AgentRegistry({ dataDir, discovery, runtime: async () => process.execPath, providers });
    const top = topOf('24.1.0');
    // The npm inside the archive is the same fake: it is what runs when the person has none.
    const files = nodeFiles(top, '24.1.0').map(entry =>
        entry.name.endsWith('npm-cli.js') ? { ...entry, data: fakeNpm(npmLog) } : entry
    );

    return { dir, bin, dataDir, npmLog, registry, files, providers, discovery };
}

type Machine = ReturnType<typeof machine>;

function maintained(m: Machine, fetcher: typeof fetch) {
    const announced: number[] = [];
    const maintenance = new Maintenance(
        m.registry,
        new Map(m.providers.map(provider => [provider.spec.id, provider])),
        m.dataDir,
        () => announced.push(Date.now()),
        undefined,
        fetcher
    );
    const info = async (id: string) =>
        maintenance.decorate((await m.registry.list()).find(candidate => candidate.id === id)!);
    const until = async (id: string, done: (card: Awaited<ReturnType<typeof info>>) => boolean) => {
        for (let attempt = 0; attempt < 500; attempt++) {
            const card = await info(id);

            if (done(card)) return card;

            await wait(10);
        }

        throw new Error('The card did not reach the state');
    };

    return { maintenance, info, until, announced };
}

const nodeJobEnded = (card: { node?: { job?: { state: string } } }) =>
    card.node?.job?.state !== undefined && card.node.job.state !== 'running';
const installed = (card: { maintenance?: { state: string } }) =>
    card.maintenance?.state === 'done' || card.maintenance?.state === 'failed';

describe('the private Node.js', () => {
    test('is installed from nodejs.org, checked, and then runs a client the host could not install', async () => {
        const m = machine();
        const dist = fakeDist({ entries: m.files });
        const s = maintained(m, dist.fetch);

        const before = await s.info('pi');

        expect(before.canInstall).toBe(true);
        expect(before.node).toEqual({ state: 'missing', required: '22.19.0', canInstall: true });

        // One press: the Node.js first, then the client with it.
        s.maintenance.start('pi', 'install');

        const pi = await s.until('pi', installed);

        expect(pi).toMatchObject({ version: '1.7.0', maintenance: { state: 'done' } });
        expect(pi.maintenance?.log).toContain('Downloading Node.js 24.1.0');
        expect(pi.node).toEqual({
            state: 'ready',
            required: '22.19.0',
            private: true,
            job: { state: 'done', message: 'Installed Node.js 24.1.0' },
        });
        expect(dist.calls).toEqual([
            'https://nodejs.org/dist/index.json',
            `https://nodejs.org/dist/v24.1.0/SHASUMS256.txt`,
            `https://nodejs.org/dist/v24.1.0/${dist.file}`,
        ]);
        expect(existsSync(join(m.dataDir, 'node', '24.1.0', 'bin', 'node'))).toBe(true);
        expect(readFileSync(join(m.dataDir, 'node', 'current'), 'utf8')).toBe('24.1.0');
        expect(readdirSync(join(m.dataDir, 'node')).sort()).toEqual(['24.1.0', 'current']);
        expect(privateNode(m.dataDir)?.version).toBe('24.1.0');
        expect((await m.registry.path()).split(delimiter).at(-1)).toBe(join(m.dataDir, 'node', '24.1.0', 'bin'));

        // Nothing of the person's: the private bin leads the path npm ran with.
        expect(readFileSync(m.npmLog, 'utf8').split(delimiter)[0]).toBe(join(m.dataDir, 'node', '24.1.0', 'bin'));
        s.maintenance.stop();
    });

    test('is the fallback: the Node.js of the person stays first where it works for the client', async () => {
        const m = machine({ systemNode: '22.22.1', systemNpm: true });
        const dist = fakeDist({ entries: m.files });
        const s = maintained(m, dist.fetch);

        expect((await s.info('pi')).node).toEqual({ state: 'ready', required: '22.19.0' });

        s.maintenance.startNode();
        await s.until('pi', nodeJobEnded);

        const privateBin = join(m.dataDir, 'node', '24.1.0', 'bin');
        const path = (await m.registry.pathFor('pi')).split(delimiter);

        expect(path.indexOf(m.bin)).toBeGreaterThanOrEqual(0);
        expect(path.indexOf(m.bin)).toBeLessThan(path.indexOf(privateBin));
        expect(path[0]).toBe(m.bin);

        s.maintenance.start('pi', 'install');
        await s.until('pi', installed);

        const used = readFileSync(m.npmLog, 'utf8').split(delimiter);

        expect(used[0]).toBe(m.bin);
        expect(used.indexOf(m.bin)).toBeLessThan(used.indexOf(privateBin));
        s.maintenance.stop();
    });

    test('goes first only for a client the Node.js of the person is too old for', async () => {
        const m = machine({ systemNode: '18.19.1', systemNpm: true });
        const dist = fakeDist({ entries: m.files });
        const s = maintained(m, dist.fetch);
        const privateBin = join(m.dataDir, 'node', '24.1.0', 'bin');

        expect((await s.info('pi')).node).toEqual({
            state: 'old',
            required: '22.19.0',
            found: '18.19.1',
            canInstall: true,
        });
        // Codex needs no particular version, so the person's Node.js 18 will do.
        expect((await s.info('codex')).node).toEqual({ state: 'ready' });

        s.maintenance.startNode();
        await s.until('pi', nodeJobEnded);

        expect((await m.registry.pathFor('pi')).split(delimiter)[0]).toBe(privateBin);
        expect((await m.registry.pathFor('codex')).split(delimiter)[0]).toBe(m.bin);
        expect((await m.registry.pathFor('codex')).split(delimiter).at(-1)).toBe(privateBin);

        s.maintenance.start('pi', 'install');
        await s.until('pi', installed);
        expect(readFileSync(m.npmLog, 'utf8').split(delimiter)[0]).toBe(privateBin);
        expect((await s.info('pi')).node?.state).toBe('ready');
        s.maintenance.stop();
    });

    test('refuses a download whose checksum does not match, and leaves nothing behind', async () => {
        const m = machine();
        const s = maintained(m, fakeDist({ entries: m.files, sum: 'a'.repeat(64) }).fetch);

        s.maintenance.startNode();

        const failed = await s.until('pi', nodeJobEnded);

        expect(failed.node?.job).toEqual({
            state: 'failed',
            message: 'The download does not match its checksum, so it was not used',
        });
        expect(failed.node?.canInstall).toBe(true);
        expect(readdirSync(join(m.dataDir, 'node'))).toEqual([]);
        expect(privateNode(m.dataDir)).toBeUndefined();
        s.maintenance.stop();

        // The next press starts again.
        const again = maintained(m, fakeDist({ entries: m.files }).fetch);

        again.maintenance.startNode();
        expect((await again.until('pi', nodeJobEnded)).node?.job?.state).toBe('done');
        again.maintenance.stop();
    });

    test('fails the install that needed it with what went wrong, and the next press tries again', async () => {
        const m = machine();
        const s = maintained(m, fakeDist({ entries: m.files, sum: 'a'.repeat(64) }).fetch);

        for (let press = 0; press < 2; press++) {
            s.maintenance.start('pi', 'install');
            expect((await s.until('pi', installed)).maintenance).toMatchObject({
                state: 'failed',
                message: 'The download does not match its checksum, so it was not used',
            });
        }

        s.maintenance.stop();
    });

    test('leaves out the global install, which is for the Node.js of the person', async () => {
        const runner = async () => 0;
        const card = async (options: Parameters<typeof machine>[0]) => {
            const m = machine(options);
            const maintenance = new Maintenance(
                m.registry,
                new Map(m.providers.map(provider => [provider.spec.id, provider])),
                m.dataDir,
                () => {},
                undefined,
                undefined,
                undefined,
                runner
            );
            const codex = (await m.registry.list()).find(candidate => candidate.id === 'codex')!;

            maintenance.stop();

            return maintenance.decorate(codex);
        };

        expect(await card({})).toMatchObject({ canInstall: true, node: { state: 'missing' } });
        expect((await card({})).canInstallGlobally).toBeUndefined();
        expect((await card({ systemNode: '22.22.1', systemNpm: true })).canInstallGlobally).toBe(true);
    });

    test('refuses an archive that says it is over the size limit before reading it', async () => {
        const m = machine();
        const dist = fakeDist({ entries: m.files, length: ARCHIVE_LIMIT + 1 });
        const s = maintained(m, dist.fetch);

        s.maintenance.startNode();

        expect((await s.until('pi', nodeJobEnded)).node?.job).toEqual({
            state: 'failed',
            message: 'The Node.js download is larger than it should be',
        });
        expect(readdirSync(join(m.dataDir, 'node'))).toEqual([]);
        s.maintenance.stop();
    });

    test('stops a download that grows past the limit, whatever its headers said', async () => {
        const m = machine();
        const dist = fakeDist({ archive: new Uint8Array(5000) });

        await expect(
            installPrivateNode({
                dataDir: m.dataDir,
                fetcher: dist.fetch,
                signal: new AbortController().signal,
                platform: process.platform,
                arch: process.arch,
                minimum: '22.19.0',
                path: process.env.PATH ?? '',
                archiveLimit: 1000,
            })
        ).rejects.toThrow('The Node.js download is larger than it should be');
        expect(readdirSync(join(m.dataDir, 'node'))).toEqual([]);
    });

    test('says so when nodejs.org lists no release for this machine at the version the clients need', async () => {
        const target = nodeTarget(process.platform, process.arch)!;
        const lists: Record<string, unknown> = {
            'a file for another system': [{ version: 'v24.1.0', lts: 'Krypton', files: ['win-x64-zip'] }],
            'a release that is not an LTS': [{ version: 'v25.0.0', lts: false, files: [target.index] }],
            'only an older LTS': [{ version: 'v22.5.0', lts: 'Jod', files: [target.index] }],
            'a list that is not a list': { version: 'v24.1.0' },
        };

        for (const [name, index] of Object.entries(lists)) {
            const m = machine();
            const s = maintained(m, fakeDist({ entries: m.files, index }).fetch);

            s.maintenance.startNode();

            const failed = await s.until('pi', nodeJobEnded);

            expect(failed.node?.job, name).toMatchObject({ state: 'failed' });
            expect((failed.node?.job as { message: string }).message, name).toContain(
                'lists no Node.js 22.19.0 or newer'
            );
            expect(readdirSync(join(m.dataDir, 'node')), name).toEqual([]);
            s.maintenance.stop();
        }
    });

    test('refuses a second press while one install runs, and runs only one', async () => {
        const m = machine();
        let open: () => void = () => {};
        const gate = new Promise<void>(resolve => {
            open = resolve;
        });
        const dist = fakeDist({ entries: m.files, gate });
        const s = maintained(m, dist.fetch);

        s.maintenance.startNode();
        expect(() => s.maintenance.startNode()).toThrow('Node.js is already being installed');
        expect((await s.info('pi')).node).toMatchObject({ state: 'missing', job: { state: 'running' } });
        // A client installed meanwhile waits for the same one.
        await s.until('pi', card => card.node?.job?.state === 'running' && card.node.job.message !== undefined);
        s.maintenance.start('pi', 'install');
        // It says at once where that one is.
        await s.until('pi', card => !!card.maintenance?.log?.includes('Node.js'));

        open();
        expect((await s.until('pi', installed)).maintenance?.state).toBe('done');
        expect((await s.until('pi', nodeJobEnded)).node?.job?.state).toBe('done');
        expect(dist.calls.filter(url => url.endsWith('index.json'))).toHaveLength(1);
        s.maintenance.stop();
    });

    test('says what is missing when the Node.js that was downloaded cannot start', async () => {
        const m = machine();
        const top = topOf('24.1.0');
        const broken = (message: string) =>
            fakeDist({
                entries: nodeFiles(top, '24.1.0').map(entry =>
                    entry.name.endsWith('/bin/node')
                        ? { ...entry, data: `#!/bin/sh\necho '${message}' >&2\nexit 127\n` }
                        : entry
                ),
            });
        const run = (dist: ReturnType<typeof fakeDist>) =>
            installPrivateNode({
                dataDir: m.dataDir,
                fetcher: dist.fetch,
                signal: new AbortController().signal,
                platform: process.platform,
                arch: process.arch,
                minimum: '22.19.0',
                path: process.env.PATH ?? '',
            });

        await expect(
            run(broken('./bin/node: error while loading shared libraries: libatomic.so.1: cannot open'))
        ).rejects.toThrow(
            'Node.js needs the libatomic1 package on this server: install it as an administrator (Debian and Ubuntu: `sudo apt install libatomic1`), then try again'
        );
        await expect(run(broken('Bad CPU type in executable'))).rejects.toThrow(
            'The Node.js that was downloaded does not run on this system: Bad CPU type in executable'
        );
        expect(readdirSync(join(m.dataDir, 'node'))).toEqual([]);
    });

    test("is not offered for a client the vendor's own script installs", async () => {
        const m = machine();
        const claude = PROVIDERS.find(provider => provider.spec.id === 'claude')!;
        const registry = new AgentRegistry({
            dataDir: m.dataDir,
            discovery: m.discovery,
            runtime: async () => process.execPath,
            providers: [claude],
        });
        const maintenance = new Maintenance(registry, new Map([['claude', claude]]), m.dataDir, () => {});
        const card = maintenance.decorate((await registry.list())[0]!);

        expect(card.canInstall).toBe(true);
        expect(card.node).toBeUndefined();
        maintenance.stop();
    });

    test('is not installed where Clowdy installs nothing: Windows is told what to install', () => {
        const m = machine();
        const s = maintained(m, fakeDist({ entries: m.files }).fetch);
        const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;

        Object.defineProperty(process, 'platform', { value: 'win32' });

        try {
            expect(() => s.maintenance.startNode()).toThrow(
                'Install Node.js 22.19.0 or newer from https://nodejs.org, then check again'
            );
        } finally {
            Object.defineProperty(process, 'platform', platform);
            s.maintenance.stop();
        }
    });

    test('is one job for the environment, as the service and every client of it see it', async () => {
        const m = machine();
        const dist = fakeDist({ entries: m.files });
        const service = new ProvidersService({
            registry: m.registry,
            providers: m.providers.map(provider => ({ ...provider, read: undefined, login: undefined })),
            announce: () => undefined,
            dataDir: m.dataDir,
            fetch: dist.fetch,
        });
        const view = async () => service.decorate(await m.registry.list());

        service.installNode();
        expect(() => service.installNode()).toThrow('already being installed');

        for (let attempt = 0; attempt < 500 && !(await view()).every(card => nodeJobEnded(card)); attempt++)
            await wait(10);

        const cards = await view();

        expect(cards.map(card => [card.id, card.node?.job?.state])).toEqual([
            ['pi', 'done'],
            ['codex', 'done'],
        ]);
        service.stop();
    });
});

describe('the search path', () => {
    test("puts the fallback folders after the person's own, once, and leaves the system path alone", async () => {
        const discovery = new Discovery({
            env: { PATH: '/one:/two' },
            loginPath: async () => '/login',
            installDirs: ['/three'],
            fallbackDirs: () => ['/private/bin', '/two'],
        });

        expect(await discovery.path()).toBe('/login:/one:/two:/three:/private/bin');
        expect(await discovery.systemPath()).toBe('/login:/one:/two:/three');
    });

    test("is the person's alone while there is no private Node.js", async () => {
        const dir = scratch();

        expect(privateNodeDirs(dir)()).toEqual([]);
        expect(privateNodeDirs(undefined)()).toEqual([]);
    });
});

describe('choosing a Node.js', () => {
    const own = { version: '24.1.0', dir: '/d/node/24.1.0', bin: '/d/node/24.1.0/bin' };

    test("keeps the person's own where it works, else the private one, else none", () => {
        expect(chooseNode({ node: '/n', npm: '/p', version: '22.22.1' }, own, '22.19.0', true)).toEqual({
            source: 'system',
        });
        expect(chooseNode({ node: '/n', npm: '/p', version: '18.19.1' }, own, '22.19.0', true)).toEqual({
            source: 'private',
            bin: own.bin,
            version: '24.1.0',
        });
        expect(chooseNode({ node: '/n', npm: '/p', version: '18.19.1' }, undefined, '22.19.0', true)).toEqual({
            source: 'none',
            state: 'old',
            found: '18.19.1',
            npm: true,
        });
        expect(chooseNode(undefined, undefined, '22.19.0', true)).toEqual({
            source: 'none',
            state: 'missing',
            npm: false,
        });
        // No npm of the person's: an install needs one, so the private copy leads; a plain run does not.
        expect(chooseNode({ node: '/n', version: '22.22.1' }, own, '22.19.0', true).source).toBe('private');
        expect(chooseNode({ node: '/n', version: '22.22.1' }, own, '22.19.0', false).source).toBe('system');
        // A client with no minimum takes any Node.js that comes with the npm.
        expect(chooseNode({ npm: '/p' }, undefined, undefined, true)).toEqual({ source: 'system' });
        // A private Node.js older than a client now needs is not used for it.
        expect(chooseNode(undefined, { ...own, version: '22.5.0' }, '22.19.0', true).source).toBe('none');
        // A version that cannot be read does not meet a minimum.
        expect(chooseNode({ node: '/n', npm: '/p', version: 'nightly' }, undefined, '22.19.0', true)).toMatchObject({
            source: 'none',
            state: 'missing',
        });
    });

    test('the release is the newest LTS with a file for the machine at or above the highest minimum', () => {
        const target = { index: 'linux-x64' };
        const list = [
            { version: 'v26.0.0', lts: false, files: ['linux-x64'] },
            { version: 'v24.12.0', lts: 'Krypton', files: ['linux-x64', 'src'] },
            { version: 'v24.13.0', lts: 'Krypton', files: ['win-x64-zip'] },
            { version: 'v22.99.0', lts: 'Jod', files: ['linux-x64'] },
            { version: 'v22.19.0-rc.1', lts: 'Jod', files: ['linux-x64'] },
            { version: 'v22.5.0', lts: 'Jod', files: ['linux-x64'] },
            null,
            'v30.0.0',
        ];

        expect(pickRelease(list, target, '22.19.0')).toBe('24.12.0');
        expect(pickRelease(list, target, '25.0.0')).toBeUndefined();
        expect(pickRelease([], target, '22.19.0')).toBeUndefined();
        expect(highestMinNode(['22.19.0', undefined, '22.0.0'])).toBe('22.19.0');
        expect(highestMinNode([undefined])).toBe('0.0.0');
        expect(nodeTarget('darwin', 'arm64')).toEqual({ index: 'osx-arm64-tar', slug: 'darwin-arm64' });
        expect(nodeTarget('linux', 'x64')).toEqual({ index: 'linux-x64', slug: 'linux-x64' });
        expect(nodeTarget('win32', 'x64')).toBeUndefined();
    });

    test('reads the sum of one file from the checksum list, and only an unambiguous one', () => {
        const sha = 'ab'.repeat(32);

        expect(
            sumOf(
                `${sha}  node-v1.0.0-linux-x64.tar.gz\n${'cd'.repeat(32)}  node-v1.0.0-linux-x64.tar.xz\n`,
                'node-v1.0.0-linux-x64.tar.gz'
            )
        ).toBe(sha);
        expect(sumOf(`${sha}  a.tar.gz\n${sha}  a.tar.gz\n`, 'a.tar.gz')).toBeUndefined();
        expect(sumOf(`short  a.tar.gz\n`, 'a.tar.gz')).toBeUndefined();
        expect(sumOf('', 'a.tar.gz')).toBeUndefined();
    });
});

describe('the archive', () => {
    const top = 'node-v24.1.0-linux-x64';

    const scan = (entries: FakeEntry[]) => {
        const scanner = new TarScanner();

        scanner.push(Buffer.from(tarOf(entries)));
        scanner.finish();

        return scanner.entries;
    };

    test('is read as the tar says: types, links, long paths of a pax header, across any split of the stream', () => {
        const entries = [
            { name: top, type: 'dir' as const },
            { name: `${top}/bin/node`, data: 'x'.repeat(700), mode: 0o755 },
            { name: `${top}/bin/npm`, type: 'symlink' as const, link: '../lib/npm.js' },
            { name: `${top}/short`, pax: { path: `${top}/${'long/'.repeat(40)}file` } },
        ];
        const bytes = Buffer.from(tarOf(entries));
        const scanner = new TarScanner();

        // Seven bytes at a time: a header, a file's data and its padding all straddle chunks.
        for (let at = 0; at < bytes.length; at += 7) scanner.push(bytes.subarray(at, at + 7));

        scanner.finish();
        expect(scanner.entries).toEqual([
            { name: `${top}/`, type: 'dir', link: '' },
            { name: `${top}/bin/node`, type: 'file', link: '' },
            { name: `${top}/bin/npm`, type: 'symlink', link: '../lib/npm.js' },
            { name: `${top}/${'long/'.repeat(40)}file`, type: 'file', link: '' },
        ]);
    });

    test('is refused when it is cut short or is not a tar', () => {
        const bytes = Buffer.from(tarOf([{ name: `${top}/bin/node`, data: 'x'.repeat(2000) }]));
        const cut = new TarScanner();

        cut.push(bytes.subarray(0, 700));
        expect(() => cut.finish()).toThrow('The archive is cut short');
        expect(() => new TarScanner().push(Buffer.alloc(512, 'x'))).toThrow('not a valid tar file');
    });

    test('is accepted when it is one Node.js folder, links that climb inside it included', () => {
        expect(() => checkArchive(scan(nodeFiles(top, '24.1.0')), top)).not.toThrow();
    });

    const hostile: [string, FakeEntry[], RegExp][] = [
        ['an absolute path', [{ name: '/tmp/clowdy-evil/marker', data: 'x' }], /not safe/],
        ['a path with ..', [{ name: `${top}/../../escaped`, data: 'x' }], /not safe/],
        ['a pax path with ..', [{ name: `${top}/ok`, data: 'x', pax: { path: '../../escaped' } }], /not safe/],
        ['a drive path', [{ name: 'C:/escaped', data: 'x' }], /not safe/],
        ['a path outside the Node.js folder', [{ name: 'elsewhere/file', data: 'x' }], /not safe/],
        ['a link to an absolute path', [{ name: `${top}/bin/evil`, type: 'symlink', link: '/etc' }], /not safe/],
        ['a link that climbs out', [{ name: `${top}/bin/evil`, type: 'symlink', link: '../../../etc' }], /not safe/],
        ['a link with no target', [{ name: `${top}/bin/evil`, type: 'symlink', link: '' }], /not safe/],
        [
            'a hard link to an absolute path',
            [{ name: `${top}/bin/evil`, type: 'hardlink', link: '/etc/passwd' }],
            /not safe/,
        ],
        [
            'a file written through a link',
            [
                { name: `${top}/lnk`, type: 'symlink', link: 'bin' },
                { name: `${top}/lnk/escaped`, data: 'x' },
            ],
            /not safe/,
        ],
        ['a device', [{ name: `${top}/dev`, type: 'char' }], /does not ship/],
        ['a pipe', [{ name: `${top}/pipe`, type: 'fifo' }], /does not ship/],
        ['no node program', [{ name: `${top}/README`, data: 'x' }], /no bin\/node/],
    ];

    test.each(hostile)('is refused for %s', (_name, extra, message) => {
        const entries = extra[0]?.name === `${top}/README` ? extra : [...nodeFiles(top, '24.1.0'), ...extra];

        expect(() => checkArchive(scan(entries), top)).toThrow(message);
    });

    test.each(hostile)('is refused before anything is written, for %s', async (_name, extra, message) => {
        const dir = scratch();
        const outside = join(dir, 'outside');

        mkdirSync(outside);

        const entries =
            extra[0]?.name === `${top}/README` ? extra : [...nodeFiles(topOf('24.1.0'), '24.1.0'), ...extra];
        // The same shapes, with this machine's own folder name and a path that would really land in `outside` if it were followed.
        const named = entries.map(entry => ({
            ...entry,
            name: entry.name.replace(top, topOf('24.1.0')).replace('/tmp/clowdy-evil', outside),
        }));
        const dist = fakeDist({ entries: named });

        await expect(
            installPrivateNode({
                dataDir: join(dir, 'data'),
                fetcher: dist.fetch,
                signal: new AbortController().signal,
                platform: process.platform,
                arch: process.arch,
                minimum: '22.19.0',
                path: process.env.PATH ?? '',
            })
        ).rejects.toThrow(message);
        expect(readdirSync(join(dir, 'data', 'node'))).toEqual([]);
        expect(readdirSync(outside)).toEqual([]);
        expect(existsSync(join(dir, 'escaped'))).toBe(false);
    });

    test('scans a file of gzip data as it is read', async () => {
        const dir = scratch();
        const file = join(dir, 'node.tar.gz');

        writeFileSync(file, gzipOf(tarOf(nodeFiles(top, '24.1.0'))));
        expect((await scanArchive(file)).map(entry => entry.name)).toContain(`${top}/bin/node`);

        writeFileSync(file, 'not gzip at all');
        await expect(scanArchive(file)).rejects.toThrow();
    });
});
