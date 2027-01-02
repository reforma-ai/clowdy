import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { conflict, unavailable } from '../errors';
import { isGitHubComRemote, parseRemote } from '../git/githubRemote';
import { resolveGitDirsFast } from '../git/privateIndex';
import { TtlCache } from '../lib/cache';
import { runProgram } from '../process/run';
import { gitHubAccessError } from './access';
import { GitHubAppError } from './appAuth';

import type { GitHubTokens } from './access';
import type { RepositoryModes } from './repositoryModes';

type Env = Record<string, string>;

/** The scheme of the route's address (`https`; `http` only for a test server), the one protocol a transported run allows. */
const protocolOf = (route: { url: string }): string => new URL(route.url).protocol.slice(0, -1);

/** How long the reads of a remote's addresses may take: local config reads, no network. */
const READ_TIMEOUT_MS = 10_000;

/** The server every GitHub.com repository is reached at by this transport, and the only one its credential is given for. */
const GITHUB = 'https://github.com';

/** The names GitHub allows: the same shapes `GitHubAppAuth` checks before it grants anything. */
const OWNER = /^[a-z\d](?:[a-z\d-]{0,38})$/i;
const NAME = /^[a-z\d_.-]{1,100}$/i;

/**
 * Variables of the daemon's environment that would widen, redirect or reveal a transported run: config injected through the environment (applied with the
 * command line's precedence), programs git asks for a password, protocol permissions, and traces that print request headers.
 */
const DROPPED =
    /^(?:GIT_CONFIG|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+|GIT_CONFIG_PARAMETERS|GIT_ASKPASS|SSH_ASKPASS(?:_REQUIRE)?|GIT_ALLOW_PROTOCOL|GIT_PROTOCOL_FROM_USER|GIT_TRACE.*|GIT_CURL_VERBOSE|GIT_REDACT_COOKIES|GIT_SSL_NO_VERIFY|GIT_SSH.*)$/i;

/** What a network command is for: a read (fetch, ls-remote, clone) or a write (push). Hooks of the repository run only for writes, once the credential is gone (`hookScript`). */
export type GitNetworkKind = 'read' | 'write';

/** Where a network command goes: a remote of the repository in `cwd`, by name, or an address a clone is given (run in `cwd`, which need not be a repository). */
export type GitNetworkTarget =
    | {
          cwd: string;
          remote: string;
          /** The branch on the server that a write changes, without `refs/heads/`. */
          branch?: string;
      }
    | { cwd: string; address: string };

/**
 * Runs one Git network command. `git` gets the arguments to put before the subcommand (`-c` pairs), the environment to run with, and `remote`: what the
 * command must name as its remote (where it would say `origin`) or, for a clone, as its address. For a remote that is not GitHub.com, that is the remote's
 * own name (or the address as given) and nothing else changes. For a GitHub.com one it is a remote that exists only on this command line (see
 * `GitHubGitTransport`). It runs git once, and its result is returned.
 */
export interface GitNetwork {
    run<T>(
        target: GitNetworkTarget,
        kind: GitNetworkKind,
        env: Env,
        git: (config: string[], env: Env, remote: string) => Promise<T>
    ): Promise<T>;
}

/** Whether `remote` (as `GitNetwork.run` gave it) is a stand-in for the target's remote, which `push -u` must not record as an upstream. */
export const isStandIn = (remote: string): boolean => remote.startsWith(STAND_IN_PREFIX);

/** The prefix of the per-operation remote of a GitHub.com operation; the rest is random, so no configuration file can name it ahead. */
const STAND_IN_PREFIX = 'clowdy-github-';

/** The repository a GitHub.com route is for, and the one address git is sent to. */
export interface GitHubRoute {
    owner: string;
    name: string;
    /** `https://github.com/<owner>/<name>.git` */
    url: string;
}

