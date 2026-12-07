import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { announceGitHubChanged } from '../src/github/announce';
import { installPlan } from '../src/github/installers';
import { GitHubSetupService } from '../src/github/setup';
import { runProgram } from '../src/process/run';
import { cleanTempDirs, startHarness, tempDir } from './helpers';

import type { GitHubSetup, TerminalInfo } from '@clowdy/protocol';
import type { GitHubSetupOptions } from '../src/github/setup';
import type { OperationRunner } from '../src/providers/maintenance';
import type { Harness } from './helpers';

afterAll(cleanTempDirs);

const posix = process.platform !== 'win32';
/** The stand-ins are POSIX shell scripts: on Windows these cases are skipped, not run against other programs. */
const withStandIns = posix ? describe : describe.skip;

const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

/** The programs a script uses are named by their path: the machine's `PATH` holds nothing but what the test puts there. */
const SLEEP = ['/bin/sleep', '/usr/bin/sleep'].find(path => existsSync(path)) ?? '/bin/sleep';
const COPY = ['/bin/cp', '/usr/bin/cp'].find(path => existsSync(path)) ?? '/bin/cp';
const CAT = ['/bin/cat', '/usr/bin/cat'].find(path => existsSync(path)) ?? '/bin/cat';

const GIT = `#!/bin/sh
state=\${0%/*}/../state
case "$1" in
    --version) echo 'git version 2.49.0'; exit 0 ;;
    config)
        if [ -f "$state/helper" ]; then ${CAT} "$state/helper"; exit 0; fi
        exit 1 ;;
esac
exit 64
`;

/** An installer for `$2`: it copies the stand-in of the program onto the machine, unless the machine says it must fail, and waits while the machine says to hold. */
const INSTALLER = `#!/bin/sh
state=\${0%/*}/../state
bin=\${0%/*}
echo "$0 $*" >> "$state/installs.log"
echo "Installing $*"
while [ -f "$state/hold" ]; do ${SLEEP} 0.05; done
if [ -f "$state/install-fails" ]; then echo 'Error: no bottle available for this machine' >&2; exit 1; fi
if [ -f "$state/install-does-nothing" ]; then exit 0; fi
target=\${@: -1}
case "$1" in update) exit 0 ;; esac
if [ -f "$state/stock/$target" ]; then ${COPY} "$state/stock/$target" "$bin/$target"; fi
exit 0
`;

/** A machine for the daemon to run on: a folder of programs that is the whole `PATH`, and a folder of state the programs read. */
class Machine {
    readonly root = tempDir('github-setup');
    readonly bin = join(this.root, 'bin');
    readonly state = join(this.root, 'state');
    readonly stock = join(this.state, 'stock');

    constructor() {
        mkdirSync(this.bin);
        mkdirSync(this.state);
        mkdirSync(this.stock);
        this.script(join(this.stock, 'git'), GIT);
    }

    script(path: string, text: string): void {
        writeFileSync(path, text);
        chmodSync(path, 0o755);
    }

    /** Puts `gh` and `git` on the machine, as an install would. */
    install(...tools: string[]): void {
        for (const tool of tools) {
            this.script(join(this.bin, tool), readFileSync(join(this.stock, tool), 'utf8'));
        }
    }

    /** A package manager that installs what the machine has in stock. */
    manager(name: string): void {
        this.script(join(this.bin, name), INSTALLER);
    }

    uninstall(tool: string): void {
        rmSync(join(this.bin, tool), { force: true });
    }

    set(name: string, text = ''): void {
        writeFileSync(join(this.state, name), text);
    }

    unset(name: string): void {
        rmSync(join(this.state, name), { force: true });
    }

    has(name: string): boolean {
        return existsSync(join(this.state, name));
    }

    read(name: string): string {
        return existsSync(join(this.state, name)) ? readFileSync(join(this.state, name), 'utf8') : '';
    }

    env = (): Record<string, string> => ({ PATH: this.bin, HOME: this.root });

