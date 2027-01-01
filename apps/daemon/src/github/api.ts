import { CommandError, unavailable } from '../errors';
import { gitHubAccessError } from './access';
import { GitHubAppError } from './appAuth';

import type { GitHubAccessDetails, GitHubAccessProblem } from '@clowdy/protocol';
import type { GitHubTokens } from './access';

/** The one origin a GitHub App token is ever sent to. It is fixed here and never built from a remote address or a request. */
export const GITHUB_API_ORIGIN = 'https://api.github.com';

const API_VERSION = '2022-11-28';

/** How long one request may take, and the most of its answer that is read (about 20 pull requests with 100 checks each is 600 KB). */
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_ANSWER_CHARS = 2 * 1024 * 1024;

/** How long a file may take, and how much of its end is kept: a job's log can be many megabytes and says at its end why the job failed. */
const FILE_TIMEOUT_MS = 30_000;
const MAX_FILE_CHARS = 4 * 1024 * 1024;

/** What the app shows when GitHub cannot be read, in our own words: GitHub's own text is never passed on. */
export const RATE_LIMIT = "GitHub's rate limit is reached";
export const NOT_VISIBLE = "GitHub doesn't show this repository to the connected account";
export const UNREADABLE = "GitHub's answer couldn't be read";
export const NO_ANSWER = "GitHub didn't answer";
export const REFUSED = 'GitHub refused the request';

/** A login of GitHub, and a repository's name, as GitHub takes them: the only values that become part of an API path. */
export const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
export const REPOSITORY_NAME = /^[A-Za-z0-9._-]{1,100}$/;

/** The access problem a failed operation carries (`GitHubAccessDetails` of `gitHubAccessError`), nothing for any other failure. */
export function accessProblemOf(error: unknown): GitHubAccessProblem | undefined {
    if (!(error instanceof CommandError)) return undefined;
    const github = (error.details as Partial<GitHubAccessDetails> | undefined)?.github;
    return github === 'login_required' || github === 'grant_required' || github === 'unavailable' ? github : undefined;
}

/** One answer of the API: its status, the JSON it sent (nothing when it sent none or it could not be read), its ETag if present, and whether it was a rate limit. */
export interface GitHubResponse {
    status: number;
    body: unknown;
    rateLimited: boolean;
    etag?: string;
}

const AUTHORITY_KEY = crypto.getRandomValues(new Uint8Array(32));

/** Tells one credential from another while the daemon runs, without giving anything of it away. */
const authorityOf = (token: string): string =>
    new Bun.CryptoHasher('sha256', AUTHORITY_KEY).update(token).digest('hex');

/** A request on the API with the token of the callback it was given to. `path` starts with `/` and is resolved against `GITHUB_API_ORIGIN` only. */
export type GitHubCall = (
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    body?: Record<string, unknown>,
    headers?: Record<string, string>
) => Promise<GitHubResponse>;

export interface GitHubApiOptions {
    tokens: GitHubTokens;
    /** The HTTP client: the global `fetch` unless a test gives one. */
    fetch?: typeof fetch;
    timeoutMs?: number;
}

