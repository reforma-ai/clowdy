import { existsSync, readdirSync, rmSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CommandError, unavailable } from '../errors';
import { gitHubAccessError } from '../github/access';
import { type GitHubApi, LOGIN, REPOSITORY_NAME } from '../github/api';
import { type GitHubAppAuth, GitHubAppError } from '../github/appAuth';
import { type GitLabCloneAccess, GLAB_HELPER_ENV } from '../gitlab/cloneAccess';
import { runProgram } from '../process/run';
import { printedLines } from './commit';
import { isGitHubComRemote, parseRemote, sshAddressOf, webAddressOf } from './githubRemote';
import { checkGitWrite, runGitWrite } from './remote';

import type { GitErrorDetails, GitHubRepo } from '@clowdy/protocol';
import type { GitNetwork } from '../github/gitTransport';
import type { RepositoryModes } from '../github/repositoryModes';
import type { RunResult } from '../process/run';
import type { WriteEnvironment } from './writeEnv';

export const SSH_ACCEPT_NEW_COMMAND = 'ssh -o StrictHostKeyChecking=accept-new -o BatchMode=yes';
const FALLBACK_HTTP_TIMEOUT_MS = 10_000;
const STEP_INTERVAL_MS = 100;
const MAX_KEPT_LINES = 200;
const SCHEME_URL = /^[a-z][a-z0-9+.-]*:\/\//i;

const CLONING_INTO = /^Cloning into /;
const PERCENT_STEP = /^(?:remote:\s*)?(\p{L}[\p{L} ]*?):\s+(\d{1,3})%/u;
const COUNT_STEP = /^(?:remote:\s*)?(\p{L}[\p{L} ]*?):\s+\d+(?:,\s.*)?$/u;
const NOT_A_PHASE = /^(?:fatal|error|warning|hint|remote)$/i;

export type CloneFailureKind = 'git_not_installed' | 'ssh_host_key_changed' | 'ssh_host_key_failed' | 'git_auth_failed';

