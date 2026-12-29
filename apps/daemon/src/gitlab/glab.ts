import { statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GITHUB_HOSTS, gitLabHostOf } from '@clowdy/protocol';

import { unavailable } from '../errors';
import { TtlCache } from '../lib/cache';
import { inheritedEnv } from '../process/env';
import { runProgram } from '../process/run';

import type { CommandError } from '../errors';
import type { RunResult } from '../process/run';

type Env = Record<string, string | undefined>;

/** How long `glab` being there and a host's sign-in are believed: a yes for a minute, a no for a few seconds. */
const KEEP_MS = 60_000;
const KEEP_MISS_MS = 5000;
const VERSION_TIMEOUT_MS = 10_000;
const AUTH_STATUS_TIMEOUT_MS = 6_000;
/** One API call: a slow self-managed instance answers within this. */
export const API_TIMEOUT_MS = 30_000;
const HOST_AUTH_STATUS_TIMEOUT_MS = API_TIMEOUT_MS + 5_000;
const API_MAX_CHARS = 2 * 1024 * 1024;

/**
 * What `glab` never inherits. A token in the environment takes precedence over every stored login, so `glab` would send it to whatever host it is asked about; the host variables
 * redirect it; CI variables change where it keeps a login; `GLAB_DEBUG_HTTP` prints requests with their headers. Without them `glab` uses only the login it stored for the host.
 */
export const GLAB_NEVER_INHERITED_NAMES = [
    'GITLAB_TOKEN',
    'GITLAB_ACCESS_TOKEN',
    'OAUTH_TOKEN',
    'CI_JOB_TOKEN',
    'GITLAB_HOST',
    'GITLAB_URI',
    'GITLAB_URL',
    'GL_HOST',
    'GLAB_ENABLE_CI_AUTOLOGIN',
    'GLAB_DEBUG_HTTP',
    'CI',
    'GITLAB_CI',
] as const;
export const GLAB_NEVER_INHERITED = new RegExp(`^(?:${GLAB_NEVER_INHERITED_NAMES.join('|')})$`, 'i');

/**
 * The environment every `glab` run gets: the user's programs' own, without `GLAB_NEVER_INHERITED`, with no colour, no update check, no question asked, and no usage event (`glab`
 * otherwise posts one to the host for each command it runs).
 */
export function glabEnv(env: Env): Record<string, string> {
    const result = Object.fromEntries(
        Object.entries(inheritedEnv(env)).filter(([name]) => !GLAB_NEVER_INHERITED.test(name))
    );

    return {
        ...result,
        NO_COLOR: '1',
        GLAB_CHECK_UPDATE: 'false',
        GLAB_NO_PROMPT: 'true',
        GLAB_SEND_TELEMETRY: 'false',
    };
}

/** What a run of `glab api` came to. */
export type ApiAnswer =
    | { ok: true; body: unknown }
    /** `status` is the HTTP status `glab` reported, absent when it reached no server; `body` is GitLab's JSON answer, when it sent one. */
    | { ok: false; status?: number; body?: unknown };

/** The user's own words for why GitLab could not be read: GitLab's text is not passed on. */
export const GITLAB_WORDS = {
    rateLimit: "GitLab's rate limit is reached",
    notVisible: "GitLab doesn't show this project to the signed-in account",
    unreadable: "GitLab's answer couldn't be read",
    noAnswer: "GitLab didn't answer",
    refused: 'GitLab refused the request',
} as const;

/** The places `glab` is usually installed, which a `PATH` of an app started from the dock may not have. */
function usualPaths(env: Env): string[] {
    return process.platform === 'win32'
        ? [join(env.ProgramFiles ?? 'C:\\Program Files', 'glab', 'glab.exe')]
        : ['/opt/homebrew/bin/glab', '/usr/local/bin/glab'];
}

function isFile(path: string): boolean {
    try {
        return statSync(path).isFile();
    } catch {
        return false;
    }
}

/** The JSON of `glab api`'s standard output, which it prints also when the call failed (GitLab's error body). */
function jsonOf(text: string): unknown {
    const trimmed = text.trim();

    if (trimmed === '') return undefined;

    try {
        return JSON.parse(trimmed) as unknown;
    } catch {
        return undefined;
    }
}

