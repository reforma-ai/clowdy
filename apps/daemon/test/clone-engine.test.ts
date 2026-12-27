import { Database } from 'bun:sqlite';
import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { CommandError, conflict } from '../src/errors';
import { GitClone } from '../src/git/clone';
import { CloneExecutionError, prepareSshEnv, SSH_ACCEPT_NEW_COMMAND } from '../src/git/cloneEngine';
import { GitRemote } from '../src/git/remote';
import { WriteEnvironment } from '../src/git/writeEnv';
import { GitHubRepositoryModes } from '../src/github/repositoryModes';
import { ProvisionError, toProvisionError } from '../src/workspace-provisioning';
import { cleanTempDirs, git, makeRepo, REAL_GIT, tempDir } from './helpers';

import type { GitNetwork } from '../src/github/gitTransport';

afterAll(cleanTempDirs);

const withScripts = process.platform !== 'win32' ? describe : describe.skip;

function makeBareOrigin(): string {
    const work = makeRepo(tempDir('clone-engine-work'), 'work');
    const bare = join(tempDir('clone-engine-origin'), 'origin.git');
    git(tempDir('clone-engine-clone'), 'clone', '-q', '--bare', work, bare);
    return bare;
}

function makeFakeGitEnv(body: string, extra: Record<string, string> = {}) {
    const dir = tempDir('clone-engine-bin');
    const bin = join(dir, 'bin');
    const home = join(dir, 'home');
    const log = join(dir, 'calls.log');
    mkdirSync(bin, { recursive: true });
    mkdirSync(home, { recursive: true });
    writeFileSync(join(bin, 'git'), ['#!/bin/sh', `LOG='${log}'`, `REAL_GIT='${REAL_GIT}'`, body].join('\n'));
    chmodSync(join(bin, 'git'), 0o755);
    return { dir, bin, home, log, env: { HOME: home, PATH: `${bin}:${process.env.PATH}`, ...extra } };
}

function modesDb(): GitHubRepositoryModes {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    return new GitHubRepositoryModes(db);
}

describe('prepareSshEnv', () => {
    test.skipIf(process.platform === 'win32')(
        'creates ~/.ssh and sets StrictHostKeyChecking=accept-new when GIT_SSH_COMMAND is unset',
        async () => {
            const home = tempDir('ssh-home');
            const prepared = await prepareSshEnv({ HOME: home, PATH: '/usr/bin' });
            expect(prepared.GIT_SSH_COMMAND).toBe(SSH_ACCEPT_NEW_COMMAND);
            expect(prepared.GIT_TERMINAL_PROMPT).toBe('0');
            expect(prepared.GCM_INTERACTIVE).toBe('never');
            expect(existsSync(join(home, '.ssh'))).toBe(true);
            expect(statSync(join(home, '.ssh')).mode & 0o777).toBe(0o700);
        }
    );

    test('preserves caller custom GIT_SSH_COMMAND', async () => {
        const home = tempDir('ssh-custom');
        const prepared = await prepareSshEnv({
            HOME: home,
            GIT_SSH_COMMAND: 'ssh -i /custom/key',
        });
        expect(prepared.GIT_SSH_COMMAND).toBe('ssh -i /custom/key');
        expect(existsSync(join(home, '.ssh'))).toBe(false);
    });
});