/** A shell word in single quotes, for the one shell command git runs as the credential helper. */
const quoted = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/**
 * The credential helper of one operation: a POSIX `sh` script (Git for Windows ships `sh` for helpers too) that answers only `get`, only for exactly
 * `protocol=https`, `host=github.com` and the operation's repository path, and only once: it claims the credential file by renaming it, so a second
 * ask (a hook calling `git credential fill` after git authenticated) finds nothing. Every other answer is empty, which makes git fail.
 */
function helperScript(credential: string, url: URL): string {
    const claimed = `${credential}.claimed`;

    return [
        '#!/bin/sh',
        'test "$1" = get || exit 0',
        'protocol= host= path= bad=',
        'while IFS= read -r line; do',
        '    case "$line" in',
        "        '') break ;;",
        `        ${quoted(`protocol=${url.protocol.slice(0, -1)}`)}) protocol=1 ;;`,
        `        ${quoted(`host=${url.host}`)}) host=1 ;;`,
        `        ${quoted(`path=${url.pathname.slice(1)}`)}) path=1 ;;`,
        '        protocol=*|host=*|path=*|url=*) bad=1 ;;',
        '    esac',
        'done',
        'test -n "$protocol" && test -n "$host" && test -n "$path" && test -z "$bad" || exit 0',
        `mv -f ${quoted(credential)} ${quoted(claimed)} 2>/dev/null || exit 0`,
        `cat ${quoted(claimed)}`,
        `rm -f ${quoted(claimed)}`,
        '',
    ].join('\n');
}

/** The hooks a push runs: before it sends, and when it moves the tracking branch. */
const PUSH_HOOKS = ['pre-push', 'reference-transaction'];

/**
 * The daemon's hook in front of the repository's own: it removes the credential, whether git claimed it or not, and only then becomes the real one, with the
 * same arguments, input and exit code. The real one gets its git back: without the settings of the transport, which are for this one push, and with the
 * name of the remote it knows. One that is missing or cannot be run is passed over, as git does.
 */
function hookScript(name: string, real: string, credential: string, remote: string, env: Env): string {
    const secrets = `${quoted(credential)} ${quoted(`${credential}.claimed`)}`;
    const restored = ['GIT_CONFIG_PARAMETERS', 'GIT_ALLOW_PROTOCOL'].map(key =>
        env[key] === undefined ? `unset ${key}` : `export ${key}=${quoted(env[key])}`
    );

    return [
        '#!/bin/sh',
        `rm -f ${secrets}`,
        `for secret in ${secrets}; do [ ! -e "$secret" ] || exit 1; done`,
        'unset secret',
        ...restored,
        `hook=${quoted(real)}`,
        // Git for Windows takes a program of that name too.
        '[ -x "$hook" ] || hook="$hook.exe"',
        '[ -f "$hook" ] && [ -x "$hook" ] || exit 0',
        ...(name === 'pre-push' ? ['shift', `set -- ${quoted(remote)} "$@"`] : []),
        'exec "$hook" "$@"',
        '',
    ].join('\n');
}

/**
 * The `-c` pairs of a transported run, before the subcommand. The destination is bound to the verified repository: the command names a remote that exists
 * only here (`remote.<standIn>.url` is the repository's HTTPS address, its fetch refspec fixed to the target remote's tracking refs), so nothing in the
 * person's configuration or the repository's (`remote.origin.*`, a `pushurl`, a `pushDefault`) decides where git goes, and a change to it after the route
 * was chosen changes nothing. That address is pinned against `insteadOf` and `pushInsteadOf` by rewriting it to itself: the full address is the longest
 * prefix any rule can have, and a rule of the same length in a config file (which would win) is refused before git runs (`#unsupported`).
 *
 * Git can use nothing but the operation's one-time credential: every credential helper and extra header is cleared at each level a URL-specific setting
 * could match (the generic key, the host, the repository's full address), redirects are not followed, TLS is verified, and only HTTPS is allowed. It is asked
 * for before the first request (`http.proactiveAuth`, git 2.46 and later), so a sign-in for the server in `~/.netrc` is not used in its place.
 *
 * No program of the repository or of the person runs while the credential is there. That git asked for it, and so claimed it, cannot be relied on: a public
 * repository is read without one, and git signs in from `~/.netrc` without asking. So a read runs no hooks (`core.hooksPath` is an empty folder), and a write
 * runs them through `hookScript`, which removes the credential first. The other programs a repository can have git run in a fetch (the file
 * monitor, the lister of alternates, the maintenance after it with its own hooks) are off for the same reason: an agent can write that configuration.
 */
