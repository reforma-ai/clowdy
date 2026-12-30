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
import { GLAB_HELPER_ENV, gitLabCloneAccess } from '../src/gitlab/cloneAccess';
import { ProvisionError, toProvisionError } from '../src/workspace-provisioning';
import { cleanTempDirs, git, makeRepo, REAL_GIT, tempDir } from './helpers';

import type { GitNetwork } from '../src/github/gitTransport';
import type { GitLabCloneAccess } from '../src/gitlab/cloneAccess';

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
                // The files of a clone through the App are checked out by a second command.
                'case "$1" in config|rev-parse|checkout) exec "$REAL_GIT" "$@" ;; esac',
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

withScripts('GitClone fallbacks on GitLab', () => {
    const cloneEnv = (env: Record<string, string>) => new WriteEnvironment({ env: () => env, home: env.HOME });
    const SSH_REFUSED = ['echo "git@gitlab: Permission denied (publickey)." >&2', 'exit 128'];

    /** A git whose clones over `https` with `needs` among their arguments work; every call is logged. */
    const gitLabGit = (https: string, needs: string, options: { isPublic?: boolean } = {}) =>
        makeFakeGitEnv(
            [
                'for dest; do :; done',
                'if [ "$1" = ls-remote ]; then printf \'%s\\n\' "$dest"; exit 0; fi',
                'printf \'%s\\n\' "$*" >> "$LOG"',
                'case " $* " in',
                `  *" ls-remote --quiet -- ${https} HEAD "*) exit ${options.isPublic ? 0 : 128} ;;`,
                `  *"${needs}"*" -- ${https} "*) exec env -u GIT_ALLOW_PROTOCOL "$REAL_GIT" clone --quiet "${makeBareOrigin()}" "$dest" ;;`,
                'esac',
                ...SSH_REFUSED,
            ].join('\n')
        );
    const accessOf = (glab: string | undefined, hosts: string[], discovered: string[] = []) => {
        const asked: string[] = [];
        const known = [...hosts];
        const access = gitLabCloneAccess(
            {
                find: async () => glab,
                login: async () => (glab ? { signedIn: true, login: 'dev' } : { signedIn: false }),
            },
            {
                has: host => known.includes(host),
                refresh: async host => {
                    asked.push(host!);
                    known.push(...discovered);
                },
            }
        );
        return { access, asked };
    };
    const cloneWith = (fake: ReturnType<typeof makeFakeGitEnv>, url: string, access: GitLabCloneAccess) =>
        new GitClone({
            projectsDir: fake.dir,
            environment: cloneEnv(fake.env),
            fallbacks: { gitlab: access },
        }).clone({ url, path: join(fake.dir, 'clone') }, () => undefined, new AbortController().signal);

    test('clones a private repository from its SSH address through the signed-in glab, whose helper stays in the clone', async () => {
        const fake = gitLabGit('https://gitlab.com/acme/tools/app.git', 'auth git-credential');
        const { access } = accessOf('/opt/my tools/glab', ['gitlab.com']);

        const result = await cloneWith(fake, 'git@gitlab.com:acme/tools/app.git', access);

        expect(existsSync(join(result, '.git'))).toBe(true);
        const clone = readFileSync(fake.log, 'utf8').trim().split('\n').at(-1)!;
        expect(clone).toContain(
            '--config credential.https://gitlab.com.helper= --config credential.https://gitlab.com.helper=!env -u GITLAB_TOKEN '
        );
        expect(clone).toContain(" '/opt/my tools/glab' auth git-credential -- https://gitlab.com/");
    });

    test('clones over HTTPS through glab on a self-managed host that only glab knows', async () => {
        const fake = gitLabGit('https://git.acme.dev/team/app.git', 'credential.https://git.acme.dev.helper=!env');
        const { access, asked } = accessOf('/x/glab', ['gitlab.com'], ['git.acme.dev']);

        await cloneWith(fake, 'https://git.acme.dev/team/app.git', access);

        expect(asked).toEqual(['git.acme.dev']);
    });

    test('clones a public repository over HTTPS without a login, and still pushes to the SSH address', async () => {
        const address = 'git@gitlab.com:acme/pub.git';
        const fake = gitLabGit('https://gitlab.com/acme/pub.git', `remote.origin.pushurl=${address}`, {
            isPublic: true,
        });

        const result = await cloneWith(fake, address, accessOf(undefined, ['gitlab.com']).access);

        expect(existsSync(join(result, '.git'))).toBe(true);
    });

    test.each([
        ['a private repository without a login', 'git@gitlab.com:acme/app.git', 'gitlab.com', 2],
        ['a host that is not GitLab', 'git@bitbucket.org:acme/app.git', 'bitbucket.org', 1],
        // One more is the try over SSH, which a web address gets.
        ['an address over plain http', 'http://gitlab.com/acme/app.git', 'gitlab.com', 2],
        [
            'a web address with a port, which glab has no login for',
            'https://gitlab.com:8443/acme/app.git',
            'gitlab.com:8443',
            2,
        ],
    ])('names the repository when nothing worked: %s', async (_what, url, host, calls) => {
        const fake = gitLabGit('https://nowhere.example/x.git', 'never');
        const glab = url.startsWith('git@gitlab.com') ? undefined : '/x/glab';

        const caught = await cloneWith(fake, url, accessOf(glab, ['gitlab.com']).access).catch(error => error);

        expect((caught as CommandError).details).toEqual({
            reason: 'git_auth_failed',
            repository: { host, owner: 'acme', name: 'app' },
        });
        expect(readFileSync(fake.log, 'utf8').trim().split('\n')).toHaveLength(calls);
    });

    test('a helper kept in a clone does not hand glab a token of the environment', async () => {
        const run = Bun.spawnSync(
            ['sh', '-c', `${GLAB_HELPER_ENV} sh -c 'echo "[$GITLAB_TOKEN$OAUTH_TOKEN$GITLAB_HOST]"'`],
            {
                env: { ...process.env, GITLAB_TOKEN: 'a', OAUTH_TOKEN: 'b', GITLAB_HOST: 'c' },
            }
        );

        expect(run.stdout.toString()).toBe('[]\n');
    });

    test('a cancelled clone does not wait for a GitLab host that does not answer', async () => {
        const fake = gitLabGit('https://nowhere.example/x.git', 'never');
        const closing = new AbortController();
        const asked = Promise.withResolvers<void>();
        const access: GitLabCloneAccess = {
            isGitLab: () => {
                asked.resolve();
                return new Promise(() => undefined);
            },
            signedInGlab: async () => undefined,
        };
        const clone = new GitClone({
            projectsDir: fake.dir,
            environment: cloneEnv(fake.env),
            fallbacks: { gitlab: access },
        }).clone({ url: 'git@git.acme.dev:a/b.git', path: join(fake.dir, 'clone') }, () => undefined, closing.signal);

        await asked.promise;
        closing.abort();

        await expect(clone).rejects.toMatchObject({ code: 'unavailable' });
        expect(existsSync(join(fake.dir, 'clone'))).toBe(false);
    });
});

