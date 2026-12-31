import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEVICE_TOOL_IDS, type DeviceTools, ROUTES } from '@clowdy/protocol';

import { openDatabase } from '../src/db/connection';
import { runProgram } from '../src/process/run';
import { managedToolsRoot, readClowdyInstalledDirs, toolsWorkDir } from '../src/tools/paths';
import { ToolsService } from '../src/tools/service';
import { startHarness } from './helpers';

import type { GitHubSetup, GitLabSetup, TerminalInfo } from '@clowdy/protocol';
import type { OperationRunner } from '../src/providers/maintenance';

const tempDirs: string[] = [];

function makeTemp(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

function makeFakeExecutable(dir: string, name: string, output: string, stderr = false): string {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, name);
    writeFileSync(file, `#!/bin/sh\necho ${JSON.stringify(output)}${stderr ? ' >&2' : ''}\n`, { mode: 0o755 });
    return file;
}

function fakeGitHub(installs: string[]): { read(): Promise<GitHubSetup>; install(tool: 'git' | 'gh'): Promise<void> } {
    return {
        async read() {
            return {
                git: {
                    id: 'git',
                    name: 'Git',
                    installed: true,
                    version: '2.49.0',
                    installGuide: 'https://git-scm.com/downloads',
                },
                gh: {
                    id: 'gh',
                    name: 'GitHub CLI',
                    installed: false,
                    canInstall: true,
                    installCommand: 'brew install gh',
                    installGuide: 'https://github.com/cli/cli#installation',
                },
            };
        },
        async install(tool) {
            installs.push(`github:${tool}`);
        },
    };
}

function fakeGitLab(installs: string[]): { read(): Promise<GitLabSetup>; install(): Promise<void> } {
    return {
        async read() {
            return {
                glab: {
                    id: 'glab',
                    name: 'GitLab CLI',
                    installed: false,
                    canInstall: true,
                    installCommand: 'brew install glab',
                    installGuide: 'https://gitlab.com/gitlab-org/cli#installation',
                },
                hosts: [{ host: 'gitlab.com', builtIn: true, signInMethod: 'device' }],
            };
        },
        async install() {
            installs.push('gitlab:glab');
        },
    };
}

/** Xcode and CocoaPods exist only on macOS. */
const toolIdsOn = (platform: NodeJS.Platform) =>
    DEVICE_TOOL_IDS.filter(id => platform === 'darwin' || (id !== 'xcode' && id !== 'cocoapods'));

const waitUntil = async (predicate: () => Promise<boolean> | boolean, timeoutMs = 5000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
        if (await predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error('Timed out waiting for condition');
};

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()!;
        try {
            chmodSync(dir, 0o755);
        } catch {
            // Ignore cleanup chmod error.
        }
        rmSync(dir, { recursive: true, force: true });
    }
});

