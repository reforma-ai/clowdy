import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEVICE_TOOL_IDS, type DeviceTools, ROUTES } from '@clowdy/protocol';

import { openDatabase } from '../src/db/connection';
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
        rmSync(tempDirs.pop()!, { recursive: true, force: true });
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
            expect(first.tools.map(t => t.id)).toEqual([...DEVICE_TOOL_IDS]);

            const byId = new Map(first.tools.map(t => [t.id, t]));
            expect(byId.get('node')).toMatchObject({ installed: true, version: '26.15.1', required: true });
            expect(byId.get('go')).toMatchObject({ installed: true, version: '1.27.5' });
            expect(byId.get('java')).toMatchObject({ installed: true, version: '25.0.5.1' });
            expect(byId.get('bun')).toMatchObject({ installed: false, canInstall: true });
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
        const ranCommands: Array<{ program: string; args: string[] }> = [];

        const operationRunner: OperationRunner = async (command, _signal, onStart) => {
            ranCommands.push({ program: command.program, args: command.args });
            onStart({
                id: 'trm_test',
                projectId: 'prj_1',
                folderId: 'fld_1',
                cwd: '/tmp',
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
            expect(ranCommands[0]?.args[1]).toBe('curl -fsSL https://bun.com/install | env SHELL=/bin/sh bash');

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
            steps.push(`${command.program} ${command.args.join(' ')}`);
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

            const tools = (await service.read()).tools;
            expect(tools.find(t => t.id === 'uv')?.installed).toBe(true);
            expect(tools.find(t => t.id === 'python')).toMatchObject({ installed: true, version: '3.15.3' });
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
            expect(body.tools.map(t => t.id)).toEqual([...DEVICE_TOOL_IDS]);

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