withScripts('GitClone fallbacks', () => {
    const cloneEnv = (env: Record<string, string>) => new WriteEnvironment({ env: () => env, home: env.HOME });

    test('falls back to granted Clowdy GitHub App and records app mode on the repository', async () => {
        const bare = makeBareOrigin();
        const fake = makeFakeGitEnv(
            [
                'for dest; do :; done',
                'if [ "$1" = ls-remote ]; then printf \'%s\\n\' "$dest"; exit 0; fi',
                'printf \'%s\\n\' "$*" >> "$LOG"',
                'case " $* " in',
                `  *" https://github.com/acme/demo.git "*) exec env -u GIT_ALLOW_PROTOCOL "$REAL_GIT" clone --quiet "${bare}" "$dest" ;;`,
                'esac',
                'if [ "$1" = config ]; then exec "$REAL_GIT" "$@"; fi',
                'echo "git@github.com: Permission denied (publickey)." >&2',
                'exit 128',
            ].join('\n')
        );
        const modes = modesDb();
        let changed = 0;
        const appNetwork: GitNetwork = {
            run: (_target, _kind, env, fn) =>
                fn(['-c', 'http.extraHeader=x-test:1'], env, 'https://github.com/acme/demo.git'),
        };
        const gitClone = new GitClone({
            projectsDir: fake.dir,
            environment: cloneEnv(fake.env),
            fallbacks: {
                githubApp: {
                    checkRepository: async () => ({ state: 'granted', installationId: 1, repositoryId: 2 }),
                },
                appNetwork,
                modes,
                onModeChanged: () => {
                    changed++;
                },
            },
        });

        const dest = join(fake.dir, 'demo');
        const result = await gitClone.clone(
            { url: 'git@github.com:acme/demo.git', path: dest },
            () => undefined,
            new AbortController().signal
        );

        expect(existsSync(join(result, '.git'))).toBe(true);
        expect(git(result, 'config', '--get', 'remote.origin.url')).toBe('git@github.com:acme/demo.git');
        expect(modes.read('acme', 'demo')).toBe('app');
        expect(changed).toBe(1);
    });

    test('surfaces GitHubAccessDetails when Clowdy GitHub App needs repository grant and other fallbacks do not succeed', async () => {
        const fake = makeFakeGitEnv(
            [
                'for dest; do :; done',
                'if [ "$1" = ls-remote ]; then printf \'%s\\n\' "$dest"; exit 0; fi',
                'echo "git@github.com: Permission denied (publickey)." >&2',
                'exit 128',
            ].join('\n')
        );
        const gitClone = new GitClone({
            projectsDir: fake.dir,
            environment: cloneEnv(fake.env),
            fallbacks: {
                githubApp: {
                    checkRepository: async () => ({
                        state: 'grant_required',
                        installUrl: 'https://github.com/apps/clowdy-app/installations/new',
                    }),
                },
                appNetwork: { run: (_t, _k, env, fn) => fn([], env, 'https://github.com/acme/private.git') },
                modes: modesDb(),
            },
        });

        let caught: unknown;
        try {
            await gitClone.clone(
                { url: 'git@github.com:acme/private.git', path: join(fake.dir, 'private') },
                () => undefined,
                new AbortController().signal
            );
        } catch (error) {
            caught = error;
        }

        expect(caught).toBeInstanceOf(CommandError);
        expect((caught as CommandError).details).toEqual({
            github: 'grant_required',
            owner: 'acme',
            name: 'private',
            installUrl: 'https://github.com/apps/clowdy-app/installations/new',
        });
    });

    test('falls back to signed-in gh HTTPS credential helper and keeps HTTPS origin', async () => {
        const bare = makeBareOrigin();
        const fake = makeFakeGitEnv(
            [
                'for dest; do :; done',
                'if [ "$1" = ls-remote ]; then printf \'%s\\n\' "$dest"; exit 0; fi',
                'printf \'%s\\n\' "$*" >> "$LOG"',
                'case " $* " in',
                `  *" auth git-credential "*) exec env -u GIT_ALLOW_PROTOCOL "$REAL_GIT" clone --quiet "${bare}" "$dest" ;;`,
                'esac',
                'echo "git@github.com: Permission denied (publickey)." >&2',
                'exit 128',
            ].join('\n')
        );
        const fakeGh = join(fake.bin, 'gh');
        writeFileSync(fakeGh, '#!/bin/sh\nif [ "$1" = auth ] && [ "$2" = status ]; then exit 0; fi\nexit 1\n');
        chmodSync(fakeGh, 0o755);

        const gitClone = new GitClone({
            projectsDir: fake.dir,
            environment: cloneEnv(fake.env),
            fallbacks: {
                findGh: async () => fakeGh,
            },
        });

        const dest = join(fake.dir, 'gh-clone');
        const result = await gitClone.clone(
            { url: 'git@github.com:acme/repo.git', path: dest },
            () => undefined,
            new AbortController().signal
        );

        expect(readFileSync(fake.log, 'utf8')).toContain('auth git-credential');
        expect(readFileSync(fake.log, 'utf8')).toContain('-- https://github.com/acme/repo.git');
        expect(git(result, 'config', '--get', 'remote.origin.url')).not.toBe('git@github.com:acme/repo.git');
    });

    test('falls back to public HTTPS with SSH pushurl when repository is public', async () => {
        const bare = makeBareOrigin();
        const fake = makeFakeGitEnv(
            [
                'for dest; do :; done',
                'if [ "$1" = ls-remote ]; then printf \'%s\\n\' "$dest"; exit 0; fi',
                'case " $* " in',
                `  *" https://github.com/acme/pub.git "*) exec env -u GIT_ALLOW_PROTOCOL "$REAL_GIT" clone --quiet --config "remote.origin.pushurl=git@github.com:acme/pub.git" "${bare}" "$dest" ;;`,
                'esac',
                'echo "git@github.com: Permission denied (publickey)." >&2',
                'exit 128',
            ].join('\n')
        );
        const gitClone = new GitClone({
            projectsDir: fake.dir,
            environment: cloneEnv(fake.env),
            fallbacks: {
                isPublicGitHubRepository: async repo => repo.owner === 'acme' && repo.name === 'pub',
            },
        });

        const dest = join(fake.dir, 'pub');
        const result = await gitClone.clone(
            { url: 'git@github.com:acme/pub.git', path: dest },
            () => undefined,
            new AbortController().signal
        );

        expect(git(result, 'config', '--get', 'remote.origin.pushurl')).toBe('git@github.com:acme/pub.git');
    });

    test('never falls back on changed SSH host key and reports ssh_host_key_failed', async () => {
        const fake = makeFakeGitEnv(
            [
                'for dest; do :; done',
                'if [ "$1" = ls-remote ]; then printf \'%s\\n\' "$dest"; exit 0; fi',
                'echo "WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!" >&2',
                'echo "Host key verification failed." >&2',
                'exit 128',
            ].join('\n')
        );
        let checkedPublic = false;
        const gitClone = new GitClone({
            projectsDir: fake.dir,
            environment: cloneEnv(fake.env),
            fallbacks: {
                isPublicGitHubRepository: async () => {
                    checkedPublic = true;
                    return true;
                },
            },
        });

        let caught: unknown;
        try {
            await gitClone.clone(
                { url: 'git@github.com:acme/repo.git', path: join(fake.dir, 'repo') },
                () => undefined,
                new AbortController().signal
            );
        } catch (error) {
            caught = error;
        }

        expect(checkedPublic).toBe(false);
        expect(caught).toBeInstanceOf(CommandError);
        expect((caught as CommandError).details).toEqual({
            reason: 'ssh_host_key_failed',
            repository: { host: 'github.com', owner: 'acme', name: 'repo' },
        });
    });
});