    /** What the daemon would run in a terminal: the program, to its end, with what it prints reported as it prints it. */
    runner: OperationRunner = async (command, signal, onStart) => {
        const terminal = {
            id: 'term-1',
            projectId: 'p',
            folderId: 'f',
            cwd: command.cwd,
            shell: 'sh',
            cols: 80,
            rows: 24,
            state: 'running',
            createdAt: 0,
        } satisfies TerminalInfo;

        onStart(terminal);

        const run = await runProgram(command.program, command.args, {
            env: command.env,
            cwd: command.cwd,
            timeoutMs: 30_000,
            signal,
            ...(command.onOutput && { onStdout: command.onOutput, onStderr: command.onOutput }),
        });

        if (run.error === 'stopped') throw new Error('The operation was interrupted');

        return run.code ?? 1;
    };
}

interface Started {
    machine: Machine;
    setup: GitHubSetupService;
    announced: () => number;
}

/** The service on a machine of its own, which looks for `gh` and `git` there only. */
function start(
    machine = new Machine(),
    options: Partial<GitHubSetupOptions> = {},
    runner: OperationRunner | false = machine.runner
): Started {
    let announces = 0;
    const setup = new GitHubSetupService({
        ...(runner !== false && { operationRunner: runner }),
        announce: () => announces++,
        env: machine.env,
        platform: 'darwin',
        root: false,
        gitFallbackPaths: [],
        pollMs: 20,
        ...options,
    });

    return { machine, setup, announced: () => announces };
}

/** Waits until the daemon says the tool's install is in one of the states, and gives what it says then. */
async function installIn(setup: GitHubSetupService, tool: 'git', states: string[]): Promise<GitHubSetup> {
    const deadline = Date.now() + 8000;

    for (;;) {
        const read = await setup.read();

        if (states.includes(read[tool].maintenance?.state ?? '')) return read;

        if (Date.now() > deadline) throw new Error(`The install of ${tool} did not reach ${states.join(' or ')}`);

        await new Promise(resolve => setTimeout(resolve, 20));
    }
}

describe('installPlan', () => {
    const only =
        (...names: string[]) =>
        (name: string) =>
            names.includes(name) ? `/x/${name}` : undefined;

    test('Homebrew installs Git on macOS', () => {
        const machine = { platform: 'darwin', root: false, which: only('brew') } as const;

        expect(installPlan('git', machine)).toMatchObject({
            program: '/x/brew',
            args: ['install', 'git'],
            command: 'brew install git',
        });
        expect(installPlan('git', machine)).toMatchObject({ args: ['install', 'git'], command: 'brew install git' });
    });

    test('macOS without Homebrew has the command line tools for git, from the window of the system, and nothing for git', () => {
        const machine = { platform: 'darwin', root: false, which: only() } as const;

        expect(installPlan('git', machine)).toEqual({
            program: '/usr/bin/xcode-select',
            args: ['--install'],
            command: 'xcode-select --install',
            dialog: true,
        });
    });

    test('winget installs by its ids, with the agreements accepted, and nothing is offered without it', () => {
        const machine = { platform: 'win32', root: false, which: only('winget') } as const;

        expect(installPlan('git', machine)?.args).toEqual([
            'install',
            '--id',
            'Git.Git',
            '--exact',
            '--source',
            'winget',
            '--accept-package-agreements',
            '--accept-source-agreements',
        ]);
        expect(installPlan('git', machine)?.args.slice(0, 3)).toEqual(['install', '--id', 'Git.Git']);
        expect(installPlan('git', { ...machine, which: only() })).toBeUndefined();
    });

    test('Linux uses the first package manager there is, with the names of its distribution and sudo unless it is root', () => {
        const apt = { platform: 'linux', root: false, which: only('apt-get', 'sudo', 'sh') } as const;

        expect(installPlan('git', apt)).toMatchObject({
            program: '/x/sh',
            args: ['-c', 'sudo apt-get update && sudo apt-get install -y git'],
            command: 'sudo apt-get update && sudo apt-get install -y git',
        });
        expect(installPlan('git', { ...apt, root: true })?.command).toBe('apt-get update && apt-get install -y git');
        expect(installPlan('git', { ...apt, which: only('pacman', 'sudo') })?.command).toBe(
            'sudo pacman -S --needed --noconfirm git'
        );
        expect(installPlan('git', { ...apt, which: only('dnf', 'sudo') })?.command).toBe('sudo dnf install -y git');
        expect(installPlan('git', { ...apt, which: only('zypper', 'sudo') })?.command).toBe(
            'sudo zypper --non-interactive install git'
        );
        expect(installPlan('git', { ...apt, which: only('apk', 'sudo') })?.command).toBe('sudo apk add git');
    });

    test('Linux offers nothing without a package manager, or when it cannot become root', () => {
        const machine = { platform: 'linux', root: false, which: only('apt-get') } as const;

        expect(installPlan('git', { ...machine, which: only() })).toBeUndefined();
        expect(installPlan('git', { ...machine, root: true })?.command).toBe(
            'apt-get update && apt-get install -y git'
        );
    });
});