function configOf(route: GitHubRoute, standIn: string, tracking: string, helper: string, hooks: string) {
    const server = new URL(route.url);
    const levels = ['', `${server.origin}/.`, `${route.url}.`];
    const pairs: string[] = [];
    const set = (key: string, value: string) => pairs.push('-c', `${key}=${value}`);

    set(`url.${route.url}.insteadOf`, route.url);
    set(`url.${route.url}.pushInsteadOf`, route.url);

    if (standIn !== '') {
        set(`remote.${standIn}.url`, route.url);
        set(`remote.${standIn}.fetch`, `+refs/heads/*:refs/remotes/${tracking}/*`);
    }

    for (const level of levels) {
        const http = level === '' ? 'http.' : `http.${level}`;
        const credential = level === '' ? 'credential.' : `credential.${level}`;
        set(`${credential}helper`, '');
        set(`${credential}helper`, `!sh ${quoted(helper)}`);
        set(`${credential}useHttpPath`, 'true');
        set(`${http}extraHeader`, '');
        set(`${http}followRedirects`, 'false');
        set(`${http}sslVerify`, 'true');
        set(`${http}proactiveAuth`, 'basic');
    }

    set('core.askPass', '');
    set('credential.interactive', 'false');
    set('protocol.allow', 'never');
    set(`protocol.${server.protocol.slice(0, -1)}.allow`, 'always');
    set('core.fsmonitor', 'false');
    set('core.alternateRefsCommand', 'true');
    set('maintenance.auto', 'false');
    set('gc.auto', '0');
    // A signed push runs the signing program, and a submodule's push its own hooks.
    set('push.gpgSign', 'false');
    set('push.recurseSubmodules', 'no');
    set('fetch.recurseSubmodules', 'false');
    set('submodule.recurse', 'false');
    set('core.hooksPath', hooks);

    return pairs;
}

/** The environment of a transported run: the given one without what `DROPPED` names, with no prompt and only HTTPS allowed (which outranks any config). */
function transportedEnv(env: Env, protocol: string): Env {
    const result: Env = {};

    for (const [key, value] of Object.entries(env)) if (!DROPPED.test(key)) result[key] = value;

    return { ...result, GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: protocol, GCM_INTERACTIVE: 'never' };
}

export interface GitHubGitTransportOptions {
    modes?: RepositoryModes;
    team?: boolean;
    tokens: GitHubTokens;
    /** A daemon-owned folder for the per-operation credential files; made private (0700) on first use. Never inside a repository. */
    directory: string;
    /** The time limit of the address reads. */
    readTimeoutMs?: number;
    /** Tests only: the server standing in for `https://github.com` (a local smart-HTTP server). Remotes are still recognized by their GitHub.com address. */
    server?: string;
}

/** The credential folders that were cleared of what an earlier daemon left. */
const cleared = new Set<string>();

/** How long the address of a remote is kept for the reads that only ask where it goes. */
const ROUTE_KEEP_MS = 15_000;