describe('toProvisionError & GitRemote SSH env', () => {
    test('maps CloneExecutionError vs pre-flight transport conflicts cleanly into ProvisionError', () => {
        expect(
            toProvisionError(new CloneExecutionError('conflict', 'Missing git', { reason: 'git_not_installed' }))
        ).toEqual(new ProvisionError('git_failed', 'Install Git on this machine and try again'));

        expect(
            toProvisionError(new CloneExecutionError('conflict', 'Host key failed', { reason: 'ssh_host_key_failed' }))
        ).toMatchObject({ code: 'git_failed' });

        expect(
            toProvisionError(new CloneExecutionError('conflict', 'Permission denied', { reason: 'git_auth_failed' }))
        ).toMatchObject({ code: 'git_failed' });

        expect(toProvisionError(new CloneExecutionError('conflict', 'generic git exit'))).toEqual(
            new ProvisionError('git_failed', 'Git could not clone this repository on this machine')
        );

        expect(toProvisionError(conflict('URL rewrite refused'))).toEqual(
            new ProvisionError('conflict', 'URL rewrite refused')
        );
    });

    test.skipIf(process.platform === 'win32')(
        'GitRemote sets StrictHostKeyChecking=accept-new only when core.sshCommand and GIT_SSH_COMMAND are unset',
        async () => {
            const dir = tempDir('remote-ssh-env');
            const log = join(dir, 'ssh-cmd.log');
            const bin = join(dir, 'bin');
            mkdirSync(bin, { recursive: true });
            writeFileSync(
                join(bin, 'git'),
                [
                    '#!/bin/sh',
                    'for arg; do',
                    '  if [ "$arg" = fetch ]; then',
                    `    printf '%s\\n' "$GIT_SSH_COMMAND" >> '${log}'`,
                    '    exit 0',
                    '  fi',
                    'done',
                    `exec '${REAL_GIT}' "$@"`,
                ].join('\n'),
                { mode: 0o755 }
            );
            const repo = makeRepo(tempDir('remote-ssh-repo'), 'work');
            git(repo, 'remote', 'add', 'origin', 'git@example.com:acme/app.git');

            const env = { HOME: dir, PATH: `${bin}:${process.env.PATH}` };
            const remote = new GitRemote({
                store: new Database(':memory:') as never,
                environment: new WriteEnvironment({ env: () => env, home: dir }),
            });
            await remote.fetch({ folder: { id: 'f', path: repo }, path: repo });
            expect(readFileSync(log, 'utf8')).toContain(SSH_ACCEPT_NEW_COMMAND);
        }
    );
});