/** Why a failed call failed, in our words: `undefined` for a login that is no good (the caller says `not_signed_in`). */
export function failureWords(answer: Extract<ApiAnswer, { ok: false }>, fallback: string): string | undefined {
    const { status } = answer;

    if (status === 401) return undefined;
    if (status === 429) return GITLAB_WORDS.rateLimit;
    if (status === 404) return GITLAB_WORDS.notVisible;
    if (status === 403) return GITLAB_WORDS.refused;
    if (status === undefined || status >= 500) return GITLAB_WORDS.noAnswer;

    return fallback;
}

export interface GlabOptions {
    /** The environment `glab` runs in and the `PATH` it is looked for on: the daemon's own. Read at each call. */
    env?: () => Env;
    /** Where `glab` is looked for after the `PATH`. */
    fallbackPaths?: readonly string[];
    now?: () => number;
    /** Bounded timeout for `glab auth status --all` discovery so one unreachable host cannot stall requests. */
    authStatusTimeoutMs?: number;
    /** Timeout for per-host `glab api user` sign-in probes. */
    loginTimeoutMs?: number;
}

/** Who `glab` is signed in as on a host: the username, or `undefined` when it is not signed in there. */
export type Login = { signedIn: true; login: string } | { signedIn: false };

/**
 * The user's own `glab`: the one door to GitLab. It is found on the `PATH` (then its usual places), run away from any repository with `glabEnv`, and only ever asked about a host
 * the caller has made sure is a GitLab host. Whether it is there and who it is signed in as per host are kept for a minute (a no for a few seconds), each asked once at a time.
 */
export class Glab {
    readonly #env: () => Env;
    readonly #fallbackPaths?: readonly string[];
    readonly #presence: TtlCache<string | undefined>;
    readonly #logins: TtlCache<Login>;
    readonly #authStatusTimeoutMs: number;
    readonly #loginTimeoutMs: number;
    readonly #stopper = new AbortController();

    constructor({
        env = () => process.env,
        fallbackPaths,
        now = Date.now,
        authStatusTimeoutMs = AUTH_STATUS_TIMEOUT_MS,
        loginTimeoutMs = API_TIMEOUT_MS,
    }: GlabOptions = {}) {
        this.#env = env;
        this.#fallbackPaths = fallbackPaths;
        this.#presence = new TtlCache({ now });
        this.#logins = new TtlCache({ now });
        this.#authStatusTimeoutMs = authStatusTimeoutMs;
        this.#loginTimeoutMs = loginTimeoutMs;
    }

    stop(): void {
        this.#stopper.abort();
    }

    /** The environment of a `glab` run, for a program that runs `glab` elsewhere (a sign-in in a terminal). */
    env(): Record<string, string> {
        return glabEnv(this.#env());
    }

    /** Where a `glab` that runs is, nothing when there is none. One that was started and did not answer is `unavailable`. */
    find(): Promise<string | undefined> {
        return this.#presence.get('glab', async () => {
            const env = this.#env();
            const found = Bun.which('glab', { PATH: env.PATH ?? '' });

            for (const path of [...(found ? [found] : []), ...(this.#fallbackPaths ?? usualPaths(env))]) {
                if (!isFile(path)) continue;

                const run = await this.run(path, ['--version'], VERSION_TIMEOUT_MS);

                if (run.timedOut || run.error === 'stopped') throw unanswered(run);
                if (run.code === 0) return { value: path, keepMs: KEEP_MS };
            }

            return { value: undefined, keepMs: KEEP_MISS_MS };
        });
    }

    /** Discover configured hosts positively authenticated by glab. A targeted status checks glab's configured hosts before calling the API. */
    async authenticatedHosts(hostname?: string): Promise<Array<{ host: string; login: string }> | undefined> {
        if (hostname && (gitLabHostOf(hostname) !== hostname || GITHUB_HOSTS.includes(hostname))) return [];
        const program = await this.find();
        if (!program) return [];
        const run = await this.run(
            program,
            ['auth', 'status', ...(hostname ? ['--hostname', hostname] : ['--all'])],
            hostname ? HOST_AUTH_STATUS_TIMEOUT_MS : this.#authStatusTimeoutMs,
            256 * 1024
        );
        if (
            run.error ||
            run.timedOut ||
            (run.code !== 0 && run.code !== 1) ||
            run.stdout.length >= 256 * 1024 ||
            run.stderr.length >= 256 * 1024
        )
            return undefined;
        const hosts = new Map<string, string>();
        for (const output of [run.stdout, run.stderr]) {
            let host: string | undefined;
            for (const line of output.split('\n').slice(0, -1)) {
                if (/^\S/.test(line)) host = gitLabHostOf(line.trim()) === line.trim() ? line.trim() : undefined;
                const match = /^ {2}✓ Logged in to (\S+) as (\S+) \([^)]+\)\s*$/.exec(line);
                if (host && (!hostname || host === hostname) && match?.[1] === host && !GITHUB_HOSTS.includes(host)) {
                    hosts.set(host, match[2]!);
                }
            }
        }
        return [...hosts].map(([host, login]) => ({ host, login }));
    }