/**
 * The transport of the daemon's built-in Git network commands (fetch, pull, push, clone, the merge's push, the branch deletion on `origin`).
 *
 * A remote whose effective addresses (after the person's `insteadOf`) name no GitHub.com repository runs exactly as before: the person's git, configuration
 * and credentials. A remote that names one runs over HTTPS with the Clowdy GitHub App's token for that repository and nothing else:
 *
 * - Every address of the remote (fetch and push, as configured and as rewritten) must be the same GitHub.com repository; a remote that mixes GitHub with
 *   another host or another repository is refused (`conflict`), so the token cannot be sent where the remote's identity does not hold.
 * - The token comes from `GitHubTokens.withRepositoryToken`, which checks the grant of that repository on each operation. No connection, no grant, or GitHub
 *   not answering is an error with `GitHubAccessDetails`: there is no fallback to `gh`, an SSH key, a keychain or any other credential of the machine.
 * - The token reaches git through a one-time credential helper in a private folder of the daemon, removed when the command ends. It is never in an argument,
 *   a URL, a config file, the repository, the environment, a log or an error.
 * - Git is not run against the remote by its name: it gets a stand-in remote defined only on its command line, whose one address is the verified
 *   `https://github.com/<owner>/<name>.git` (`configOf`). A clone is given that address and `origin` is set back to the address the person gave after it.
 *   A configuration the binding cannot hold against (an `insteadOf` rule for exactly that address) is refused, not worked around.
 */
export class GitHubGitTransport implements GitNetwork {
    readonly #modes?: RepositoryModes;
    readonly #team: boolean;
    readonly #tokens: GitHubTokens;
    readonly #directory: string;
    readonly #readTimeoutMs: number;
    readonly #server: string;
    readonly #routeCache = new TtlCache<GitHubRoute | undefined>({ limit: 256 });
    #prepared?: Promise<void>;

    constructor({
        modes,
        team = false,
        tokens,
        directory,
        readTimeoutMs = READ_TIMEOUT_MS,
        server = GITHUB,
    }: GitHubGitTransportOptions) {
        this.#modes = modes;
        this.#team = team;
        this.#tokens = tokens;
        this.#directory = directory;
        this.#readTimeoutMs = readTimeoutMs;
        this.#server = new URL(server).origin;
    }

