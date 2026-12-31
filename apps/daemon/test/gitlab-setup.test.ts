import { Database } from 'bun:sqlite';
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { installPlan } from '../src/github/installers';
import { Glab } from '../src/gitlab/glab';
import { GitLabHosts } from '../src/gitlab/hosts';
import { GitLabSetupService } from '../src/gitlab/setup';
import { runProgram } from '../src/process/run';
import { cleanTempDirs, REAL_GIT, startHarness, tempDir } from './helpers';

import type { GitLabSetup, TerminalInfo } from '@clowdy/protocol';
import type { OperationRunner } from '../src/providers/maintenance';
import type { Harness } from './helpers';

afterAll(cleanTempDirs);

const posix = process.platform !== 'win32';
/** The stand-ins are POSIX shell scripts: on Windows these cases are skipped. */
const withStandIns = posix ? describe : describe.skip;

const harnesses: Harness[] = [];
const services: GitLabSetupService[] = [];

afterEach(async () => {
    for (const service of services.splice(0)) service.stop();
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

const CAT = ['/bin/cat', '/usr/bin/cat'].find(path => existsSync(path)) ?? '/bin/cat';
const SLEEP = ['/bin/sleep', '/usr/bin/sleep'].find(path => existsSync(path)) ?? '/bin/sleep';
const GIT = REAL_GIT;

/**
 * A `glab` that answers from files in `state/`: `login-<host>` holds the username signed in there, `protocol` glab's git protocol. Every call is logged with the GitLab
 * variables of its environment, so a test sees what reached it.
 */
const GLAB = `#!/bin/sh
state=\${0%/*}/../state
line=''
for arg in "$@"; do line="$line $arg"; done
echo "$line | token=\${GITLAB_TOKEN-unset} host=\${GITLAB_HOST-unset} oauth=\${OAUTH_TOKEN-unset} prompt=\${GLAB_NO_PROMPT-unset}" >> "$state/calls.log"
host=''
prev=''
for arg in "$@"; do
    if [ "$prev" = '--hostname' ] || [ "$prev" = '--host' ]; then host="$arg"; fi
    prev="$arg"
done
case "$1" in
    --version) echo 'glab 1.117.0 (44790937b)'; exit 0 ;;
    config)
        if [ -f "$state/protocol" ]; then ${CAT} "$state/protocol"; else echo ssh; fi
        exit 0 ;;
    api)
        if [ ! -f "$state/login-$host" ]; then echo '{"message":"401 Unauthorized"}'; echo 'glab: 401 Unauthorized (HTTP 401)' >&2; exit 1; fi
        printf '{"username":"%s"}' "$(${CAT} "$state/login-$host")"; exit 0 ;;
    auth)
        case "$*" in
            *--device*)
                echo '- Signing into gitlab.com'
                echo ''
                echo 'First copy your one-time code: QKBIQDWP'
                echo 'Then open this URL on any device to authorize: https://gitlab.com/oauth/device'
                while [ ! -f "$state/approve" ] && [ ! -f "$state/refuse" ]; do ${SLEEP} 0.05; done
                if [ -f "$state/refuse" ]; then echo 'access_denied' >&2; exit 1; fi
                echo octo > "$state/login-gitlab.com"; exit 0 ;;
            *)
                echo "Signing into $host"
                while [ -f "$state/terminal-wait" ]; do ${SLEEP} 0.05; done
                if [ -f "$state/terminal-refuse" ]; then echo 'Invalid token' >&2; exit 1; fi
                echo maria > "$state/login-$host"; exit 0 ;;
        esac ;;
esac
exit 2
`;

/** A package manager that puts the stock `glab` on the machine. */
const BREW = `#!/bin/sh
echo "==> Installing $2"
${CAT} "\${0%/*}/../state/stock-glab" > "\${0%/*}/glab"
/bin/chmod 755 "\${0%/*}/glab"
`;

/** Asks `check` until it gives something, or fails after a few seconds. */
async function until<T>(check: () => Promise<T | undefined | false> | T | undefined | false, what: string): Promise<T> {
    const deadline = Date.now() + 5000;

    while (Date.now() < deadline) {
        const found = await check();

        if (found) return found;
        await Bun.sleep(20);
    }

    throw new Error(`Timed out waiting for ${what}`);
}

class Machine {
    readonly root = tempDir('gitlab-setup');
    readonly bin = join(this.root, 'bin');
    readonly state = join(this.root, 'state');
    readonly db = new Database(':memory:');

    constructor() {
        mkdirSync(this.bin);
        mkdirSync(this.state);
        writeFileSync(join(this.state, 'stock-glab'), GLAB);
        symlinkSync(GIT, join(this.bin, 'git'));
        this.db.run('CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    }

    script(name: string, text: string): void {
        writeFileSync(join(this.bin, name), text);
        chmodSync(join(this.bin, name), 0o755);
    }

    installGlab(): void {
        this.script('glab', GLAB);
    }

    set(name: string, text = ''): void {
        writeFileSync(join(this.state, name), text);
    }

    calls(): string[] {
        const path = join(this.state, 'calls.log');

        return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n') : [];
    }

    /** The daemon's environment: GitLab variables that must never reach `glab`. */
    env = (): Record<string, string> => ({
        PATH: this.bin,
        HOME: this.root,
        GITLAB_TOKEN: 'leaked-token',
        GITLAB_HOST: 'evil.example.com',
        OAUTH_TOKEN: 'leaked-oauth',
    });

    gitConfig(key: string): string[] {
        const path = join(this.root, '.gitconfig');

        if (!existsSync(path)) return [];

        const run = Bun.spawnSync([GIT, 'config', '--file', path, '--get-all', key]);

        return run.stdout.toString().split('\n').slice(0, -1);
    }

    runner: OperationRunner = async (command, signal, onStart) => {
        onStart({
            id: 'term-1',
            projectId: 'p',
            folderId: 'f',
            cwd: command.cwd,
            shell: 'sh',
            cols: 80,
            rows: 24,
            state: 'running',
            createdAt: 0,
        } satisfies TerminalInfo);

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

function start(machine = new Machine()) {
    const glab = new Glab({ env: machine.env, fallbackPaths: [] });
    const hosts = new GitLabHosts(machine.db);
    const setup = new GitLabSetupService({
        glab,
        hosts,
        operationRunner: machine.runner,
        announce: () => {},
        env: machine.env,
        platform: 'darwin',
        root: false,
    });

    services.push(setup);

    return { machine, glab, hosts, setup };
}

describe('GitLabHosts', () => {
    test('keeps the hostname of what the user typed, and GitLab.com first', () => {
        const { hosts, machine } = start();

        expect(hosts.add('https://GitLab.Example.com:8443/group/sub/project')).toBe('gitlab.example.com');
        expect(hosts.add('code.example.org')).toBe('code.example.org');
        expect(new GitLabHosts(machine.db).all()).toEqual(['gitlab.com', 'gitlab.example.com', 'code.example.org']);
    });

    test.each([
        ['gitlab.com', 'GitLab.com is already added'],
        ['github.com', 'This hostname is GitHub'],
        ['user@gitlab.example.com', 'Enter the hostname of a GitLab instance'],
        ['not a host', 'Enter the hostname of a GitLab instance'],
        ['localhost', 'Enter the hostname of a GitLab instance'],
    ])('refuses %s', (text, message) => {
        const { hosts } = start();

        expect(() => hosts.add(text)).toThrow(message);
        expect(hosts.all()).toEqual(['gitlab.com']);
    });

    test('matches a repository by hostname, whatever its web port, and removes a host', () => {
        const { hosts } = start();

        hosts.add('gitlab.example.com');

        expect([
            hosts.holds({ host: 'gitlab.example.com:8443' }),
            hosts.holds({ host: 'gitlab.com' }),
            hosts.holds({ host: 'git.example.com' }),
        ]).toEqual([true, true, false]);

        hosts.remove('gitlab.example.com');

        expect(hosts.holds({ host: 'gitlab.example.com' })).toBe(false);
        expect(() => hosts.remove('gitlab.com')).toThrow('GitLab.com cannot be removed');
    });
});

describe('installPlan for glab', () => {
    test.each([
        ['darwin', ['brew'], 'brew install glab'],
        [
            'win32',
            ['winget'],
            'winget install --id glab.glab --exact --source winget --accept-package-agreements --accept-source-agreements',
        ],
        ['linux', ['pacman', 'sudo'], 'sudo pacman -S --needed --noconfirm glab'],
    ] as const)('on %s', (platform, programs, command) => {
        const plan = installPlan('glab', {
            platform,
            root: false,
            which: name => ((programs as readonly string[]).includes(name) ? `/usr/bin/${name}` : undefined),
        });

        expect(plan?.command).toBe(command);
    });
});

withStandIns('GitLabSetupService', () => {
    test('without glab: an installer is offered and no host has a sign-in', async () => {
        const { machine, setup } = start();

        machine.script('brew', BREW);

        expect(await setup.read()).toEqual({
            glab: {
                id: 'glab',
                name: 'GitLab CLI',
                installed: false,
                canInstall: true,
                installCommand: 'brew install glab',
                installGuide: 'https://gitlab.com/gitlab-org/cli#installation',
            },
            hosts: [{ host: 'gitlab.com', builtIn: true, signInMethod: 'device' }],
        } satisfies GitLabSetup);
    });

    test('reads who glab is signed in as on each host, without the GitLab variables of the daemon', async () => {
        const { machine, setup, hosts } = start();

        machine.installGlab();
        machine.set('login-gitlab.com', 'octo');
        hosts.add('gitlab.example.com');

        const read = await setup.read();

        expect(read.hosts.map(host => [host.host, host.signIn?.status, host.signIn?.login])).toEqual([
            ['gitlab.com', 'signed-in', 'octo'],
            ['gitlab.example.com', 'signed-out', undefined],
        ]);
        // The hosts are read at the same time: the order of the calls is not the point.
        expect(
            machine
                .calls()
                .filter(call => call.includes(' api '))
                .sort()
        ).toEqual([
            ' api --hostname gitlab.com user | token=unset host=unset oauth=unset prompt=true',
            ' api --hostname gitlab.example.com user | token=unset host=unset oauth=unset prompt=true',
        ]);
    });

    test('installs glab in a terminal and finds it after', async () => {
        const { machine, setup } = start();

        machine.script('brew', BREW);
        await setup.install();

        const done = await until(async () => {
            const read = await setup.read();

            return read.glab.maintenance?.state === 'done' ? read : undefined;
        }, 'the install');

        expect([done.glab.installed, done.glab.version, done.glab.maintenance?.message]).toEqual([
            true,
            '1.117.0',
            'Installed 1.117.0',
        ]);
    });

    test('signs in to GitLab.com with a device code and sets the https credential helper', async () => {
        const { machine, setup } = start();

        machine.installGlab();
        machine.set('protocol', 'https');
        await setup.signIn('gitlab.com');

        const waiting = await until(async () => {
            const read = await setup.read();

            return read.signInSession?.code ? read.signInSession : undefined;
        }, 'the code');

        expect([waiting.host, waiting.code, waiting.url]).toEqual([
            'gitlab.com',
            'QKBIQDWP',
            'https://gitlab.com/oauth/device',
        ]);

        machine.set('approve');

        const signedIn = await until(async () => {
            const read = await setup.read();

            return read.hosts[0]?.signIn?.status === 'signed-in' ? read.hosts[0] : undefined;
        }, 'the sign-in');

        expect(signedIn.signIn?.login).toBe('octo');
        await until(() => machine.gitConfig('credential.https://gitlab.com.helper').length > 0, 'the helper');
        expect(machine.gitConfig('credential.https://gitlab.com.helper')).toEqual([
            '',
            `!${join(machine.bin, 'glab')} auth git-credential`,
        ]);
    });

    test('signs in to a self-managed host with glab auth login in a terminal that may ask questions', async () => {
        const { machine, setup, hosts } = start();

        machine.installGlab();
        hosts.add('gitlab.example.com');
        await setup.signIn('gitlab.example.com');

        const done = await until(async () => {
            const read = await setup.read();

            return read.terminalSignIn?.maintenance.state === 'done' ? read : undefined;
        }, 'the terminal sign-in');

        expect([
            done.terminalSignIn?.host,
            done.terminalSignIn?.maintenance.message,
            done.hosts[1]?.signIn?.login,
        ]).toEqual(['gitlab.example.com', 'Signed in as @maria', 'maria']);
        expect(machine.calls()).toContain(
            ' auth login --hostname gitlab.example.com | token=unset host=unset oauth=unset prompt=unset'
        );
        // glab uses ssh here: git's helpers are left alone.
        expect(machine.gitConfig('credential.https://gitlab.example.com.helper')).toEqual([]);
    });

    test('a terminal sign-in glab refuses is a failure, and the host stays signed out', async () => {
        const { machine, setup, hosts } = start();

        machine.installGlab();
        machine.set('terminal-refuse');
        hosts.add('gitlab.example.com');
        await setup.signIn('gitlab.example.com');

        const failed = await until(async () => {
            const read = await setup.read();

            return read.terminalSignIn?.maintenance.state === 'failed' ? read : undefined;
        }, 'the failure');

        expect([failed.terminalSignIn?.maintenance.state, failed.hosts[1]?.signIn?.status]).toEqual([
            'failed',
            'signed-out',
        ]);
    });

    test('a terminal sign-in the user cancels says so, not that it took too long', async () => {
        const { machine, setup, hosts } = start();
        const maintenance = async () => (await setup.read()).terminalSignIn?.maintenance;

        machine.installGlab();
        machine.set('terminal-wait');
        hosts.add('gitlab.example.com');
        await setup.signIn('gitlab.example.com');
        await until(async () => ((await maintenance())?.terminal ? true : undefined), 'the terminal');
        setup.cancelSignIn();

        const ended = await until(async () => {
            const read = await maintenance();

            return read?.state === 'failed' ? read : undefined;
        }, 'the end');

        expect(ended.message).toBe('The sign-in was cancelled');
    });

    test('refuses to sign in to a host the user did not add, and without glab', async () => {
        const { machine, setup } = start();

        await expect(setup.signIn('gitlab.com')).rejects.toThrow('GitLab CLI is not installed');

        machine.installGlab();

        await expect(setup.signIn('gitlab.example.com')).rejects.toThrow('Add this GitLab host first');
        expect(machine.calls().filter(call => call.includes('example'))).toEqual([]);
    });
});

withStandIns('GitLab setup routes', () => {
    test('read, add and remove a host, and refuse a sign-in to an unknown host', async () => {
        const machine = new Machine();

        machine.installGlab();

        const h = await startHarness({}, { glab: new Glab({ env: machine.env, fallbackPaths: [] }) });

        harnesses.push(h);

        const added = await h.fetch('/v1/gitlab/hosts', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ host: 'https://gitlab.example.com/group' }),
        });
        const refused = await h.fetch('/v1/gitlab/sign-in', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ host: 'other.example.com' }),
        });
        const removed = await h.fetch('/v1/gitlab/hosts?host=gitlab.example.com', { method: 'DELETE' });

        expect([
            added.status,
            ((await added.json()) as GitLabSetup).hosts.map(host => host.host),
            refused.status,
            ((await removed.json()) as GitLabSetup).hosts.map(host => host.host),
        ]).toEqual([200, ['gitlab.com', 'gitlab.example.com'], 400, ['gitlab.com']]);
    });

    test('read returns signed-in custom hosts even when discovery and another host time out', async () => {
        const machine = new Machine();
        machine.set('login-git.flexbe.net', 'max');
        machine.script(
            'glab',
            `#!/bin/sh
host=''
prev=''
for arg in "$@"; do
    if [ "$prev" = '--hostname' ] || [ "$prev" = '--host' ]; then host="$arg"; fi
    prev="$arg"
done
case "$1" in
    --version) echo 'glab 1.117.0 (test)'; exit 0 ;;
    auth) ${SLEEP} 2; exit 1 ;;
    api)
        if [ "$host" = 'gitlab.com' ]; then ${SLEEP} 2; exit 1; fi
        printf '{"username":"%s"}' "$(${CAT} "\${0%/*}/../state/login-$host")"; exit 0 ;;
esac
exit 2
`
        );

        const glab = new Glab({
            env: machine.env,
            fallbackPaths: [],
            authStatusTimeoutMs: 120,
            loginTimeoutMs: 120,
        });
        const hosts = new GitLabHosts(machine.db, glab);
        hosts.add('git.flexbe.net');
        const setup = new GitLabSetupService({ glab, hosts, announce: () => {} });
        services.push(setup);

        const read = await setup.read();
        expect(read.glab.installed).toBe(true);
        expect(read.hosts).toEqual([
            {
                host: 'gitlab.com',
                builtIn: true,
                signIn: {
                    status: 'unknown',
                    checkedAt: expect.any(Number),
                    detail: "GitLab CLI didn't answer in time",
                },
                signInMethod: 'device',
            },
            {
                host: 'git.flexbe.net',
                signIn: { status: 'signed-in', login: 'max', checkedAt: expect.any(Number) },
                signInMethod: 'terminal',
            },
        ]);
    });
});
