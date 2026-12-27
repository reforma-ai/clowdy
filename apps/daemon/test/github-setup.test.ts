import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { GitPublish } from '../src/git/nativePublish';
import { PullRequests } from '../src/git/nativePullRequest';
import { announceGitHubChanged } from '../src/github/announce';
import { installPlan } from '../src/github/installers';
import { GitHubSetupService } from '../src/github/setup';
import { runProgram } from '../src/process/run';
import { cleanTempDirs, startHarness, tempDir } from './helpers';

import type { GitHubSetup, TerminalInfo } from '@clowdy/protocol';
import type { GitRemote } from '../src/git/remote';
import type { GitHubSetupOptions } from '../src/github/setup';
import type { OperationRunner } from '../src/providers/maintenance';
import type { Store } from '../src/store';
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

const GH = `#!/bin/sh
state=\${0%/*}/../state
line=''
for arg in "$@"; do line="$line $arg"; done
echo "$line" >> "$state/calls.log"
case "$1" in
    --version) echo 'gh version 2.98.0 (2026-08-20)'; exit 0 ;;
    config)
        if [ -f "$state/protocol" ]; then ${CAT} "$state/protocol"; else echo https; fi
        exit 0 ;;
    api)
        if [ ! -f "$state/login" ]; then echo 'gh: Bad credentials (HTTP 401)' >&2; exit 1; fi
        case "$*" in
            *user/orgs*) exit 0 ;;
            *) printf '{"login":"%s"}' "$(${CAT} "$state/login")"; exit 0 ;;
        esac ;;
    auth)
        case "$2" in
            status)
                if [ -f "$state/login" ]; then echo 'Logged in to github.com account (stand-in)'; exit 0; fi
                echo 'You are not logged into any GitHub hosts. To log in, run: gh auth login' >&2; exit 1 ;;
            login)
                echo '! First copy your one-time code: ABCD-1234' >&2
                echo 'Open this URL to continue in your web browser: https://github.com/login/device' >&2
                n=0
                while [ ! -f "$state/approve" ] && [ ! -f "$state/refuse" ] && [ $n -lt 400 ]; do ${SLEEP} 0.05; n=$((n+1)); done
                if [ -f "$state/refuse" ]; then echo 'authentication timed out' >&2; exit 1; fi
                echo octo > "$state/login"
                echo 'Logged in as octo' >&2
                exit 0 ;;
            setup-git) echo '!gh auth git-credential' > "$state/helper"; exit 0 ;;
        esac ;;
esac
exit 64
`;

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
        this.script(join(this.stock, 'gh'), GH);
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
    pullRequests: PullRequests;
    announced: () => number;
}

/** The service on a machine of its own. `gh` is the one the pull request reads find, and the account is the one the Publish dialog reads. */
function start(
    machine = new Machine(),
    options: Partial<GitHubSetupOptions> = {},
    runner: OperationRunner | false = machine.runner
): Started {
    const pullRequests = new PullRequests({ env: machine.env, fallbackPaths: [] });
    const publish = new GitPublish({ store: {} as Store, pullRequests, remote: {} as GitRemote });
    let announces = 0;
    const setup = new GitHubSetupService({
        pullRequests,
        publish,
        ...(runner !== false && { operationRunner: runner }),
        announce: () => announces++,
        env: machine.env,
        platform: 'darwin',
        root: false,
        gitFallbackPaths: [],
        pollMs: 20,
        ...options,
    });

    return { machine, setup, pullRequests, announced: () => announces };
}