    /**
     * The GitHub.com repository a target goes to, or nothing when it goes elsewhere, judged as a run judges it (no token, no network): `conflict` for a remote
     * that mixes it with other addresses or a configuration the binding cannot hold against.
     * Where a remote goes is kept for a few seconds, since every read of a pull request asks and each answer costs two or three gits. What the configuration may not hold is judged
     * at every call: the repository's mode can change meanwhile. A run (`run`) takes nothing from here.
     */
    async route(target: GitNetworkTarget, env: Env, validateAppBinding = true): Promise<GitHubRoute | undefined> {
        const cacheKey = await this.#routeCacheKey(target, env);
        const route =
            cacheKey === undefined
                ? await this.#resolve(target, env)
                : await this.#routeCache.get(cacheKey, async () => ({
                      value: await this.#resolve(target, env),
                      keepMs: ROUTE_KEEP_MS,
                  }));

        if (route && validateAppBinding && this.#modes?.read(route.owner, route.name) === 'app')
            await this.#unsupported(target.cwd, route, transportedEnv(env, protocolOf(route)));

        return route;
    }

    /** What the kept route depends on: the place, the remote and the repository's own configuration files. Nothing for an environment that brings a configuration of its own. */
    async #routeCacheKey(target: GitNetworkTarget, env: Env): Promise<string | undefined> {
        if (!('remote' in target)) return undefined;
        if (
            env.GIT_CONFIG_GLOBAL ||
            env.GIT_CONFIG_SYSTEM ||
            env.GIT_CONFIG_PARAMETERS ||
            env.GIT_CONFIG_COUNT ||
            env.GIT_DIR
        ) {
            return undefined;
        }
        const dirs = await resolveGitDirsFast(target.cwd);
        if (!dirs) return undefined;
        const configStat = async (path: string) => {
            try {
                const st = await stat(path, { bigint: true });
                return `${st.size}:${st.mtimeNs}`;
            } catch {
                return '';
            }
        };
        const [commonTag, gitTag] = await Promise.all([
            configStat(join(dirs.commonDir, 'config')),
            dirs.gitDir === dirs.commonDir ? '' : configStat(join(dirs.gitDir, 'config')),
        ]);
        return `${target.cwd}\0${target.remote}\0${commonTag}\0${gitTag}`;
    }

    async run<T>(
        target: GitNetworkTarget,
        kind: GitNetworkKind,
        env: Env,
        git: (config: string[], env: Env, remote: string) => Promise<T>
    ): Promise<T> {
        const route = await this.#resolve(target, env);

        if (!route || (this.#modes?.read(route.owner, route.name) ?? 'native') === 'native')
            return git([], env, 'address' in target ? target.address : target.remote);

        const scoped = this.#team ? teamGitEnv(env) : transportedEnv(env, protocolOf(route));
        await this.#prepare();
        // A clone names the address itself; any other command names a stand-in remote that no file can define ahead (its name is random).
        const standIn = 'address' in target ? '' : `${STAND_IN_PREFIX}${randomUUID()}`;
        const tracking = 'address' in target ? '' : target.remote;
        const remote = standIn === '' ? route.url : standIn;

        await this.#unsupported(target.cwd, route, scoped);
        const configured = await this.#configuredHooks(target.cwd, scoped, kind);
        const ownHooks = kind === 'write' ? await this.#hooksOf(target.cwd, scoped) : undefined;

        try {
            return await this.#tokens.withRepositoryToken(route.owner, route.name, async token => {
                const operation = await mkdtemp(join(this.#directory, 'op-'));

                try {
                    const credential = join(operation, 'credential');
                    const helper = join(operation, 'helper.sh');

                    await writeFile(credential, `username=x-access-token\npassword=${token}\n`, {
                        mode: 0o600,
                        flag: 'wx',
                    });
                    await writeFile(helper, helperScript(credential, new URL(route.url)), {
                        mode: 0o600,
                        flag: 'wx',
                    });

                    // Made anew for each run, and empty for a read: in a folder that stays, somebody could leave a hook.
                    const hooks = join(operation, 'hooks');
                    await mkdir(hooks, { mode: 0o700 });
                    if (ownHooks !== undefined) {
                        for (const name of PUSH_HOOKS)
                            await writeFile(
                                join(hooks, name),
                                hookScript(name, join(ownHooks, name), credential, tracking, env),
                                { mode: 0o700, flag: 'wx' }
                            );
                    }

                    const config = [
                        ...configOf(route, standIn, tracking, helper, hooks),
                        ...configured,
                        ...(this.#team ? teamGitConfig(route.url) : []),
                    ];
                    // What git resolves the bound remote to with these very overrides, as a last guard; the binding does not depend on it.
                    await this.#bound(target.cwd, route, remote, config, scoped);

                    return await git(config, scoped, remote);
                } finally {
                    await rm(operation, { recursive: true, force: true });
                }
            });
        } catch (error) {
            throw gitHubAccessError(error, route.owner, route.name);
        }
    }

    /** The folder for credential files, private to the daemon's user, with stale operations of an earlier daemon removed. */
    #prepare(): Promise<void> {
        this.#prepared ??= (async () => {
            await mkdir(this.#directory, { recursive: true, mode: 0o700 });

            if (process.platform !== 'win32' && process.getuid) {
                const stat = await lstat(this.#directory);
                if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)
                    throw unavailable("Clowdy's GitHub credential folder is not private");
            }

            // Once for each folder: several transports share one, and a later one would take the operations that run away.
            if (cleared.has(this.#directory)) return;
            cleared.add(this.#directory);
            for (const entry of await readdir(this.#directory)) {
                if (entry.startsWith('op-')) await rm(join(this.#directory, entry), { recursive: true, force: true });
            }
        })().catch(error => {
            this.#prepared = undefined;
            throw error instanceof Error && error.name === 'CommandError'
                ? error
                : unavailable("Clowdy's GitHub credential folder couldn't be prepared");
        });

        return this.#prepared;
    }

    /** The folder git takes the repository's hooks from: its own setting, else the one all its worktrees share. */
    async #hooksOf(cwd: string, env: Env): Promise<string> {
        const [path] = await this.#lines(cwd, ['rev-parse', '--git-path', 'hooks'], env);

        if (!path) throw unavailable("Couldn't find the repository's hooks");

        return resolve(cwd, path);
    }

    /**
     * Newer gits also run hooks that are written in the configuration (`hook.<name>.command`), which no folder of ours stands in front of. They are switched off for the
     * run. A check before a push that the person set up this way must not be skipped in silence, so such a push is refused.
     */
    async #configuredHooks(cwd: string, env: Env, kind: GitNetworkKind): Promise<string[]> {
        const settings = await this.#lines(cwd, ['config', '--get-regexp', '^hook\\..*\\.(command|event)$'], env, true);
        const names = new Set<string>();

        for (const line of settings) {
            const [, name, setting, value] = /^hook\.(.*)\.(command|event)(?: (.*))?$/i.exec(line) ?? [];
            if (name === undefined) continue;
            if (name.includes('=') || (kind === 'write' && setting === 'event' && value?.trim() === 'pre-push'))
                throw conflict(
                    `The hook ${name} is set in the Git configuration (hook.*.command), which a push through the Clowdy GitHub App can't run. Put it into the hooks folder of the repository`
                );
            names.add(name);
        }

        return [...names].flatMap(name => ['-c', `hook.${name}.enabled=false`]);
    }

    /** The GitHub.com repository every effective address of the target names, or nothing when none names one. */
    async #resolve(target: GitNetworkTarget, env: Env): Promise<GitHubRoute | undefined> {
        const effective = await this.#addresses(target, env);
        const github = effective.filter(isGitHubComRemote);

        if (github.length === 0) return undefined;

        const repos = new Set(
            effective.map(address => {
                const repo = isGitHubComRemote(address) ? parseRemote(address) : undefined;
                return repo ? `${repo.owner}/${repo.name}`.toLowerCase() : '';
            })
        );

        if (github.length !== effective.length || repos.size !== 1)
            throw conflict(
                'This remote mixes a GitHub repository with other addresses, so Clowdy will not send its GitHub access to it'
            );

        const repo = parseRemote(github[0]!)!;

        if (!OWNER.test(repo.owner) || !NAME.test(repo.name) || repo.name === '.' || repo.name === '..')
            throw conflict('The GitHub address of this remote is not one Clowdy can use');

        return { owner: repo.owner, name: repo.name, url: `${this.#server}/${repo.owner}/${repo.name}.git` };
    }

    /**
     * Refuses a configuration the binding cannot hold against: an `insteadOf` or `pushInsteadOf` rule whose prefix is exactly the repository's address, which
     * ties with the transport's own rewrite, and git keeps the first of equal length. Shorter rules (`url.git@github.com:.insteadOf=https://github.com/`)
     * lose to the transport's and are left as they are.
     *
     * So is a certificate authority that the repository's own configuration brings, which an agent can write: with it whoever answers for github.com would be
     * believed and sent the credential. The one of the machine's configuration stays, for a network that has its own.
     */
    async #unsupported(cwd: string, route: GitHubRoute, env: Env): Promise<void> {
        // The repository's own config (which an agent can write) may not steer the transport; the operator's global and system config may.
        const steering = this.#team
            ? 'sslcainfo|sslcapath|sslcert|sslkey|sslverify|proxy|curloptresolve|cookiefile'
            : 'sslcainfo|sslcapath';
        const settings = await this.#lines(
            cwd,
            ['config', '--show-scope', '--name-only', '--get-regexp', `^http\\.(.*\\.)?(${steering})$`],
            env,
            true
        );
        if (settings.some(line => /^(local|worktree)\s/.test(line)))
            throw conflict(
                this.#team
                    ? 'Repository Git transport settings are unavailable for team operations'
                    : "This repository's Git configuration sets a certificate authority (http.sslCAInfo or http.sslCAPath), so Clowdy will not send its GitHub access there"
            );
        const rules = await this.#lines(
            cwd,
            ['config', '--get-regexp', '--', '^url\\..*\\.(insteadof|pushinsteadof)$'],
            env,
            true
        );

        if (rules.some(line => line.slice(line.indexOf(' ') + 1) === route.url))
            throw conflict(
                "Your Git configuration rewrites this GitHub address (url.*.insteadOf), so Clowdy can't use its GitHub access for it"
            );
    }

    /**
     * That git, with the operation's overrides, resolves the bound remote (or the clone's address) to the repository's address. `ls-remote --get-url` is
     * the reader that sees a remote defined only on the command line (`remote get-url` lists only the repository's own); a push address rewritten by
     * `pushInsteadOf` can only tie with the binding through a rule `#unsupported` refuses.
     */
    async #bound(cwd: string, route: GitHubRoute, remote: string, config: string[], env: Env): Promise<void> {
        const effective = await this.#lines(cwd, [...config, 'ls-remote', '--get-url', '--', remote], env, true);

        if (effective.length !== 1 || effective[0] !== route.url)
            throw conflict(
                "Your Git configuration rewrites this GitHub address (url.*.insteadOf), so Clowdy can't use its GitHub access for it"
            );
    }

    /** The addresses git uses for the target as the person's configuration has it (after `insteadOf` and `pushInsteadOf`), for fetch and for push. */
    async #addresses(target: GitNetworkTarget, env: Env): Promise<string[]> {
        if ('address' in target) {
            // `ls-remote --get-url` prints the address after `insteadOf`, with no network; a clone pushes nowhere.
            const effective = await this.#lines(
                target.cwd,
                ['ls-remote', '--get-url', '--', target.address],
                env,
                true
            );
            // A git that cannot say leaves the address as given: a GitHub.com one then fails `#bound`, any other is git's own clone to judge.
            return effective.length > 0 ? effective : [target.address];
        }

        const name = target.remote;
        // One after another: these run on the place's line of writes, where git runs one at a time.
        const fetch = await this.#lines(target.cwd, ['remote', 'get-url', '--all', '--', name], env, true);
        const push = await this.#lines(target.cwd, ['remote', 'get-url', '--push', '--all', '--', name], env, true);

        return [...fetch, ...push];
    }

    /**
     * The lines git printed. With `missingOk`, a git that answered with a failure (no such remote, no URL) or could not be started gives none: the command
     * itself then runs natively and fails the same way, with git's own words. A read that does not end in time is an error: it must not decide the route.
     */
    async #lines(cwd: string, args: string[], env: Env, missingOk = false): Promise<string[]> {
        const run = await runProgram('git', args, { cwd, env, timeoutMs: this.#readTimeoutMs, maxChars: 64 * 1024 });

        if (run.timedOut || run.error === 'stopped') throw unavailable("Couldn't read the remote's address");

        if (run.error !== undefined || run.code !== 0) {
            if (missingOk) return [];
            throw unavailable("Couldn't read the remote's address");
        }

        return run.stdout
            .split('\n')
            .map(line => line.trim())
            .filter(Boolean);
    }
}

