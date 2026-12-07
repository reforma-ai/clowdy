import { GITHUB_INSTALL_URL, GitHubAppError } from '../src/github/appAuth';

import type { GitHubTokens } from '../src/github/access';
import type { RepositoryAccess } from '../src/github/appAuth';

/** The token the fake connection hands its callbacks: a test looks for it where it must never be. */
export const FAKE_TOKEN = 'ghu_fake_token_never_shown';

/** One request the fake API got. */
export interface FakeRequest {
    method: string;
    url: string;
    path: string;
    headers: Record<string, string>;
    body: unknown;
    redirect: RequestRedirect | undefined;
}

/** What a handler answers: a JSON body with a status and headers, or a network failure. */
export type FakeReply = { status?: number; body?: unknown; headers?: Record<string, string> } | 'network';

type Handler = (request: FakeRequest) => FakeReply | undefined;

/**
 * A GitHub App connection and GitHub's API, with nothing of GitHub behind them: `tokens` is the connection (signed in or not, the repositories granted, GitHub unreachable),
 * `fetch` answers the API by the handlers a test adds, the newest first, and 404 for anything else. Every request is kept.
 */
export class FakeGitHub {
    signedIn = true;
    unreachable = false;
    /** How long each answer takes, so concurrent callers can be seen to share one. */
    delayMs = 0;
    readonly granted = new Set<string>(['acme/app']);
    readonly requests: FakeRequest[] = [];
    readonly #handlers: Handler[] = [];

    grant(fullName: string): void {
        this.granted.add(fullName.toLowerCase());
    }

    revoke(fullName: string): void {
        this.granted.delete(fullName.toLowerCase());
    }

    #check(): void {
        if (this.unreachable) throw new GitHubAppError('unavailable');
        if (!this.signedIn) throw new GitHubAppError('login_required');
    }

    readonly tokens: GitHubTokens = {
        withAccountToken: async operation => {
            this.#check();
            return operation(FAKE_TOKEN);
        },
        withRepositoryToken: async (owner, repo, operation) => {
            this.#check();
            if (!this.granted.has(`${owner}/${repo}`.toLowerCase())) throw new GitHubAppError('denied');
            return operation(FAKE_TOKEN);
        },
        checkRepository: async (owner, repo): Promise<RepositoryAccess> => {
            if (this.unreachable) return { state: 'unavailable', installUrl: GITHUB_INSTALL_URL };
            if (!this.signedIn) return { state: 'login_required', installUrl: GITHUB_INSTALL_URL };
            if (!this.granted.has(`${owner}/${repo}`.toLowerCase()))
                return { state: 'grant_required', installUrl: GITHUB_INSTALL_URL };
            return { state: 'granted', installationId: 1, repositoryId: 1 };
        },
    };

    /** Answers requests `match` takes; the newest handler is asked first. */
    on(handler: Handler): void {
        this.#handlers.unshift(handler);
    }

    /** Answers `method path` (the path without its query) with `reply`. */
    route(method: string, path: string, reply: FakeReply | ((request: FakeRequest) => FakeReply)): void {
        this.on(request =>
            request.method === method && request.path.split('?')[0] === path
                ? typeof reply === 'function'
                    ? reply(request)
                    : reply
                : undefined
        );
    }

    readonly fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const headers = Object.fromEntries(new Headers(init.headers).entries());
        const text = typeof init.body === 'string' ? init.body : undefined;
        const request: FakeRequest = {
            method: init.method ?? 'GET',
            url: url.href,
            path: `${url.pathname}${url.search}`,
            headers,
            body: text === undefined ? undefined : JSON.parse(text),
            redirect: init.redirect,
        };
        this.requests.push(request);
        if (this.delayMs > 0) await new Promise(resolve => setTimeout(resolve, this.delayMs));
        init.signal?.throwIfAborted();
        if (url.origin !== 'https://api.github.com') throw new Error(`Request outside the API: ${url.origin}`);
        const reply = this.#handlers.map(handler => handler(request)).find(found => found !== undefined) ?? {
            status: 404,
            body: { message: 'Not Found' },
        };
        if (reply === 'network') throw new TypeError('fetch failed');
        return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
            status: reply.status ?? 200,
            headers: { 'Content-Type': 'application/json', ...reply.headers },
        });
    }) as typeof fetch;

    /** The GraphQL requests, as their variables. */
    graphqlVariables(): Record<string, unknown>[] {
        return this.requests
            .filter(request => request.path === '/graphql')
            .map(request => (request.body as { variables: Record<string, unknown> }).variables);
    }

    /** Everything the fake was sent, as text, for a test that looks for what must not be in it. */
    text(): string {
        return JSON.stringify(this.requests);
    }
}