/** Waits until the daemon says the tool's install is in one of the states, and gives what it says then. */
async function installIn(setup: GitHubSetupService, tool: 'git' | 'gh', states: string[]): Promise<GitHubSetup> {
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

    test('Homebrew installs both programs on macOS', () => {
        const machine = { platform: 'darwin', root: false, which: only('brew') } as const;

        expect(installPlan('gh', machine)).toMatchObject({
            program: '/x/brew',
            args: ['install', 'gh'],
            command: 'brew install gh',
        });
        expect(installPlan('git', machine)).toMatchObject({ args: ['install', 'git'], command: 'brew install git' });
    });

    test('macOS without Homebrew has the command line tools for git, from the window of the system, and nothing for gh', () => {
        const machine = { platform: 'darwin', root: false, which: only() } as const;

        expect(installPlan('git', machine)).toEqual({
            program: '/usr/bin/xcode-select',
            args: ['--install'],
            command: 'xcode-select --install',
            dialog: true,
        });
        expect(installPlan('gh', machine)).toBeUndefined();
    });

    test('winget installs by its ids, with the agreements accepted, and nothing is offered without it', () => {
        const machine = { platform: 'win32', root: false, which: only('winget') } as const;

        expect(installPlan('gh', machine)?.args).toEqual([
            'install',
            '--id',
            'GitHub.cli',
            '--exact',
            '--source',
            'winget',
            '--accept-package-agreements',
            '--accept-source-agreements',
        ]);
        expect(installPlan('git', machine)?.args.slice(0, 3)).toEqual(['install', '--id', 'Git.Git']);
        expect(installPlan('gh', { ...machine, which: only() })).toBeUndefined();
    });

    test('Linux uses the first package manager there is, with the names of its distribution and sudo unless it is root', () => {
        const apt = { platform: 'linux', root: false, which: only('apt-get', 'sudo', 'sh') } as const;

        expect(installPlan('gh', apt)).toMatchObject({
            program: '/x/sh',
            args: ['-c', 'sudo apt-get update && sudo apt-get install -y gh'],
            command: 'sudo apt-get update && sudo apt-get install -y gh',
        });
        expect(installPlan('git', { ...apt, root: true })?.command).toBe('apt-get update && apt-get install -y git');
        expect(installPlan('gh', { ...apt, which: only('pacman', 'sudo') })?.command).toBe(
            'sudo pacman -S --needed --noconfirm github-cli'
        );
        expect(installPlan('gh', { ...apt, which: only('dnf', 'sudo') })?.command).toBe('sudo dnf install -y gh');
        expect(installPlan('gh', { ...apt, which: only('zypper', 'sudo') })?.command).toBe(
            'sudo zypper --non-interactive install gh'
        );
        expect(installPlan('gh', { ...apt, which: only('apk', 'sudo') })?.command).toBe('sudo apk add github-cli');
    });

    test('Linux offers nothing without a package manager, or when it cannot become root', () => {
        const machine = { platform: 'linux', root: false, which: only('apt-get') } as const;

        expect(installPlan('gh', machine)).toBeUndefined();
        expect(installPlan('gh', { ...machine, which: only() })).toBeUndefined();
        expect(installPlan('gh', { ...machine, root: true })?.command).toBe('apt-get update && apt-get install -y gh');
    });
});

withStandIns('GitHubSetupService reading', () => {
    test('a machine with neither program says so, with how each could be installed', async () => {
        const machine = new Machine();

        machine.manager('brew');

        const { setup } = start(machine);
        const read = await setup.read();

        expect(read.git).toEqual({
            id: 'git',
            name: 'Git',
            installed: false,
            canInstall: true,
            installCommand: 'brew install git',
            installGuide: 'https://git-scm.com/downloads',
        });
        expect(read.gh).toEqual({
            id: 'gh',
            name: 'GitHub CLI',
            installed: false,
            canInstall: true,
            installCommand: 'brew install gh',
            installGuide: 'https://github.com/cli/cli#installation',
        });
        expect(read.signIn).toBeUndefined();
        expect(read.signInSession).toBeUndefined();
        expect(read.installGitWithGh).toBe(true);
    });

    test('a machine with no installer for gh offers the guide alone', async () => {
        const machine = new Machine();

        machine.install('git');

        const { setup } = start(machine);
        const read = await setup.read();

        expect(read.git).toMatchObject({ installed: true, version: '2.49.0' });
        expect(read.gh).toEqual({
            id: 'gh',
            name: 'GitHub CLI',
            installed: false,
            installGuide: 'https://github.com/cli/cli#installation',
        });
    });

    test('a gh with no login is signed out, and one with a login says whose it is', async () => {
        const machine = new Machine();

        machine.install('git', 'gh');

        const { setup, pullRequests } = start(machine);

        expect((await setup.read()).signIn).toMatchObject({ status: 'signed-out' });
        expect((await setup.read()).gh).toMatchObject({ installed: true, version: '2.98.0' });

        machine.set('login', 'octo');
        // What was found a moment ago is kept for a few seconds: a sign-in somebody made by hand shows when it is forgotten.
        pullRequests.forgetGh('github.com');
        const read = await start(machine).setup.read();

        expect(read.signIn).toMatchObject({ status: 'signed-in', login: 'octo' });
        expect(read.signIn?.checkedAt).toBeGreaterThan(0);
    });

    test('a login GitHub does not answer for is unknown, with the reason', async () => {
        const machine = new Machine();

        machine.install('git', 'gh');
        machine.set('login', 'octo');
        machine.script(
            join(machine.bin, 'gh'),
            GH.replace('printf \'{"login"', "echo 'gh: Service Unavailable (HTTP 503)' >&2; exit 1; printf '{\"login\"")
        );

        const read = await start(machine).setup.read();

        expect(read.signIn?.status).toBe('unknown');
        expect(read.signIn?.detail).toBeTruthy();
    });
});