/** For tests and for code that has no GitHub App connection: GitHub.com remotes fail closed as not connected, every other remote runs as before. */
export const NO_GITHUB_TOKENS: GitHubTokens = {
    withRepositoryToken: async () => {
        throw new GitHubAppError('login_required');
    },
    withAccountToken: async () => {
        throw new GitHubAppError('login_required');
    },
    checkRepository: async () => ({ state: 'login_required', installUrl: '' }),
};

/** A transport with no GitHub App connection, under a private folder of its own for the process. */
export function disconnectedTransport(directory = join(tmpdir(), `clowdy-git-${randomUUID()}`)) {
    return new GitHubGitTransport({ tokens: NO_GITHUB_TOKENS, directory });
}

/** Team operations ignore name-resolution and cookie overrides; proxy and TLS trust come from the operator's own config and environment */
export function teamGitConfig(url: string): string[] {
    const keys = ['curloptResolve', 'cookieFile'];
    return [
        ...['http.', `http.${new URL(url).origin}/.`, `http.${url}.`].flatMap(prefix =>
            keys.flatMap(key => ['-c', `${prefix}${key}=`])
        ),
        '-c',
        'core.sshCommand=',
    ];
}
/** The worker's environment is the operator's, so its proxy and CA variables stay */
export function teamGitEnv(env: Env): Env {
    return transportedEnv(env, 'https');
}