const HOST_KEY_CHANGED = /REMOTE HOST IDENTIFICATION HAS CHANGED|Offending .* key/i;
const HOST_KEY_FAILED = /^Host key verification failed\./m;
const GIT_AUTH_FAILED =
    /Permission denied \((?:publickey|keyboard-interactive|password)|could not read (?:Username|Password) for .*terminal prompts disabled|Authentication failed for |Invalid username or (?:password|token)|remote:\s*Repository not found|The project you were looking for could not be found|Could not read from remote repository|The requested URL returned error: 40[13]|HTTP Basic: Access denied/i;

/** A step of git's progress: the phase in its own words, and how far it is when it says. */
export interface CloneStep {
    label: string;
    percent?: number;
    /** Where the files that were in the folder went (`moveAside`). */
    movedTo?: string;
}

/**
 * What `git clone --progress` prints on its error stream, read as it arrives. Progress is a line ended by a carriage return; a line that is a phase becomes a step, and every other
 * line is kept for failure reporting.
 */
export class CloneOutput {
    readonly #now: () => number;
    readonly #kept: string[] = [];
    #pending = '';
    #last: (CloneStep & { at: number }) | undefined;

    constructor(now: () => number = Date.now) {
        this.#now = now;
    }

    /** The steps in a piece of the stream, in order. */
    feed(text: string): CloneStep[] {
        const parts = (this.#pending + text).split(/[\r\n]/);

        this.#pending = parts.pop() ?? '';

        return parts.flatMap(line => this.#read(line));
    }

    /** What git printed besides its progress, one line to each, once the stream has ended. */
    finish(): string[] {
        const rest = this.#pending;

        this.#pending = '';
        this.#read(rest);

        return this.#kept;
    }

    #read(raw: string): CloneStep[] {
        const lines = printedLines(raw);
        const line = lines[0];

        if (line === undefined) return [];

        const found = PERCENT_STEP.exec(line);

        if (found) return this.#step({ label: found[1] as string, percent: Math.min(Number(found[2]), 100) });

        const counted = COUNT_STEP.exec(line);

        if (counted && !NOT_A_PHASE.test(counted[1] as string)) return this.#step({ label: counted[1] as string });

        if (!CLONING_INTO.test(line) && this.#kept.length < MAX_KEPT_LINES) this.#kept.push(line);

        return [];
    }

    #step(step: CloneStep): CloneStep[] {
        const at = this.#now();
        const last = this.#last;
        const sameLabel = last?.label === step.label;

        if (sameLabel && (last.percent === step.percent || step.percent === undefined)) return [];

        if (sameLabel && step.percent !== 100 && at - last.at < STEP_INTERVAL_MS) return [];

        this.#last = { ...step, at };

        return [step];
    }
}

/** Ensures `~/.ssh` exists on POSIX and supplies non-interactive SSH host-key trust unless `GIT_SSH_COMMAND` is already set. */
export async function prepareSshEnv(env: Record<string, string>): Promise<Record<string, string>> {
    if (!env.GIT_SSH_COMMAND && env.HOME) {
        await mkdir(join(env.HOME, '.ssh'), { recursive: true, mode: 0o700 }).catch(() => undefined);
    }
    return {
        ...env,
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
        LANGUAGE: 'C',
        ...(!env.GIT_SSH_COMMAND && { GIT_SSH_COMMAND: SSH_ACCEPT_NEW_COMMAND }),
    };
}

/** Classifies raw Git/SSH failures into actionable setup reasons without exposing credentials. */
export function classifyCloneFailure(
    run: Pick<RunResult, 'error' | 'timedOut'>,
    stderr: string,
    stdout: string
): CloneFailureKind | undefined {
    if (run.error !== undefined && run.error !== 'stopped' && !run.timedOut) return 'git_not_installed';
    const combined = `${stderr}\n${stdout}`;
    if (HOST_KEY_CHANGED.test(combined)) return 'ssh_host_key_changed';
    if (HOST_KEY_FAILED.test(combined)) return 'ssh_host_key_failed';
    if (GIT_AUTH_FAILED.test(combined)) return 'git_auth_failed';
    return undefined;
}

/** Checks anonymous GitHub API metadata to determine whether an SSH URL can fall back to public HTTPS cloning. */
export async function isPublicGitHubRepository(api: Pick<GitHubApi, 'anonymous'>, repo: GitHubRepo): Promise<boolean> {
    if (!LOGIN.test(repo.owner) || !REPOSITORY_NAME.test(repo.name)) return false;
    const response = await api
        .anonymous(call => call('GET', `/repos/${repo.owner}/${repo.name}`))
        .catch(() => undefined);
    const body = response?.body as { visibility?: unknown } | undefined;
    return response?.status === 200 && body?.visibility === 'public';
}

function formatGitShellArg(program: string): string {
    if (/^[A-Za-z0-9_./:-]+$/.test(program)) return program;
    return `'${program.replaceAll("'", `'\\''`)}'`;
}

/** What `work` came to, nothing when it failed. A cancelled clone does not wait for it: a GitLab host that does not answer takes half a minute. */
async function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
    const aborted = Promise.withResolvers<undefined>();
    const stop = () => aborted.resolve(undefined);
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    const result = await Promise.race([work.catch(() => undefined), aborted.promise]);
    signal.removeEventListener('abort', stop);
    if (signal.aborted) throw unavailable('The clone was cancelled');
    return result;
}

/** The environment of a clone that may ask nobody and go only over HTTPS. */
function httpsEnv(env: Record<string, string>): Record<string, string> {
    return {
        ...env,
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
        GIT_ALLOW_PROTOCOL: 'https',
        LANGUAGE: 'C',
    };
}

async function isGhSignedInToGitHub(gh: string, env: Record<string, string>, signal: AbortSignal): Promise<boolean> {
    const result = await runProgram(gh, ['auth', 'status', '--hostname', 'github.com'], {
        cwd: tmpdir(),
        env: { ...env, GIT_TERMINAL_PROMPT: '0', LANGUAGE: 'C' },
        timeoutMs: FALLBACK_HTTP_TIMEOUT_MS,
        signal,
    });
    return result.code === 0 && result.error === undefined && !result.timedOut;
}

async function resolveEffectiveRemoteUrl(
    cwd: string,
    address: string,
    env: Record<string, string>,
    signal: AbortSignal
): Promise<string | undefined> {
    const run = await runGitWrite(
        cwd,
        ['ls-remote', '--get-url', '--', address],
        env,
        signal,
        FALLBACK_HTTP_TIMEOUT_MS
    );
    return run.code === 0 ? run.stdout.trim() : undefined;
}

function resetDestination(destination: string, preserveRoot: boolean): void {
    if (!existsSync(destination)) return;
    if (!preserveRoot) {
        rmSync(destination, { recursive: true, force: true });
        return;
    }
    for (const entry of readdirSync(destination)) {
        rmSync(join(destination, entry), { recursive: true, force: true });
    }
}

/** What an address carries that must not be shown: the credential of `scheme://user:token@host/...`, as written and percent-decoded. */
export function credentialsOf(address: string): string[] {
    const authority = SCHEME_URL.test(address) ? address.replace(SCHEME_URL, '').split('/')[0] : undefined;
    const at = authority?.lastIndexOf('@') ?? -1;

    if (authority === undefined || at < 0) return [];

    const userinfo = authority.slice(0, at);
    const decode = (text: string) => {
        try {
            return decodeURIComponent(text);
        } catch {
            return text;
        }
    };
    const password = userinfo.includes(':') ? userinfo.slice(userinfo.indexOf(':') + 1) : '';

    return [...new Set([userinfo, decode(userinfo), password, decode(password)])].filter(text => text !== '');
}

/** A line of git's without the credential of the address it was run with. */
export function withoutCredentials(line: string, credentials: string[]): string {
    let shown = line;
    for (const secret of credentials) shown = shown.split(`${secret}@`).join('');
    for (const secret of credentials) if (secret.length >= 4) shown = shown.split(secret).join('…');
    return shown;
}

export interface CloneFallbackOptions {
    githubApp?: Pick<GitHubAppAuth, 'checkRepository'>;
    appNetwork?: GitNetwork;
    modes?: RepositoryModes;
    onModeChanged?: () => void;
    findGh?: () => Promise<string | undefined>;
    isPublicGitHubRepository?: (repo: GitHubRepo) => Promise<boolean>;
    /** The user's own GitLab, for a repository on a GitLab host. */
    gitlab?: GitLabCloneAccess;
}

export interface CloneWithFallbacksOptions {
    address: string;
    cwd: string;
    destination: string;
    environment: WriteEnvironment;
    network: GitNetwork;
    timeoutMs: number;
    signal: AbortSignal;
    onProgress?: (step: CloneStep) => void;
    /** Replaces the temporary clone path with the final visible path in surfaced failure messages. */
    visiblePath?: string;
    fallbacks?: CloneFallbackOptions;
}

async function restoreOriginUrl(
    destination: string,
    address: string,
    env: Record<string, string>,
    environment: WriteEnvironment,
    signal: AbortSignal,
    timeoutMs: number
): Promise<void> {
    const restored = await runGitWrite(
        destination,
        ['config', '--local', '--replace-all', '--', 'remote.origin.url', address],
        env,
        signal,
        timeoutMs
    );
    checkGitWrite(restored, environment, 'clone', 'set the address of origin');
}

/** The second half of a clone that was made without its files. Nothing for a repository with no commit, which has none. */
async function checkoutClone(
    destination: string,
    env: Record<string, string>,
    signal: AbortSignal,
    timeoutMs?: number
): Promise<RunResult | undefined> {
    const head = await runGitWrite(destination, ['rev-parse', '--verify', '--quiet', 'HEAD'], env, signal, timeoutMs);

    return head.code === 1
        ? undefined
        : runGitWrite(destination, ['checkout', '--quiet', 'HEAD'], env, signal, timeoutMs);
}

/** Distinguishes actual `git clone` execution failures (which map to `ProvisionError('git_failed')`) from pre-flight config conflicts. */
export class CloneExecutionError extends CommandError {}

function withFailureDetails(
    error: unknown,
    kind: CloneFailureKind | undefined,
    repository?: GitHubRepo
): CloneExecutionError | undefined {
    if (!(error instanceof CommandError)) return undefined;
    const reason: GitErrorDetails['reason'] | undefined =
        kind === 'git_not_installed'
            ? 'git_not_installed'
            : kind === 'ssh_host_key_changed' || kind === 'ssh_host_key_failed'
              ? 'ssh_host_key_failed'
              : kind === 'git_auth_failed'
                ? 'git_auth_failed'
                : undefined;
    const existing =
        error.details && typeof error.details === 'object' ? (error.details as GitErrorDetails) : undefined;
    const details = reason
        ? ({
              ...existing,
              reason,
              ...(repository && { repository }),
          } satisfies GitErrorDetails)
        : existing;
    return new CloneExecutionError(error.code, error.message, details);
}

/**
 * Shared clone runner used by interactive `GitClone` and background workspace provisioning:
 * applies non-interactive SSH host-key trust (`accept-new`), honors explicit GitHub App mode,
 * and falls back on GitHub auth/SSH failures to GitHub App (recording `'app'` mode), signed-in
 * `gh` HTTPS, or anonymous public HTTPS when allowed. A repository on a GitLab host falls back to signed-in
 * `glab` HTTPS, then to anonymous public HTTPS. Outside GitHub, a web address git has no password for is tried last
 * over SSH, with the key of the account.
 */
export async function cloneWithFallbacks({
    address,
    cwd,
    destination,
    environment,
    network,
    timeoutMs,
    signal,
    onProgress,
    visiblePath,
    fallbacks,
}: CloneWithFallbacksOptions): Promise<void> {
    const preserveRoot = existsSync(destination);
    const baseEnv = await environment.of(cwd, address);
    const sshEnv = await prepareSshEnv(baseEnv);

    const runAttempt = async (
        runNetwork: GitNetwork,
        targetAddress: string,
        runEnv: Record<string, string>,
        extraConfig: string[] = []
    ): Promise<{ run: RunResult; cloned: string; lines: string[] }> => {
        const output = new CloneOutput();
        let cloned = targetAddress;
        let transported = false;
        const fetched = await runNetwork.run(
            { cwd, address: targetAddress },
            'read',
            runEnv,
            (config, scoped, remote) => {
                cloned = remote;
                transported = config.length > 0;
                return runGitWrite(
                    cwd,
                    [
                        '-c',
                        'protocol.ext.allow=never',
                        ...extraConfig,
                        ...config,
                        'clone',
                        '--progress',
                        '--no-recurse-submodules',
                        // The files are checked out below: a filter of the person's (Git LFS) may run for them, and no program does while the App's credential is there.
                        ...(transported ? ['--no-checkout'] : []),
                        '--',
                        remote,
                        destination,
                    ],
                    scoped,
                    signal,
                    timeoutMs,
                    {
                        untilGone: true,
                        onStderr: text => {
                            for (const step of output.feed(text)) onProgress?.(step);
                        },
                    }
                );
            }
        );
        const isDone = fetched.code === 0 && fetched.error === undefined && !fetched.timedOut;
        const run =
            transported && isDone
                ? ((await checkoutClone(destination, baseEnv, signal, timeoutMs)) ?? fetched)
                : fetched;
        return { run, cloned, lines: output.finish() };
    };

    const primary = await runAttempt(network, address, sshEnv);
    if (signal.aborted) throw unavailable('The clone was cancelled');

    if (primary.run.code === 0 && primary.run.error === undefined) {
        if (primary.cloned !== address) {
            await restoreOriginUrl(destination, address, baseEnv, environment, signal, timeoutMs);
        }
        return;
    }

    const kind = classifyCloneFailure(primary.run, primary.run.stderr, primary.run.stdout);
    const remote = parseRemote(address);
    const githubRepo = isGitHubComRemote(address) ? remote : undefined;
    const mayFallBack =
        !primary.run.timedOut &&
        primary.run.error !== 'stopped' &&
        (kind === 'git_auth_failed' || kind === 'ssh_host_key_failed');

    /** Clones `url` in place of what failed. `config` is git's for this run, `kept` is the clone's and stays in the repository. */
    const cloneInstead = async (
        url: string,
        env: Record<string, string>,
        config: string[],
        kept: string[] = []
    ): Promise<boolean> => {
        resetDestination(destination, preserveRoot);
        const output = new CloneOutput();
        const run = await runGitWrite(
            cwd,
            [
                '-c',
                'protocol.ext.allow=never',
                ...config,
                'clone',
                '--progress',
                '--no-recurse-submodules',
                ...kept,
                '--',
                url,
                destination,
            ],
            env,
            signal,
            timeoutMs,
            {
                untilGone: true,
                onStderr: text => {
                    for (const step of output.feed(text)) onProgress?.(step);
                },
            }
        );
        if (signal.aborted) throw unavailable('The clone was cancelled');
        return run.code === 0 && run.error === undefined;
    };
    /** `cloneInstead` over HTTPS and nothing else. */
    const cloneOverHttps = (url: string, env: Record<string, string>, config: string[], kept: string[] = []) =>
        cloneInstead(url, httpsEnv(env), config, kept);
    const cloneAnonymously = (url: string) =>
        cloneOverHttps(
            url,
            baseEnv,
            ['-c', 'credential.helper=', '-c', 'http.lowSpeedLimit=1', '-c', 'http.lowSpeedTime=10'],
            ['--config', `remote.origin.pushurl=${address}`]
        );

    /**
     * Clones from `ssh` in place of `web`, which stays the address of origin: a Space knows its repository by it. Later pulls and pushes go over SSH too. A server that does not answer there
     * is given up on soon, and one whose own key changed is an error of its own, which no key of the account helps with.
     */
    const cloneOverSsh = async (ssh: string, web: string): Promise<boolean> => {
        const probe = await runGitWrite(
            cwd,
            ['-c', 'protocol.ext.allow=never', 'ls-remote', '--quiet', '--', ssh, 'HEAD'],
            sshEnv,
            signal,
            FALLBACK_HTTP_TIMEOUT_MS
        );
        if (signal.aborted) throw unavailable('The clone was cancelled');
        if (probe.code !== 0 || probe.error !== undefined) {
            const problem = classifyCloneFailure(probe, probe.stderr, probe.stdout);
            if (problem !== 'ssh_host_key_changed' && problem !== 'ssh_host_key_failed') return false;
            try {
                checkGitWrite(probe, environment, 'clone', 'clone the repository');
            } catch (error) {
                throw withFailureDetails(error, problem, remote) ?? error;
            }
        }

        const instead = `url.${ssh}.insteadOf=${web}`;
        return cloneInstead(web, { ...sshEnv, GIT_ALLOW_PROTOCOL: 'ssh' }, ['-c', instead], ['--config', instead]);
    };

    let pendingGrantError: unknown;
    if (mayFallBack && githubRepo && fallbacks) {
        const canonicalHttps = `https://github.com/${githubRepo.owner}/${githubRepo.name}.git`;
        const effectiveHttps = await resolveEffectiveRemoteUrl(cwd, canonicalHttps, baseEnv, signal);

        // 1. Try connected & granted Clowdy GitHub App, persisting `'app'` mode on success.
        if (
            fallbacks.appNetwork &&
            fallbacks.githubApp &&
            fallbacks.modes?.read(githubRepo.owner, githubRepo.name) !== 'app'
        ) {
            const access = await fallbacks.githubApp
                .checkRepository(githubRepo.owner, githubRepo.name)
                .catch(() => ({ state: 'unavailable' as const }));
            if (access.state === 'granted') {
                resetDestination(destination, preserveRoot);
                try {
                    const appAttempt = await runAttempt(fallbacks.appNetwork, canonicalHttps, baseEnv);
                    if (signal.aborted) throw unavailable('The clone was cancelled');
                    if (appAttempt.run.code === 0 && appAttempt.run.error === undefined) {
                        await restoreOriginUrl(destination, address, baseEnv, environment, signal, timeoutMs);
                        fallbacks.modes?.write(githubRepo.owner, githubRepo.name, 'app');
                        fallbacks.onModeChanged?.();
                        return;
                    }
                } catch (error) {
                    if (signal.aborted || (error instanceof CommandError && error.code === 'unavailable')) throw error;
                }
            } else if (access.state === 'grant_required') {
                pendingGrantError = gitHubAccessError(new GitHubAppError('denied'), githubRepo.owner, githubRepo.name);
            }
        }

        // 2. Try signed-in GitHub CLI over HTTPS; keep HTTPS `origin` so fetch/pull/push keep working without SSH keys.
        if (effectiveHttps === canonicalHttps && fallbacks.findGh) {
            const gh = await fallbacks.findGh().catch(() => undefined);
            if (gh && (await isGhSignedInToGitHub(gh, baseEnv, signal))) {
                const helper = `credential.helper=!${formatGitShellArg(gh)} auth git-credential`;
                if (await cloneOverHttps(canonicalHttps, baseEnv, ['-c', 'credential.helper=', '-c', helper])) return;
            }
        }

        // 3. Fall back to anonymous HTTPS for verified public GitHub repositories cloned from SSH URLs.
        if (
            effectiveHttps === canonicalHttps &&
            !address.startsWith('https://') &&
            fallbacks.isPublicGitHubRepository
        ) {
            const isPublic = await fallbacks.isPublicGitHubRepository(githubRepo).catch(() => false);
            if (isPublic && (await cloneAnonymously(canonicalHttps))) return;
        }
    }

    const gitlab = mayFallBack && !githubRepo ? fallbacks?.gitlab : undefined;
    // A password is never sent over plain http, and `glab` has no login for a web address with a port.
    const mayUseGitLab = gitlab && remote && !remote.host.includes(':') && !/^http:/i.test(address);
    if (mayUseGitLab && (await untilAborted(gitlab.isGitLab(remote.host), signal))) {
        const https = `https://${remote.host}/${remote.owner}/${remote.name}.git`;
        const effectiveHttps = await resolveEffectiveRemoteUrl(cwd, https, baseEnv, signal);

        if (effectiveHttps === https) {
            // 1. The signed-in GitLab CLI over HTTPS. The repository keeps the helper: `glab` leaves git's own configuration alone where its protocol is ssh.
            const glab = await untilAborted(gitlab.signedInGlab(remote.host), signal);
            if (glab) {
                const helper = `credential.https://${remote.host}.helper=`;
                const kept = [
                    '--config',
                    helper,
                    '--config',
                    `${helper}!${GLAB_HELPER_ENV} ${formatGitShellArg(glab)} auth git-credential`,
                ];
                if (await cloneOverHttps(https, baseEnv, [], kept)) return;
            }

            // 2. Anonymous HTTPS for a public repository cloned from an SSH URL. A server that has no web address on the usual port is given up on soon.
            if (!/^https:/i.test(address)) {
                const probe = await runGitWrite(
                    cwd,
                    ['-c', 'credential.helper=', 'ls-remote', '--quiet', '--', https, 'HEAD'],
                    httpsEnv(baseEnv),
                    signal,
                    FALLBACK_HTTP_TIMEOUT_MS
                );
                if (signal.aborted) throw unavailable('The clone was cancelled');
                if (probe.code === 0 && probe.error === undefined && (await cloneAnonymously(https))) return;
            }
        }
    }

    // Git has no password for a web address, but the server may know the SSH key of this account.
    const ssh =
        kind === 'git_auth_failed' && mayFallBack && !githubRepo && remote && /^https?:/i.test(address)
            ? sshAddressOf(remote)
            : undefined;
    // A credential that did not work is not kept, and the whole name with `.git` keeps the rewrite off a repository whose name only starts the same.
    if (ssh && remote && (await cloneOverSsh(ssh, webAddressOf(remote, /^http:/i.test(address) ? 'http' : 'https'))))
        return;

    if (pendingGrantError) throw pendingGrantError;

    const credentials = credentialsOf(address);
    const shownLines = primary.lines.map(line => {
        const sanitized = withoutCredentials(line, credentials);
        return visiblePath ? sanitized.split(destination).join(visiblePath) : sanitized;
    });

    try {
        checkGitWrite(
            { ...primary.run, stderr: shownLines.join('\n'), stdout: '' },
            environment,
            'clone',
            'clone the repository'
        );
    } catch (error) {
        throw withFailureDetails(error, kind, remote) ?? error;
    }

    throw new CloneExecutionError(
        'conflict',
        'git could not clone the repository',
        kind
            ? ({
                  reason: kind === 'ssh_host_key_changed' ? 'ssh_host_key_failed' : kind,
                  ...(remote && { repository: remote }),
              } satisfies GitErrorDetails)
            : undefined
    );
}