withStandIns('GitHubSetupService install', () => {
    test('runs the machine installer in a terminal, then reads the program that is there and forgets that it was missing', async () => {
        const machine = new Machine();

        machine.install('git');
        machine.manager('brew');

        const { setup, announced } = start(machine);

        // gh is missing now, and that is what the daemon believes for a few seconds.
        expect((await setup.read()).gh.installed).toBe(false);

        await setup.install('gh');

        const running = await setup.read();

        expect(running.gh.maintenance?.state).toBe('running');
        expect(announced()).toBeGreaterThan(0);

        const done = await installIn(setup, 'gh', ['done']);

        expect(done.gh).toMatchObject({
            installed: true,
            version: '2.98.0',
            maintenance: { state: 'done', action: 'install', message: 'Installed 2.98.0' },
        });
        expect(done.gh.maintenance?.terminal?.id).toBe('term-1');
        expect(done.gh.canInstall).toBeUndefined();
        expect(machine.read('installs.log')).toContain('brew install gh');
        // The sign-in is asked of the new gh at once: nothing stale hides it.
        expect(done.signIn).toMatchObject({ status: 'signed-out' });
    });

    test('says what the installer printed last while it runs, and its own words when it fails', async () => {
        const machine = new Machine();

        machine.install('git');
        machine.manager('brew');
        machine.set('hold');

        const { setup } = start(machine);

        await setup.install('gh');

        const running = await waitForMessage(setup, 'gh', 'Installing');

        expect(running.gh.maintenance).toMatchObject({
            state: 'running',
            message: expect.stringContaining('Installing'),
        });

        machine.unset('hold');
        machine.set('install-fails');

        const failed = await installIn(setup, 'gh', ['failed']);

        expect(failed.gh.maintenance).toMatchObject({
            state: 'failed',
            action: 'install',
            message: expect.stringContaining('no bottle available'),
        });
        expect(failed.gh.installed).toBe(false);
        // A failure leaves the way to try again.
        expect(failed.gh.canInstall).toBe(true);
    });

    test('an installer that ends well but leaves no program is a failure, whatever its exit code', async () => {
        const machine = new Machine();

        machine.install('git');
        machine.manager('brew');
        machine.set('install-does-nothing');

        const { setup } = start(machine);

        await setup.install('gh');

        const failed = await installIn(setup, 'gh', ['failed']);

        expect(failed.gh.maintenance?.message).toBe('The installer finished, but GitHub CLI was not found');
    });

    test('refuses a second install while one runs, a program that is there, and a machine with no installer', async () => {
        const machine = new Machine();

        machine.install('git');
        machine.manager('brew');
        machine.set('hold');

        const { setup } = start(machine);

        await setup.install('gh');

        await expect(setup.install('gh')).rejects.toMatchObject({ code: 'conflict' });
        await expect(setup.install('git')).rejects.toMatchObject({
            code: 'invalid',
            message: 'Git is installed already',
        });

        machine.unset('hold');
        await installIn(setup, 'gh', ['done']);

        await expect(setup.install('gh')).rejects.toMatchObject({ code: 'invalid' });

        const bare = start(new Machine()).setup;

        await expect(bare.install('gh')).rejects.toMatchObject({
            code: 'invalid',
            message: 'Clowdy has no installer for GitHub CLI on this machine',
        });
    });

    test('two presses at once start one installer, not two', async () => {
        const machine = new Machine();

        machine.install('git');
        machine.manager('brew');
        machine.set('hold');

        const { setup } = start(machine);
        const presses = await Promise.allSettled([setup.install('gh'), setup.install('gh')]);

        expect(presses.map(press => press.status).sort()).toEqual(['fulfilled', 'rejected']);
        expect((presses.find(press => press.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({
            code: 'conflict',
        });

        await waitUntil(() => (machine.has('installs.log') ? true : undefined));
        machine.unset('hold');
        await installIn(setup, 'gh', ['done']);

        expect(machine.read('installs.log').trim().split('\n')).toHaveLength(1);
    });

    test('one GitHub CLI install on Windows installs Git first and excludes a competing Git install', async () => {
        const machine = new Machine();
        machine.manager('winget');
        const packages: string[] = [];
        const { setup } = start(machine, { platform: 'win32' }, async command => {
            const packageId = command.args[2]!;
            packages.push(packageId);
            await waitUntil(() => (machine.has('hold') ? undefined : true));
            machine.install(packageId === 'Git.Git' ? 'git' : 'gh');
            return 0;
        });
        machine.set('hold');

        await setup.install('gh');
        await expect(setup.install('git')).rejects.toMatchObject({ code: 'conflict' });
        machine.unset('hold');

        expect(await installIn(setup, 'gh', ['done'])).toMatchObject({
            git: { installed: true },
            gh: { installed: true },
        });
        expect(packages).toEqual(['Git.Git', 'GitHub.cli']);
    });

    test('does not start the GitHub CLI installer when Git fails to install', async () => {
        const machine = new Machine();
        machine.manager('brew');
        machine.set('install-fails');
        const { setup } = start(machine);

        await setup.install('gh');

        expect(await installIn(setup, 'gh', ['failed'])).toMatchObject({
            git: { installed: false },
            gh: { installed: false, maintenance: { state: 'failed' } },
        });
        expect(
            machine
                .read('installs.log')
                .trim()
                .split('\n')
                .map(line => line.split(' ').at(-1))
        ).toEqual(['git']);
    });

    test('has no installer where the daemon cannot give the person a terminal', async () => {
        const machine = new Machine();

        machine.manager('brew');

        const { setup } = start(machine, {}, false);

        expect((await setup.read()).gh.canInstall).toBeUndefined();
        await expect(setup.install('gh')).rejects.toMatchObject({ code: 'invalid' });
    });

    test('installs through the package manager of a Linux machine, as root or with sudo', async () => {
        const machine = new Machine();

        machine.manager('apt-get');
        machine.script(
            join(machine.bin, 'sudo'),
            '#!/bin/sh\necho "sudo $*" >> "${0%/*}/../state/sudo.log"\nexec "$@"\n'
        );

        const { setup } = start(machine, { platform: 'linux', root: false });

        expect((await setup.read()).gh.installCommand).toBe('sudo apt-get update && sudo apt-get install -y gh');

        await setup.install('gh');

        const done = await installIn(setup, 'gh', ['done']);

        expect(done.gh.installed).toBe(true);
        expect(machine.read('sudo.log')).toContain('sudo apt-get install -y gh');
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

        machine.install('git');
        machine.manager('brew');
        machine.set('hold');

        const { setup, announced } = start(machine);

        await setup.install('gh');
        await waitUntil(() => (machine.has('installs.log') ? true : undefined));
        setup.stop();

        const said = announced();

        machine.unset('hold');
        await new Promise(resolve => setTimeout(resolve, 300));

        // The installer was ended with the daemon: nothing is installed, and nothing is announced to clients that are gone.
        expect(existsSync(join(machine.bin, 'gh'))).toBe(false);
        expect(announced()).toBe(said);
    });
});

/** Waits until what the running install of `tool` printed last has `text` in it. */
async function waitForMessage(setup: GitHubSetupService, tool: 'git' | 'gh', text: string): Promise<GitHubSetup> {
    const deadline = Date.now() + 8000;

    for (;;) {
        const read = await setup.read();

        if (read[tool].maintenance?.message?.includes(text)) return read;

        if (Date.now() > deadline) throw new Error(`The install of ${tool} never said ${text}`);

        await new Promise(resolve => setTimeout(resolve, 20));
    }
}

withStandIns('GitHubSetupService sign-in', () => {
    async function signedOutMachine() {
        const machine = new Machine();

        machine.install('git', 'gh');

        const started = start(machine);

        // The state the page shows before the person presses Sign in: gh is there and nobody is signed in, which the daemon keeps for a few seconds.
        expect((await started.setup.read()).signIn?.status).toBe('signed-out');

        return started;
    }

    const session = async (setup: GitHubSetupService) => (await setup.read()).signInSession;

    test('runs gh auth login --web for github.com and hands on its link and one-time code', async () => {
        const { setup, machine } = await signedOutMachine();

        await setup.signIn();

        const waiting = await waitUntil(async () => {
            const current = await session(setup);

            return current?.code ? current : undefined;
        });

        expect(waiting).toMatchObject({
            step: 'waiting',
            code: 'ABCD-1234',
            url: 'https://github.com/login/device',
        });
        expect(machine.read('calls.log')).toContain('auth login --web --hostname github.com');
        // No other protocol or storage choice is made for the person.
        expect(machine.read('calls.log')).not.toContain('--git-protocol');
        expect(machine.read('calls.log')).not.toContain('--insecure-storage');
        // Nothing the daemon keeps or says carries a token: the session is the link and the code.
        expect(Object.keys(waiting!).sort()).toEqual(['code', 'startedAt', 'step', 'url']);

        await expect(setup.signIn()).rejects.toMatchObject({ code: 'conflict' });

        setup.cancelSignIn();

        const cancelled = await waitUntil(async () => {
            const current = await session(setup);

            return current?.step === 'cancelled' ? current : undefined;
        });

        expect(cancelled.message).toBe('Sign-in cancelled');
    });

    test('ends with the account shown at once: what was believed of the login is forgotten, and git is told to ask gh for the password', async () => {
        const { setup, machine, announced } = await signedOutMachine();

        await setup.signIn();
        await waitUntil(async () => ((await session(setup))?.code ? true : undefined));

        const before = announced();

        machine.set('approve');

        // Well inside the seconds the daemon keeps "not signed in" for: only a forgotten answer shows the account this soon.
        const read = await waitUntil(async () => {
            const current = await setup.read();

            return current.signIn?.status === 'signed-in' ? current : undefined;
        }, 3000);

        expect(read.signIn).toMatchObject({ status: 'signed-in', login: 'octo' });
        await waitUntil(async () => ((await session(setup))?.step === 'done' ? true : undefined));
        expect(announced()).toBeGreaterThan(before);
        // gh's own login does not set the credentials of git up without a terminal: the daemon does it, once, where nobody has.
        await waitUntil(() => (machine.has('helper') ? true : undefined));
        expect(machine.read('calls.log')).toContain('auth setup-git --hostname github.com');
    });

    test('leaves the git credentials of a person who has set a helper up, or who uses ssh, as they are', async () => {
        const mine = await signedOutMachine();

        mine.machine.set('helper', 'osxkeychain\n');
        await mine.setup.signIn();
        await waitUntil(async () => ((await session(mine.setup))?.code ? true : undefined));
        mine.machine.set('approve');
        await waitUntil(async () => ((await mine.setup.read()).signIn?.status === 'signed-in' ? true : undefined));
        await new Promise(resolve => setTimeout(resolve, 100));

        expect(mine.machine.read('calls.log')).not.toContain('setup-git');

        const ssh = await signedOutMachine();

        ssh.machine.set('protocol', 'ssh\n');
        await ssh.setup.signIn();
        await waitUntil(async () => ((await session(ssh.setup))?.code ? true : undefined));
        ssh.machine.set('approve');
        await waitUntil(async () => ((await ssh.setup.read()).signIn?.status === 'signed-in' ? true : undefined));
        await new Promise(resolve => setTimeout(resolve, 100));

        expect(ssh.machine.read('calls.log')).not.toContain('setup-git');
    });

    test("a sign-in gh ends badly is a failure with gh's last words, and the account stays as it was", async () => {
        const { setup, machine } = await signedOutMachine();

        await setup.signIn();
        await waitUntil(async () => ((await session(setup))?.code ? true : undefined));
        machine.set('refuse');

        const failed = await waitUntil(async () => {
            const current = await session(setup);

            return current?.step === 'failed' ? current : undefined;
        });

        expect(failed.message).toBe('authentication timed out');
        expect((await setup.read()).signIn?.status).toBe('signed-out');
    });

    test('refuses to sign in without gh', async () => {
        const { setup } = start(new Machine());

        await expect(setup.signIn()).rejects.toMatchObject({ code: 'invalid', message: 'GitHub CLI is not installed' });
    });
});

/** Polls `read` until it answers something. */
async function waitUntil<T>(read: () => Promise<T | undefined> | T | undefined, timeoutMs = 8000): Promise<T> {
    const deadline = Date.now() + timeoutMs;

    for (;;) {
        const value = await read();

        if (value) return value;

        if (Date.now() > deadline) throw new Error('Timed out');

        await new Promise(resolve => setTimeout(resolve, 20));
    }
}

withStandIns('GET /v1/github and its commands', () => {
    async function daemon(machine: Machine) {
        const pullRequests = new PullRequests({ env: machine.env, fallbackPaths: [] });
        let services: Harness['daemon']['services'] | undefined;
        const github = new GitHubSetupService({
            pullRequests,
            publish: {
                account: () => services!.gitPublish.account(),
                forgetAccount: () => services!.gitPublish.forgetAccount(),
            },
            operationRunner: machine.runner,
            announce: () => services && announceGitHubChanged(services.store),
            env: machine.env,
            platform: 'darwin',
            root: false,
            gitFallbackPaths: [],
            pollMs: 20,
        });
        const h = await startHarness({}, { pullRequests, github });

        harnesses.push(h);
        services = h.daemon.services;

        return h;
    }

    const json = async <T>(response: Response) => (await response.json()) as T;

    test('answers the state, starts an install and a sign-in, and refuses what cannot be done', async () => {
        const machine = new Machine();

        machine.install('git');
        machine.manager('brew');

        const h = await daemon(machine);
        const read = await json<GitHubSetup>(await h.fetch('/v1/github'));

        expect(read.git.installed).toBe(true);
        expect(read.gh).toMatchObject({ installed: false, canInstall: true, installCommand: 'brew install gh' });

        const bad = await h.fetch('/v1/github/install', { method: 'POST', body: JSON.stringify({ tool: 'node' }) });

        expect(bad.status).toBe(400);

        const noGh = await h.fetch('/v1/github/sign-in', { method: 'POST' });

        expect(noGh.status).toBe(400);
        expect((await json<{ error: { message: string } }>(noGh)).error.message).toBe('GitHub CLI is not installed');

        const started = await h.fetch('/v1/github/install', { method: 'POST', body: JSON.stringify({ tool: 'gh' }) });

        expect(started.status).toBe(200);
        expect(await json<{ ok: boolean }>(started)).toEqual({ ok: true });

        const installed = await waitUntil(async () => {
            const now = await json<GitHubSetup>(await h.fetch('/v1/github'));

            return now.gh.maintenance?.state === 'done' ? now : undefined;
        });

        expect(installed.gh.installed).toBe(true);

        const twice = await h.fetch('/v1/github/install', { method: 'POST', body: JSON.stringify({ tool: 'gh' }) });

        expect(twice.status).toBe(400);

        const signIn = await h.fetch('/v1/github/sign-in', { method: 'POST' });

        expect(signIn.status).toBe(200);

        const waiting = await waitUntil(async () => {
            const now = await json<GitHubSetup>(await h.fetch('/v1/github'));

            return now.signInSession?.code ? now : undefined;
        });

        expect(waiting.signInSession).toMatchObject({ step: 'waiting', code: 'ABCD-1234' });
        expect((await h.fetch('/v1/github/sign-in', { method: 'POST' })).status).toBe(409);

        const cancel = await h.fetch('/v1/github/sign-in/cancel', { method: 'POST' });

        expect(cancel.status).toBe(200);

        const ended = await waitUntil(async () => {
            const now = await json<GitHubSetup>(await h.fetch('/v1/github'));

            return now.signInSession?.step === 'cancelled' ? now : undefined;
        });

        expect(ended.signIn?.status).toBe('signed-out');
    });

    test('announces every change to the clients as github.changed', async () => {
        const machine = new Machine();

        machine.install('git');
        machine.manager('brew');

        const h = await daemon(machine);

        await h.fetch('/v1/github/install', { method: 'POST', body: JSON.stringify({ tool: 'gh' }) });
        await waitUntil(async () => {
            const now = await json<GitHubSetup>(await h.fetch('/v1/github'));

            return now.gh.maintenance?.state === 'done' ? now : undefined;
        });

        expect(h.events().filter(event => event.data.type === 'github.changed').length).toBeGreaterThan(0);
    });
});