describe('ToolsService', () => {
    test('reports catalog with versions, delegates git/gh/glab, and persists ignored flags per device', async () => {
        const root = makeTemp('clowdy-tools-svc-');
        const home = join(root, 'home');
        const bin = join(root, 'bin');
        mkdirSync(home, { recursive: true });
        makeFakeExecutable(bin, 'node', 'v26.15.1');
        makeFakeExecutable(bin, 'npm', '11.0.0');
        makeFakeExecutable(bin, 'go', 'go version go1.27.5 linux/arm64');
        makeFakeExecutable(bin, 'java', 'openjdk version "25.0.5.1"', true);
        makeFakeExecutable(bin, 'tar', 'tar 1.0');
        makeFakeExecutable(bin, 'curl', 'curl 8.0');
        makeFakeExecutable(bin, 'sh', 'sh');
        makeFakeExecutable(bin, 'bash', 'bash');
        makeFakeExecutable(bin, 'unzip', 'unzip');

        const dbPath = join(root, 'clowdy.db');
        const db = openDatabase(dbPath);
        const delegated: string[] = [];
        let announced = 0;

        const service = new ToolsService({
            db,
            github: fakeGitHub(delegated),
            gitlab: fakeGitLab(delegated),
            operationRunner: async () => 0,
            announce: () => {
                announced++;
            },
            env: () => ({ PATH: bin, HOME: home, SHELL: '/bin/zsh' }),
            platform: 'linux',
            arch: 'arm64',
            home,
            libcInfo: { libc: 'glibc', glibcVersion: { major: 2, minor: 41 }, isAlpine: false },
        });

        try {
            const first = await service.read();
            expect(first.tools.map(t => t.id)).toEqual(toolIdsOn('linux'));

            const byId = new Map(first.tools.map(t => [t.id, t]));
            expect(byId.get('node')).toMatchObject({ installed: true, version: '26.15.1', required: true });
            expect(byId.get('go')).toMatchObject({ installed: true, version: '1.27.5' });
            expect(byId.get('java')).toMatchObject({ installed: true, version: '25.0.5.1' });
            expect(byId.get('bun')).toMatchObject({ installed: false, canInstall: true });
            // Archive tools omit installCommand.
            expect(byId.get('ripgrep')).toMatchObject({ installed: false, canInstall: true });
            expect(byId.get('ripgrep')?.installCommand).toBeUndefined();
            // A read never creates ~/.local/share/clowdy-tools when nothing has been installed.
            expect(existsSync(managedToolsRoot(home))).toBe(false);
            expect(byId.get('git')).toMatchObject({ installed: true, version: '2.49.0' });
            expect(byId.get('gh')).toMatchObject({ installed: false, canInstall: true });
            expect(byId.get('glab')).toMatchObject({ installed: false, canInstall: true });

            // Delegation to GitHub / GitLab setup services.
            await service.install('gh');
            await service.install('glab');
            expect(delegated).toEqual(['github:gh', 'gitlab:glab']);

            // Ignore persists across a new service instance reading the same DB.
            service.setIgnored('docker', true);
            expect(announced).toBe(1);
            expect((await service.read()).tools.find(t => t.id === 'docker')?.ignored).toBe(true);

            service.setIgnored('docker', false);
            expect((await service.read()).tools.find(t => t.id === 'docker')?.ignored).toBeUndefined();
        } finally {
            service.stop();
            db.close();
        }
    });

    test('installs bun in watched terminal, updates shell profile PATH block once, and refreshes discovery', async () => {
        const root = makeTemp('clowdy-tools-install-');
        const home = join(root, 'home');
        const bin = join(root, 'bin');
        mkdirSync(home, { recursive: true });
        makeFakeExecutable(bin, 'curl', 'curl 8.0');
        makeFakeExecutable(bin, 'sh', 'sh');
        makeFakeExecutable(bin, 'bash', 'bash');
        makeFakeExecutable(bin, 'unzip', 'unzip');

        const db = openDatabase(join(root, 'clowdy.db'));
        let refreshed = 0;
        const ranCommands: Array<{ program: string; args: string[]; cwd: string }> = [];

        const operationRunner: OperationRunner = async (command, _signal, onStart) => {
            ranCommands.push({ program: command.program, args: command.args, cwd: command.cwd });
            onStart({
                id: 'trm_test',
                projectId: 'prj_1',
                folderId: 'fld_1',
                cwd: command.cwd,
                shell: 'sh',
                cols: 80,
                rows: 24,
                createdAt: Date.now(),
                state: 'running',
            } as TerminalInfo);
            command.onOutput?.('Installing Bun...\n');
            makeFakeExecutable(join(home, '.bun', 'bin'), 'bun', '1.5.0');
            return 0;
        };

        const service = new ToolsService({
            db,
            github: fakeGitHub([]),
            gitlab: fakeGitLab([]),
            operationRunner,
            announce: () => {},
            onInstalled: () => {
                refreshed++;
            },
            loginPath: async () => bin,
            env: () => ({ PATH: bin, HOME: home, SHELL: '/bin/zsh' }),
            platform: 'darwin',
            arch: 'arm64',
            home,
            libcInfo: { libc: 'none', isAlpine: false },
        });

        try {
            await service.install('bun');

            await waitUntil(async () => {
                const bun = (await service.read()).tools.find(t => t.id === 'bun');
                return bun?.maintenance?.state === 'done';
            });

            const after = (await service.read()).tools.find(t => t.id === 'bun')!;
            expect(after.installed).toBe(true);
            expect(after.version).toBe('1.5.0');
            expect(after.maintenance?.state).toBe('done');
            expect(after.maintenance?.terminal?.id).toBe('trm_test');
            expect(refreshed).toBe(1);
            expect(ranCommands[0]?.args[1]).toContain('https://bun.com/install');
            expect(ranCommands[0]?.args[1]).toContain('env SHELL=/bin/sh bash "$tmp"');
            expect(ranCommands[0]?.cwd).toBe(toolsWorkDir(home));
            expect(statSync(toolsWorkDir(home)).mode & 0o777).toBe(0o700);

            // Shell profile received the single marked block for ~/.bun/bin.
            const zshrc = readFileSync(join(home, '.zshrc'), 'utf8');
            expect(zshrc).toContain('# >>> clowdy tools >>>');
            expect(zshrc).toContain('$HOME/.bun/bin');
        } finally {
            service.stop();
            db.close();
        }
    });

    test('installing python installs uv first when missing, then runs uv python install --default', async () => {
        const root = makeTemp('clowdy-tools-python-');
        const home = join(root, 'home');
        const bin = join(root, 'bin');
        mkdirSync(home, { recursive: true });
        makeFakeExecutable(bin, 'curl', 'curl 8.0');
        makeFakeExecutable(bin, 'sh', 'sh');

        const db = openDatabase(join(root, 'clowdy.db'));
        const steps: string[] = [];

        const operationRunner: OperationRunner = async command => {
            steps.push(`${command.program} ${command.args.join(' ')} UV_NO_CONFIG=${command.env.UV_NO_CONFIG}`);
            if (command.args.join(' ').includes('astral.sh/uv/install.sh')) {
                makeFakeExecutable(join(home, '.local', 'bin'), 'uv', 'uv 0.14.0');
            } else if (command.args.includes('install') && command.args.includes('--default')) {
                makeFakeExecutable(join(home, '.local', 'bin'), 'python3', 'Python 3.15.3');
            }
            return 0;
        };

        const service = new ToolsService({
            db,
            github: fakeGitHub([]),
            gitlab: fakeGitLab([]),
            operationRunner,
            announce: () => {},
            loginPath: async () => bin,
            env: () => ({ PATH: bin, HOME: home, SHELL: '/bin/bash' }),
            platform: 'linux',
            arch: 'arm64',
            home,
            libcInfo: { libc: 'glibc', glibcVersion: { major: 2, minor: 41 }, isAlpine: false },
        });

        try {
            await service.install('python');
            await waitUntil(async () => {
                const py = (await service.read()).tools.find(t => t.id === 'python');
                return py?.maintenance?.state === 'done';
            });

            expect(steps.length).toBe(2);
            expect(steps[0]).toContain('https://astral.sh/uv/install.sh');
            expect(steps[1]).toContain('python install --default');
            // An old pin in the home folder does not choose the version.
            expect(steps[1]).toEndWith('UV_NO_CONFIG=1');
            // Nothing goes ahead of the system's programs on Linux.
            expect(readClowdyInstalledDirs(home).size).toBe(0);

            const tools = (await service.read()).tools;
            expect(tools.find(t => t.id === 'uv')?.installed).toBe(true);
            expect(tools.find(t => t.id === 'python')).toMatchObject({ installed: true, version: '3.15.3' });
        } finally {
            service.stop();
            db.close();
        }
    });

    test('keeps cached probes during running installs (including git/gh/glab), drops when done, and expires quickly when idle', async () => {
        const root = makeTemp('clowdy-tools-cache-');
        const home = join(root, 'home');
        const bin = join(root, 'bin');
        const probeLog = join(root, 'probes.log');
        mkdirSync(home, { recursive: true });
        mkdirSync(bin, { recursive: true });
        // A counting `go` binary records every version probe invocation.
        writeFileSync(
            join(bin, 'go'),
            `#!/bin/sh\necho probed >> ${JSON.stringify(probeLog)}\necho "go version go1.27.5 linux/arm64"\n`,
            { mode: 0o755 }
        );
        makeFakeExecutable(bin, 'curl', 'curl 8.0');
        makeFakeExecutable(bin, 'sh', 'sh');
        makeFakeExecutable(bin, 'bash', 'bash');
        makeFakeExecutable(bin, 'unzip', 'unzip');

        const probeCount = () => {
            try {
                return readFileSync(probeLog, 'utf8').trim().split('\n').filter(Boolean).length;
            } catch {
                return 0;
            }
        };

        let clock = 10_000;
        let releaseInstall!: () => void;
        let emitProgress!: (text: string) => void;
        let ghRunning = false;

        const db = openDatabase(join(root, 'clowdy.db'));
        const service = new ToolsService({
            db,
            github: {
                async read() {
                    return {
                        git: {
                            id: 'git',
                            name: 'Git',
                            installed: true,
                            version: '2.49.0',
                            installGuide: 'https://git-scm.com/downloads',
                        },
                        gh: {
                            id: 'gh',
                            name: 'GitHub CLI',
                            installed: false,
                            canInstall: true,
                            installCommand: 'brew install gh',
                            installGuide: 'https://github.com/cli/cli#installation',
                            ...(ghRunning && {
                                maintenance: {
                                    state: 'running' as const,
                                    action: 'install' as const,
                                    message: 'Installing gh',
                                },
                            }),
                        },
                    };
                },
                async install() {
                    ghRunning = true;
                },
            },
            gitlab: fakeGitLab([]),
            operationRunner: async command => {
                emitProgress = text => command.onOutput?.(text);
                await new Promise<void>(resolve => {
                    releaseInstall = resolve;
                });
                makeFakeExecutable(join(home, '.bun', 'bin'), 'bun', '1.5.0');
                return 0;
            },
            announce: () => {},
            loginPath: async () => bin,
            env: () => ({ PATH: bin, HOME: home, SHELL: '/bin/zsh' }),
            platform: 'darwin',
            arch: 'arm64',
            home,
            libcInfo: { libc: 'none', isAlpine: false },
            now: () => clock,
        });

        try {
            // Initial read probes once.
            await service.read();
            expect(probeCount()).toBe(1);

            // Start bun install and simulate multiple 1-second progress announcements over 10 seconds.
            await service.install('bun');
            await waitUntil(() => Boolean(emitProgress));

            for (let i = 1; i <= 5; i++) {
                clock += 2000;
                emitProgress(`step ${i}\n`);
                const mid = (await service.read()).tools.find(t => t.id === 'bun');
                expect(mid?.maintenance?.state).toBe('running');
            }
            // Zero new version probes ran during all progress announcements.
            expect(probeCount()).toBe(1);

            // Finishing the install drops the cache so the next read probes fresh.
            releaseInstall();
            await waitUntil(
                async () => (await service.read()).tools.find(t => t.id === 'bun')?.maintenance?.state === 'done'
            );
            expect(probeCount()).toBe(2);

            // A source-control install (gh) also holds the cache across >10s while running, then drops it when done.
            await service.install('gh');
            clock += 10_000;
            await service.read();
            expect(probeCount()).toBe(2);

            ghRunning = false;
            await service.read();
            expect(probeCount()).toBe(3);

            // Outside a running install, a Check again read after the short TTL picks up a tool installed outside Clowdy.
            makeFakeExecutable(bin, 'jq', 'jq-1.8.2');
            expect((await service.read()).tools.find(t => t.id === 'jq')?.installed).toBe(false);
            clock += 5000;
            expect((await service.read()).tools.find(t => t.id === 'jq')).toMatchObject({
                installed: true,
                version: '1.8.2',
            });
            expect(probeCount()).toBe(4);
        } finally {
            service.stop();
            db.close();
        }
    });

    test('surfaces curl failure reason instead of masking exit code through a pipe', async () => {
        const root = makeTemp('clowdy-tools-curl-fail-');
        const home = join(root, 'home');
        const bin = join(root, 'bin');
        mkdirSync(home, { recursive: true });
        mkdirSync(bin, { recursive: true });

        // Fake curl that fails with a real curl-style network error on stderr.
        writeFileSync(join(bin, 'curl'), '#!/bin/sh\necho "curl: (6) Could not resolve host: bun.com" >&2\nexit 6\n', {
            mode: 0o755,
        });
        // Symlink minimal POSIX helpers so the real `sh -c` script wrapper executes genuinely.
        for (const util of ['sh', 'bash', 'env', 'mktemp', 'rm', 'unzip']) {
            const real = Bun.which(util, { PATH: '/usr/bin:/bin' });
            if (real) {
                writeFileSync(join(bin, util), `#!/bin/sh\nexec ${JSON.stringify(real)} "$@"\n`, { mode: 0o755 });
            }
        }

        const db = openDatabase(join(root, 'clowdy.db'));
        const service = new ToolsService({
            db,
            github: fakeGitHub([]),
            gitlab: fakeGitLab([]),
            operationRunner: async (command, signal) => {
                const res = await runProgram(command.program, command.args, {
                    cwd: command.cwd,
                    env: command.env,
                    timeoutMs: 10_000,
                    signal,
                });
                if (res.stdout) command.onOutput?.(res.stdout);
                if (res.stderr) command.onOutput?.(res.stderr);
                return res.code ?? 1;
            },
            announce: () => {},
            loginPath: async () => bin,
            env: () => ({ PATH: bin, HOME: home, SHELL: '/bin/sh' }),
            platform: 'darwin',
            arch: 'arm64',
            home,
            libcInfo: { libc: 'none', isAlpine: false },
        });

        try {
            await service.install('bun');
            await waitUntil(
                async () => (await service.read()).tools.find(t => t.id === 'bun')?.maintenance?.state === 'failed'
            );

            const bun = (await service.read()).tools.find(t => t.id === 'bun')!;
            expect(bun.maintenance?.state).toBe('failed');
            expect(bun.maintenance?.message).toContain('Could not resolve host: bun.com');
            expect(bun.maintenance?.message).not.toContain('was not found');
        } finally {
            service.stop();
            db.close();
        }
    });

    test('probes run in / (never /tmp or a shared parent) and do not offer install for incomplete tools or version manager shims', async () => {
        const root = makeTemp('clowdy-tools-shims-');
        const home = join(root, 'home');
        const bin = join(root, 'bin');
        // asdf keeps its shims where ASDF_DATA_DIR says.
        const asdfShims = join(root, 'tools', 'shims');
        const pyenvShims = join(home, '.pyenv', 'shims');
        const cwdLog = join(root, 'probe-cwd.log');
        mkdirSync(home, { recursive: true });
        mkdirSync(bin, { recursive: true });
        mkdirSync(asdfShims, { recursive: true });
        mkdirSync(pyenvShims, { recursive: true });

        // Incomplete node (no npm) also logs its cwd to verify probes run where nobody else can leave settings for them.
        writeFileSync(join(bin, 'node'), `#!/bin/sh\npwd > ${JSON.stringify(cwdLog)}\necho v22.0.0\n`, { mode: 0o755 });
        // Failing asdf shim for go.
        writeFileSync(join(asdfShims, 'go'), '#!/bin/sh\necho "No version is set for command go" >&2\nexit 126\n', {
            mode: 0o755,
        });
        // Failing pyenv shim for python3.
        writeFileSync(
            join(pyenvShims, 'python3'),
            '#!/bin/sh\necho "pyenv: python3: command not found" >&2\nexit 127\n',
            {
                mode: 0o755,
            }
        );
        // Failing Corepack pnpm shim.
        writeFileSync(join(bin, 'pnpm'), '#!/bin/sh\n# corepack shim\necho "Corepack error" >&2\nexit 1\n', {
            mode: 0o755,
        });
        makeFakeExecutable(bin, 'tar', 'tar 1.0');
        makeFakeExecutable(bin, 'curl', 'curl 8.0');
        makeFakeExecutable(bin, 'sh', 'sh');

        const db = openDatabase(join(root, 'clowdy.db'));
        const service = new ToolsService({
            db,
            github: fakeGitHub([]),
            gitlab: fakeGitLab([]),
            operationRunner: async () => 0,
            announce: () => {},
            env: () => ({
                PATH: `${asdfShims}:${pyenvShims}:${bin}`,
                HOME: home,
                SHELL: '/bin/sh',
                ASDF_DATA_DIR: join(root, 'tools'),
            }),
            platform: 'linux',
            arch: 'x64',
            home,
            libcInfo: { libc: 'glibc', glibcVersion: { major: 2, minor: 41 }, isAlpine: false },
        });

        try {
            const { tools } = await service.read();
            const byId = new Map(tools.map(t => [t.id, t]));

            // The probe did not create ~/.local/share/clowdy-tools.
            expect(readFileSync(cwdLog, 'utf8').trim()).toBe('/');
            expect(existsSync(managedToolsRoot(home))).toBe(false);

            // Incomplete node without npm gets no canInstall and explains why in note.
            expect(byId.get('node')).toMatchObject({ installed: false });
            expect(byId.get('node')?.canInstall).toBeUndefined();
            expect(byId.get('node')?.note).toContain('npm is missing');
            expect(byId.get('node')?.noteMessage).toEqual({
                key: 'daemon_tool_incomplete',
                values: { name: 'Node.js', path: join(bin, 'node'), program: 'npm' },
            });
            await expect(service.install('node')).rejects.toThrow('npm is missing');

            // Version manager shims get no canInstall and name the manager in note.
            expect(byId.get('go')?.canInstall).toBeUndefined();
            expect(byId.get('go')?.note).toContain('asdf');
            expect(byId.get('go')?.noteMessage).toMatchObject({
                key: 'daemon_tool_managed_by',
                values: { manager: 'asdf' },
            });

            expect(byId.get('python')?.canInstall).toBeUndefined();
            expect(byId.get('python')?.note).toContain('pyenv');

            expect(byId.get('pnpm')?.canInstall).toBeUndefined();
            expect(byId.get('pnpm')?.note).toContain('Corepack');
        } finally {
            service.stop();
            db.close();
        }
    });

    test('surfaces shell profile update failure with the manual PATH line instead of swallowing it', async () => {
        const root = makeTemp('clowdy-tools-profile-fail-');
        const home = join(root, 'home');
        const zdotdir = join(root, 'ro-zdotdir');
        const bin = join(root, 'bin');
        mkdirSync(home, { recursive: true });
        mkdirSync(zdotdir, { recursive: true });
        writeFileSync(join(zdotdir, '.zshrc'), '# keep whole\n');
        makeFakeExecutable(bin, 'curl', 'curl 8.0');
        makeFakeExecutable(bin, 'sh', 'sh');
        makeFakeExecutable(bin, 'bash', 'bash');
        makeFakeExecutable(bin, 'unzip', 'unzip');

        // Make ZDOTDIR read-only so atomic profile write fails.
        chmodSync(zdotdir, 0o555);
        const db = openDatabase(join(root, 'clowdy.db'));
        const service = new ToolsService({
            db,
            github: fakeGitHub([]),
            gitlab: fakeGitLab([]),
            operationRunner: async () => {
                makeFakeExecutable(join(home, '.bun', 'bin'), 'bun', '1.5.0');
                return 0;
            },
            announce: () => {},
            loginPath: async () => bin,
            env: () => ({ PATH: bin, HOME: home, SHELL: '/bin/zsh', ZDOTDIR: zdotdir }),
            platform: 'darwin',
            arch: 'arm64',
            home,
            libcInfo: { libc: 'none', isAlpine: false },
        });

        try {
            await service.install('bun');
            await waitUntil(
                async () => (await service.read()).tools.find(t => t.id === 'bun')?.maintenance?.state === 'done'
            );

            const bun = (await service.read()).tools.find(t => t.id === 'bun')!;
            expect(bun.installed).toBe(true);
            expect(bun.maintenance?.message).toContain("Couldn't update");
            expect(bun.maintenance?.message).toContain('export PATH="$HOME/.bun/bin:$PATH"');
            expect(readFileSync(join(zdotdir, '.zshrc'), 'utf8')).toBe('# keep whole\n');
        } finally {
            chmodSync(zdotdir, 0o755);
            service.stop();
            db.close();
        }
    });

    test('reads Flutter and the Android SDK from their files, never by starting them, and asks for the license of an SDK it can install', async () => {
        const root = makeTemp('clowdy-tools-sdks-');
        const home = join(root, 'home');
        const bin = join(root, 'bin');
        const started = join(root, 'started');
        const flutter = join(root, 'flutter');
        for (const name of ['curl', 'bash', 'sh']) makeFakeExecutable(bin, name, name);
        mkdirSync(home, { recursive: true });
        mkdirSync(join(flutter, 'packages', 'flutter'), { recursive: true });
        mkdirSync(join(flutter, 'bin', 'cache'), { recursive: true });
        writeFileSync(join(flutter, 'bin', 'flutter'), `#!/bin/sh\ntouch ${JSON.stringify(started)}\n`, {
            mode: 0o755,
        });
        writeFileSync(join(flutter, 'bin', 'cache', 'flutter.version.json'), '{"frameworkVersion":"3.50.4"}');
        // An adb on its own, as Homebrew unpacks it, is no SDK.
        makeFakeExecutable(join(root, 'cask', 'platform-tools'), 'adb', 'Android Debug Bridge version 1.0.41');

        const db = openDatabase(join(root, 'clowdy.db'));
        const service = new ToolsService({
            db,
            github: fakeGitHub([]),
            gitlab: fakeGitLab([]),
            operationRunner: async () => 0,
            announce: () => {},
            env: () => ({
                PATH: [bin, join(flutter, 'bin'), join(root, 'cask', 'platform-tools')].join(':'),
                HOME: home,
            }),
            platform: 'linux',
            arch: 'x64',
            home,
            libcInfo: { libc: 'glibc', glibcVersion: { major: 2, minor: 41 }, isAlpine: false },
            now: (() => {
                let time = 0;
                return () => (time += 60_000);
            })(),
        });
        const read = async (id: string) => (await service.read()).tools.find(tool => tool.id === id);

        try {
            expect(await read('flutter')).toMatchObject({ installed: true, version: '3.50.4' });
            expect(existsSync(started)).toBe(false);
            expect(await read('android')).toMatchObject({
                installed: false,
                canInstall: true,
                licenseUrl: 'https://developer.android.com/studio/terms',
            });
            // What an app from before the license question sends.
            await expect(service.install('android')).rejects.toThrow('accept the license of Android SDK');
            expect((await read('android'))?.maintenance).toBeUndefined();

            const sdk = join(home, 'Android', 'Sdk');
            makeFakeExecutable(join(sdk, 'platform-tools'), 'adb', '');
            mkdirSync(join(sdk, 'licenses'));
            writeFileSync(join(sdk, 'platform-tools', 'source.properties'), 'Pkg.UserSrc=false\nPkg.Revision=37.0.3\n');
            const android = await read('android');
            expect(android).toMatchObject({ installed: true, version: '37.0.3' });
            expect(android?.licenseUrl).toBeUndefined();
            await expect(service.install('xcode')).rejects.toThrow('Unknown tool');
        } finally {
            service.stop();
            db.close();
        }
    });

    test('an installed program that does not start says why, not its stack trace', async () => {
        const root = makeTemp('clowdy-tools-icu-');
        const home = join(root, 'home');
        const bin = join(root, 'bin');
        for (const name of ['curl', 'bash', 'sh']) makeFakeExecutable(bin, name, name);
        mkdirSync(home, { recursive: true });

        const db = openDatabase(join(root, 'clowdy.db'));
        const service = new ToolsService({
            db,
            github: fakeGitHub([]),
            gitlab: fakeGitLab([]),
            operationRunner: async () => {
                mkdirSync(join(home, '.dotnet'));
                writeFileSync(
                    join(home, '.dotnet', 'dotnet'),
                    '#!/bin/sh\necho "Process terminated." >&2\necho "Please install libicu" >&2\necho "   at System.Environment.FailFast()" >&2\nexit 134\n',
                    { mode: 0o755 }
                );
                return 0;
            },
            announce: () => {},
            env: () => ({ PATH: bin, HOME: home, SHELL: '/bin/sh' }),
            platform: 'linux',
            arch: 'x64',
            home,
            libcInfo: { libc: 'glibc', glibcVersion: { major: 2, minor: 41 }, isAlpine: false },
        });
        const dotnet = async () => (await service.read()).tools.find(tool => tool.id === 'dotnet');

        try {
            await service.install('dotnet');
            await waitUntil(async () => (await dotnet())?.maintenance?.state === 'failed');
            expect((await dotnet())?.maintenance?.message).toBe(
                '.NET SDK was installed, but it does not run: Process terminated. Please install libicu'
            );
        } finally {
            service.stop();
            db.close();
        }
    });

    test('HTTP routes serve GET /v1/tools, POST /v1/tools/ignore and validate bodies', async () => {
        const root = makeTemp('clowdy-tools-http-');
        const home = join(root, 'home');
        const bin = join(root, 'bin');
        mkdirSync(home, { recursive: true });
        makeFakeExecutable(bin, 'node', 'v26.15.1');
        makeFakeExecutable(bin, 'npm', '11.0.0');

        const h = await startHarness();
        try {
            const getRes = await h.fetch(ROUTES.tools);
            expect(getRes.status).toBe(200);
            const body = (await getRes.json()) as DeviceTools;
            expect(body.tools.map(t => t.id)).toEqual(toolIdsOn(process.platform));

            const ignoreRes = await h.fetch(ROUTES.toolsIgnore, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ tool: 'java', ignored: true }),
            });
            expect(ignoreRes.status).toBe(200);

            const afterIgnore = (await (await h.fetch(ROUTES.tools)).json()) as DeviceTools;
            expect(afterIgnore.tools.find(t => t.id === 'java')?.ignored).toBe(true);

            const badInstall = await h.fetch(ROUTES.toolsInstall, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ tool: 'not-a-tool' }),
            });
            expect(badInstall.status).toBe(400);
        } finally {
            await h.stop();
        }
    });
});