withScripts('GitClone fallback to SSH', () => {
    /** A git that has no password for the web, and gets `ssh` when the server knows the key. */
    const sshGit = (ssh: string) => {
        const origin = makeBareOrigin();
        return makeFakeGitEnv(
            [
                'for dest; do :; done',
                'printf \'%s\\n\' "$*" >> "$LOG"',
                'eval "WEB=\\${$(($# - 1))}"',
                'case " $* " in',
                `  *" ls-remote --quiet -- ${ssh} HEAD "*) exit 0 ;;`,
                `  *" -c url.${ssh}.insteadOf="*)`,
                `    exec env -u GIT_ALLOW_PROTOCOL "$REAL_GIT" clone --quiet --config "url.${origin}.insteadOf=$WEB" -- "$WEB" "$dest" ;;`,
                'esac',
                'echo "fatal: could not read Username for \'https://x\': terminal prompts disabled" >&2',
                'exit 128',
            ].join('\n')
        );
    };
    const cloneWith = (fake: ReturnType<typeof makeFakeGitEnv>, url: string) =>
        new GitClone({
            projectsDir: fake.dir,
            environment: new WriteEnvironment({ env: () => fake.env, home: fake.home }),
        }).clone({ url, path: join(fake.dir, 'clone') }, () => undefined, new AbortController().signal);

    test.each([
        [
            'https://dev:s3cret-token@bitbucket.org/acme/app',
            'git@ssh.bitbucket.org:acme/app.git',
            'https://bitbucket.org/acme/app.git',
        ],
        [
            'https://git.acme.dev:8443/team/tools/app.git',
            'git@git.acme.dev:team/tools/app.git',
            'https://git.acme.dev:8443/team/tools/app.git',
        ],
        [
            'https://dev.azure.com/acme/My%20Site/_git/app',
            'git@ssh.dev.azure.com:v3/acme/My%20Site/app',
            'https://dev.azure.com/acme/My%20Site/_git/app',
        ],
        [
            'https://dev.azure.com/acme/_git/app',
            'git@ssh.dev.azure.com:v3/acme/app/app',
            'https://dev.azure.com/acme/_git/app',
        ],
    ])(
        'clones %s with the SSH key and keeps its web address for origin, with no credential',
        async (url, ssh, origin) => {
            const fake = sshGit(ssh);

            const result = await cloneWith(fake, url);

            expect(git(result, 'config', '--local', '--get', 'remote.origin.url')).toBe(origin);
            expect(readFileSync(join(result, '.git', 'config'), 'utf8')).not.toContain('s3cret');
            expect(readFileSync(fake.log, 'utf8').trim().split('\n').at(-1)).toContain(
                `--config url.${ssh}.insteadOf=${origin} -- ${origin}`
            );
        }
    );

    test('says what git said of the web address when the server knows no key', async () => {
        const fake = sshGit('git@nowhere.example:x/y.git');

        await expect(cloneWith(fake, 'https://codeberg.org/acme/app.git')).rejects.toMatchObject({
            details: {
                reason: 'git_auth_failed',
                repository: { host: 'codeberg.org', owner: 'acme', name: 'app' },
            },
        });
    });

    test('says that the key of the server itself changed, which no key of the account helps with', async () => {
        const fake = makeFakeGitEnv(
            [
                'case " $* " in',
                '  *" ls-remote "*) echo "Host key verification failed." >&2; exit 128 ;;',
                'esac',
                'echo "fatal: could not read Username for \'https://x\': terminal prompts disabled" >&2',
                'exit 128',
            ].join('\n')
        );

        await expect(cloneWith(fake, 'https://codeberg.org/acme/app.git')).rejects.toMatchObject({
            details: { reason: 'ssh_host_key_failed', repository: { host: 'codeberg.org' } },
        });
    });

    test('does not try SSH for a repository on GitHub, which has its own sign-in', async () => {
        const fake = sshGit('git@github.com:acme/app.git');

        await expect(cloneWith(fake, 'https://github.com/acme/app.git')).rejects.toMatchObject({
            details: { reason: 'git_auth_failed' },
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