    /** Who `glab` is signed in as on `host`, by `glab api user`: a token is never read. Nothing when `glab` is not installed. */
    async login(host: string): Promise<Login | undefined> {
        const glab = await this.find();

        if (glab === undefined) return undefined;

        return this.#logins.get(host, async () => {
            const answer = await this.#api(glab, host, ['user'], this.#loginTimeoutMs);

            if (answer.ok) {
                const login = (answer.body as { username?: unknown } | undefined)?.username;

                if (typeof login !== 'string' || login === '') throw unavailable(GITLAB_WORDS.unreadable);

                return { value: { signedIn: true, login }, keepMs: KEEP_MS };
            }

            // GitLab says the login is no good, or there is none: `glab` sends no token where it has none.
            if (answer.status === 401) return { value: { signedIn: false }, keepMs: KEEP_MISS_MS };

            throw unavailable(failureWords(answer, GITLAB_WORDS.noAnswer) ?? GITLAB_WORDS.noAnswer);
        });
    }

    /** Forgets what was believed of `glab` and of the host's login (all hosts without one): after an install or a sign-in, or a call that found the login no good. */
    forget(host?: string): void {
        if (host === undefined) {
            this.#presence.clear();
            this.#logins.clear();
        } else {
            this.#logins.delete(host);
        }
    }

    /** `glab api --hostname <host> <args>`: GitLab's JSON answer, or why there is none. A run that did not answer is `unavailable`. */
    async api(host: string, args: string[], timeoutMs = API_TIMEOUT_MS): Promise<ApiAnswer> {
        const glab = await this.find();

        if (glab === undefined) throw unavailable('Install GitLab CLI and sign in');

        return this.#api(glab, host, args, timeoutMs);
    }

    /** `glab api` for a path that answers with text, such as the log of a job; nothing when GitLab gave none. */
    async text(host: string, args: string[], maxChars: number): Promise<string | undefined> {
        const glab = await this.find();

        if (glab === undefined) throw unavailable('Install GitLab CLI and sign in');

        const run = await this.run(glab, ['api', '--hostname', host, ...args], API_TIMEOUT_MS, maxChars);
        const failed = unanswered(run);

        if (failed) throw failed;

        return run.code === 0 ? run.stdout : undefined;
    }

    async #api(glab: string, host: string, args: string[], timeoutMs: number): Promise<ApiAnswer> {
        const run = await this.run(glab, ['api', '--hostname', host, ...args], timeoutMs, API_MAX_CHARS);
        const failed = unanswered(run);

        if (failed) throw failed;

        const body = jsonOf(run.stdout);

        if (run.code === 0) {
            if (body === undefined) throw unavailable(GITLAB_WORDS.unreadable);

            return { ok: true, body };
        }

        const status = /\(HTTP (\d{3})\)|\bHTTP (\d{3})\b/.exec(run.stderr);
        const code = status ? Number(status[1] ?? status[2]) : undefined;

        return { ok: false, ...(code !== undefined && { status: code }), ...(body !== undefined && { body }) };
    }

    /** `glab` with `args`, its environment `glabEnv`, away from any repository, until the daemon stops. */
    run(glab: string, args: string[], timeoutMs: number, maxChars?: number): Promise<RunResult> {
        return runProgram(glab, args, {
            env: this.env(),
            cwd: tmpdir(),
            timeoutMs,
            ...(maxChars !== undefined && { maxChars }),
            signal: this.#stopper.signal,
        });
    }
}

/** Why a run of `glab` gave nothing to go on: it did not answer in time, the daemon was stopping, or it could not be started. */
function unanswered(run: RunResult): CommandError | undefined {
    if (run.timedOut) return unavailable("GitLab CLI didn't answer in time");
    if (run.error === 'stopped') return unavailable('The daemon is stopping');

    return run.error === undefined ? undefined : unavailable("Couldn't run GitLab CLI");
}