function rateLimited(response: Response, body: unknown): boolean {
    if (response.status === 429) return true;
    if (response.status !== 403) return false;
    if (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after')) return true;
    const message = (body as { message?: unknown } | undefined)?.message;
    return typeof message === 'string' && /rate limit|abuse detection/i.test(message);
}

/**
 * The daemon's client of GitHub's REST and GraphQL API, authorized with the GitHub App user token and nothing else (no `gh`, no ambient credential). The token reaches a
 * request only inside `repository` or `account`, is sent only to `GITHUB_API_ORIGIN` with redirects refused, and is never part of an answer, an error, a log or a URL.
 */
export class GitHubApi {
    readonly #tokens: GitHubTokens;
    readonly #fetch: typeof fetch;
    readonly #timeoutMs: number;
    readonly #stopper = new AbortController();

    constructor({ tokens, fetch: request = fetch, timeoutMs = REQUEST_TIMEOUT_MS }: GitHubApiOptions) {
        this.#tokens = tokens;
        this.#fetch = request;
        this.#timeoutMs = timeoutMs;
    }

    /** Ends the requests that run and refuses new ones. */
    stop(): void {
        this.#stopper.abort();
    }

    /**
     * Runs `run` with calls authorized for `owner/name`, after the connection checked that the repository is granted to the app. Fails with `gitHubAccessError` (`conflict` with
     * `GitHubAccessDetails` when no account is connected or the repository is not granted, `unavailable` when GitHub cannot be asked). `authority` tells the credential from others.
     */
    repository<T>(
        owner: string,
        name: string,
        run: (call: GitHubCall, authority: string) => Promise<T>,
        signal?: AbortSignal
    ): Promise<T> {
        if (!LOGIN.test(owner) || !REPOSITORY_NAME.test(name) || name === '.' || name === '..')
            return Promise.reject(gitHubAccessError(new GitHubAppError('denied'), owner, name));

        return this.#guard(
            () =>
                this.#tokens.withRepositoryToken(owner, name, token =>
                    this.#scoped(
                        token,
                        call =>
                            run(async (method, path, body, headers) => {
                                const response = await call(method, path, body, headers);
                                if (
                                    !response.rateLimited &&
                                    (response.status === 401 ||
                                        response.status === 403 ||
                                        (response.status === 404 &&
                                            new URL(path, GITHUB_API_ORIGIN).pathname
                                                .replace(/\/$/, '')
                                                .toLowerCase() === `/repos/${owner}/${name}`.toLowerCase()))
                                )
                                    this.#tokens.invalidateRepositoryGrant?.(owner, name);
                                return response;
                            }, authorityOf(token)),
                        signal
                    )
                ),
            owner,
            name
        );
    }

    /**
     * The end of the file that a path of `owner/name` leads to (the log of a job), or nothing when there is none. GitHub answers with an address of its storage: that is asked without the
     * token, which goes only to `GITHUB_API_ORIGIN`.
     */
    file(owner: string, name: string, path: string): Promise<string | undefined> {
        return this.#guard(
            async () => {
                const address = await this.#tokens.withRepositoryToken(owner, name, token =>
                    this.#addressOf(token, path)
                );

                return address === undefined ? undefined : this.#endOf(address);
            },
            owner,
            name
        );
    }

    async #addressOf(token: string, path: string): Promise<string | undefined> {
        const url = new URL(path, GITHUB_API_ORIGIN);
        if (!path.startsWith('/repos/') || url.origin !== GITHUB_API_ORIGIN || url.pathname !== path)
            throw new Error('Invalid GitHub API path');

        const response = await this.#fetch(url.href, {
            headers: { Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': API_VERSION, 'User-Agent': 'Clowdy' },
            redirect: 'manual',
            signal: AbortSignal.any([this.#stopper.signal, AbortSignal.timeout(this.#timeoutMs)]),
        }).catch(() => undefined);
        await response?.body?.cancel();
        const location = response?.status === 302 ? response.headers.get('location') : undefined;

        return location?.startsWith('https://') ? location : undefined;
    }

    async #endOf(address: string): Promise<string | undefined> {
        try {
            const response = await this.#fetch(address, {
                redirect: 'error',
                signal: AbortSignal.any([this.#stopper.signal, AbortSignal.timeout(FILE_TIMEOUT_MS)]),
            });

            if (!response.ok || !response.body) return undefined;

            const decoder = new TextDecoder();
            let text = '';

            for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
                text += decoder.decode(chunk, { stream: true });
                if (text.length > 2 * MAX_FILE_CHARS) text = text.slice(-MAX_FILE_CHARS);
            }

            return text.slice(-MAX_FILE_CHARS);
        } catch {
            return undefined;
        }
    }

    /** Runs `run` with calls authorized for the connected account itself (`/user`, `/user/orgs`), never for a repository's operation. */
    account<T>(run: (call: GitHubCall) => Promise<T>, signal?: AbortSignal): Promise<T> {
        return this.#guard(() => this.#tokens.withAccountToken(token => this.#scoped(token, run, signal)));
    }

    /** Runs `run` with calls that carry no credential at all: for what GitHub shows anybody (whether a public repository exists). */
    anonymous<T>(run: (call: GitHubCall) => Promise<T>, signal?: AbortSignal): Promise<T> {
        return this.#guard(() => this.#scoped(undefined, run, signal));
    }

    async #guard<T>(operation: () => Promise<T>, owner?: string, name?: string): Promise<T> {
        if (this.#stopper.signal.aborted) throw unavailable('The daemon is stopping');
        try {
            return await operation();
        } catch (error) {
            throw gitHubAccessError(error, owner, name);
        }
    }

    /** The calls of one callback: they stop working once it has returned, so the token cannot outlive it through a kept function. */
    async #scoped<T>(
        token: string | undefined,
        run: (call: GitHubCall) => Promise<T>,
        signal?: AbortSignal
    ): Promise<T> {
        let open = true;
        const call: GitHubCall = (method, path, body, headers) => {
            if (!open) return Promise.reject(new Error('GitHub call used after its authorization ended'));
            return this.#request(token, method, path, body, signal, headers);
        };
        try {
            return await run(call);
        } finally {
            open = false;
        }
    }

    async #request(
        token: string | undefined,
        method: 'GET' | 'POST' | 'PUT',
        path: string,
        body: Record<string, unknown> | undefined,
        signal: AbortSignal | undefined,
        extraHeaders?: Record<string, string>
    ): Promise<GitHubResponse> {
        const url = new URL(path, GITHUB_API_ORIGIN);
        // A path is ours, but it is checked: it may not name another origin (`//host`) or climb (`/../`, which the URL would resolve away).
        if (
            !path.startsWith('/') ||
            path.startsWith('//') ||
            url.origin !== GITHUB_API_ORIGIN ||
            `${url.pathname}${url.search}` !== path
        )
            throw new Error('Invalid GitHub API path');

        const safeExtra: Record<string, string> = {};
        if (extraHeaders) {
            for (const [k, v] of Object.entries(extraHeaders)) {
                if (/^if-(?:none-match|modified-since)$/i.test(k) && v) safeExtra[k] = v;
            }
        }

        const signals = [this.#stopper.signal, AbortSignal.timeout(this.#timeoutMs), ...(signal ? [signal] : [])];
        let response: Response;
        let text: string;
        try {
            response = await this.#fetch(url.href, {
                method,
                headers: {
                    ...safeExtra,
                    Accept: 'application/vnd.github+json',
                    ...(token !== undefined && { Authorization: `Bearer ${token}` }),
                    'X-GitHub-Api-Version': API_VERSION,
                    'User-Agent': 'Clowdy',
                    ...(body !== undefined && { 'Content-Type': 'application/json' }),
                },
                ...(body !== undefined && { body: JSON.stringify(body) }),
                redirect: 'error',
                signal: AbortSignal.any(signals),
            });
            text = await response.text();
        } catch {
            if (this.#stopper.signal.aborted) throw unavailable('The daemon is stopping');
            signal?.throwIfAborted();
            throw unavailable(NO_ANSWER);
        }
        if (text.length > MAX_ANSWER_CHARS) throw unavailable(UNREADABLE);
        let parsed: unknown;
        try {
            parsed = text === '' ? undefined : JSON.parse(text);
        } catch {
            parsed = undefined;
        }
        // A token GitHub no longer takes is no connection: the same error the connection itself gives.
        if (response.status === 401 && token !== undefined) throw new GitHubAppError('login_required');
        const etag = response.headers.get('etag') ?? undefined;
        return {
            status: response.status,
            body: parsed,
            rateLimited: rateLimited(response, parsed),
            ...(etag && { etag }),
        };
    }
}