withStandIns('GitHubSetupService install', () => {
    test('runs the machine installer in a terminal, then reads the program that is there and forgets that it was missing', async () => {
        const machine = new Machine();

        machine.manager('brew');

        const { setup, announced } = start(machine);

        // gh is missing now, and that is what the daemon believes for a few seconds.
        expect((await setup.read()).git.installed).toBe(false);

        await setup.install('git');

        const running = await setup.read();

        expect(running.git.maintenance?.state).toBe('running');
        expect(announced()).toBeGreaterThan(0);

        const done = await installIn(setup, 'git', ['done']);

        expect(done.git).toMatchObject({
            installed: true,
            version: '2.49.0',
            maintenance: { state: 'done', action: 'install', message: 'Installed 2.49.0' },
        });
        expect(done.git.maintenance?.terminal?.id).toBe('term-1');
        expect(done.git.canInstall).toBeUndefined();
        expect(machine.read('installs.log')).toContain('brew install git');
        // The sign-in is asked of the new gh at once: nothing stale hides it.
    });

    test('says what the installer printed last while it runs, and its own words when it fails', async () => {
        const machine = new Machine();

        machine.manager('brew');
        machine.set('hold');

        const { setup } = start(machine);

        await setup.install('git');

        const running = await waitForMessage(setup, 'git', 'Installing');

        expect(running.git.maintenance).toMatchObject({
            state: 'running',
            message: expect.stringContaining('Installing'),
        });

        machine.unset('hold');
        machine.set('install-fails');

        const failed = await installIn(setup, 'git', ['failed']);

        expect(failed.git.maintenance).toMatchObject({
            state: 'failed',
            action: 'install',
            message: expect.stringContaining('no bottle available'),
        });
        expect(failed.git.installed).toBe(false);
        // A failure leaves the way to try again.
        expect(failed.git.canInstall).toBe(true);
    });

    test('an installer that ends well but leaves no program is a failure, whatever its exit code', async () => {
        const machine = new Machine();

        machine.manager('brew');
        machine.set('install-does-nothing');

        const { setup } = start(machine);

        await setup.install('git');

        const failed = await installIn(setup, 'git', ['failed']);

        expect(failed.git.maintenance?.message).toBe('The installer finished, but Git was not found');
    });

    test('refuses a second install while one runs, a program that is there, and a machine with no installer', async () => {
        const machine = new Machine();

        machine.manager('brew');
        machine.set('hold');

        const { setup } = start(machine);

        await setup.install('git');

        await expect(setup.install('git')).rejects.toMatchObject({ code: 'conflict' });

        machine.unset('hold');
        await installIn(setup, 'git', ['done']);

        await expect(setup.install('git')).rejects.toMatchObject({ code: 'invalid' });

        const bare = start(new Machine(), { platform: 'linux' }).setup;

        await expect(bare.install('git')).rejects.toMatchObject({
            code: 'invalid',
            message: 'Clowdy has no installer for Git on this machine',
        });
    });

    test('two presses at once start one installer, not two', async () => {
        const machine = new Machine();

        machine.manager('brew');
        machine.set('hold');

        const { setup } = start(machine);
        const presses = await Promise.allSettled([setup.install('git'), setup.install('git')]);

        expect(presses.map(press => press.status).sort()).toEqual(['fulfilled', 'rejected']);
        expect((presses.find(press => press.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({
            code: 'conflict',
        });

        await waitUntil(() => (machine.has('installs.log') ? true : undefined));
        machine.unset('hold');
        await installIn(setup, 'git', ['done']);

        expect(machine.read('installs.log').trim().split('\n')).toHaveLength(1);
    });

    test('has no installer where the daemon cannot give the person a terminal', async () => {
        const machine = new Machine();

        machine.manager('brew');

        const { setup } = start(machine, {}, false);

        expect((await setup.read()).git.canInstall).toBeUndefined();
        await expect(setup.install('git')).rejects.toMatchObject({ code: 'invalid' });
    });

    test('installs through the package manager of a Linux machine, as root or with sudo', async () => {
        const machine = new Machine();

        machine.manager('apt-get');
        machine.script(
            join(machine.bin, 'sudo'),
            '#!/bin/sh\necho "sudo $*" >> "${0%/*}/../state/sudo.log"\nexec "$@"\n'
        );

        const { setup } = start(machine, { platform: 'linux', root: false });

        expect((await setup.read()).git.installCommand).toBe('sudo apt-get update && sudo apt-get install -y git');

        await setup.install('git');

        const done = await installIn(setup, 'git', ['done']);

        expect(done.git.installed).toBe(true);
        expect(machine.read('sudo.log')).toContain('sudo apt-get install -y git');
    });

    test('where macOS has to open a window, waits until git answers and says what the person does there', async () => {
        const machine = new Machine();

        machine.script(
            join(machine.bin, 'xcode-select'),
            '#!/bin/sh\necho "xcode-select: note: install requested"\nexit 0\n'
        );

        const { setup } = start(machine);

        expect((await setup.read()).git).toMatchObject({ installed: false, installCommand: 'xcode-select --install' });

        await setup.install('git');

        const waiting = await waitForMessage(setup, 'git', 'Finish the installation');

        expect(waiting.git.maintenance).toMatchObject({
            state: 'running',
            message: 'Finish the installation in the window macOS opened',
        });

        machine.install('git');

        const done = await installIn(setup, 'git', ['done']);

        expect(done.git).toMatchObject({ installed: true, maintenance: { message: 'Installed 2.49.0' } });
    });

    test('stops the installer when the daemon stops', async () => {
        const machine = new Machine();

        machine.manager('brew');
        machine.set('hold');

        const { setup, announced } = start(machine);

        await setup.install('git');
        await waitUntil(() => (machine.has('installs.log') ? true : undefined));
        setup.stop();

        const said = announced();

        machine.unset('hold');
        await new Promise(resolve => setTimeout(resolve, 300));

        // The installer was ended with the daemon: nothing is installed, and nothing is announced to clients that are gone.
        expect(existsSync(join(machine.bin, 'git'))).toBe(false);
        expect(announced()).toBe(said);
    });
});

/** Waits until what the running install of `tool` printed last has `text` in it. */
async function waitForMessage(setup: GitHubSetupService, tool: 'git', text: string): Promise<GitHubSetup> {
    const deadline = Date.now() + 8000;

    for (;;) {
        const read = await setup.read();

        if (read[tool].maintenance?.message?.includes(text)) return read;

        if (Date.now() > deadline) throw new Error(`The install of ${tool} never said ${text}`);

        await new Promise(resolve => setTimeout(resolve, 20));
    }
}

async function waitUntil<T>(read: () => Promise<T | undefined> | T | undefined): Promise<T> {
    const deadline = Date.now() + 8000;
    for (;;) {
        const value = await read();
        if (value) return value;
        if (Date.now() > deadline) throw new Error('Timed out');
        await new Promise(resolve => setTimeout(resolve, 20));
    }
}

withStandIns('Git installation contract', () => {
    test('does not probe an installed GitHub CLI and rejects its legacy routes', async () => {
        const machine = new Machine();
        machine.install('git');
        machine.script(join(machine.bin, 'gh'), '#!/bin/sh\necho called > "${0%/*}/../state/gh-called"\nexit 1\n');
        const { setup } = start(machine);
        expect(await setup.read()).toMatchObject({ git: { installed: true } });
        expect(Object.keys(await setup.read())).toEqual(['git']);
        expect(machine.has('gh-called')).toBe(false);
        const h = await startHarness({}, { github: setup });
        harnesses.push(h);
        expect(
            (await h.fetch('/v1/github/install', { method: 'POST', body: JSON.stringify({ tool: 'gh' }) })).status
        ).toBe(400);
        expect((await h.fetch('/v1/github/sign-in', { method: 'POST' })).status).toBe(404);
        expect((await h.fetch('/v1/github/sign-in/cancel', { method: 'POST' })).status).toBe(404);
        expect(machine.has('gh-called')).toBe(false);
    });
});