/** The JSON of a successful answer, else an `unavailable` error in our words: rate limit, a repository GitHub does not show, no answer, a refusal or `fallback`. */
export function okBody(response: GitHubResponse, fallback = UNREADABLE): unknown {
    if (response.status >= 200 && response.status < 300) return response.body;
    throw unavailable(failureMessage(response, fallback));
}

/** What a failed answer is said to be, in our words. */
export function failureMessage(response: GitHubResponse, fallback = UNREADABLE): string {
    if (response.rateLimited) return RATE_LIMIT;
    if (response.status === 404) return NOT_VISIBLE;
    if (response.status >= 500) return NO_ANSWER;
    if (response.status === 403) return REFUSED;
    return fallback;
}

/** A GraphQL read: its `data`, with a rate limit, a repository GitHub does not show and an answer that is no GraphQL turned into `unavailable` in our words. */
export async function graphql(
    call: (
        method: 'POST',
        path: string,
        body?: Record<string, unknown>,
        headers?: Record<string, string>
    ) => Promise<GitHubResponse>,
    query: string,
    variables: Record<string, unknown>
): Promise<{ data: Record<string, unknown> | undefined; errors: unknown[] }> {
    const response = await call('POST', '/graphql', { query, variables });
    const body = okBody(response) as { data?: unknown; errors?: unknown } | undefined;
    const errors = Array.isArray(body?.errors) ? body.errors : [];
    const data = body?.data && typeof body.data === 'object' ? (body.data as Record<string, unknown>) : undefined;
    return { data, errors };
}
