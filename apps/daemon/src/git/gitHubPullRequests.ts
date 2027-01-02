import { CommandError, conflict, invalid, unavailable } from '../errors';
import { failureMessage, UNREADABLE } from '../github/api';
import { asObject, asString } from './pullRequestRollup';

import type { GitHubRepo } from '@clowdy/protocol';
import type { GitHubApi, GitHubCall, GitHubResponse } from '../github/api';

/**
 * What agents do with pull requests through GitHub's REST API, on whatever access `api` has: the connected account of this device, or in Cloud the connection of an
 * Organization. GitHub's own text and the credential never come out.
 */

type Repo = Pick<GitHubRepo, 'owner' | 'name'>;

export interface OpenPullRequestInput {
    title: string;
    body: string;
    head: string;
    /** The commit `head` has to be at on GitHub. */
    commit: string;
    /** The repository's default branch without it. */
    base?: string;
    draft?: boolean;
}

export interface ListPullRequestsInput {
    state?: 'open' | 'closed' | 'all';
    head?: string;
    base?: string;
    limit?: number;
}

export interface ListedPullRequest {
    number: number;
    title: string;
    url: string;
    state: string;
    draft: boolean;
    head: string;
    base: string;
    sha: string;
}

const pathOf = ({ owner, name }: Repo) => `/repos/${owner}/${name}`;
const isOk = ({ status }: GitHubResponse) => status >= 200 && status < 300;

/** GitHub's own page of something, or nothing for any other address. */
function gitHubPage(value: unknown): string | undefined {
    const url = asString(value);
    const link = url === undefined ? undefined : URL.parse(url);
    return url && link?.protocol === 'https:' && link.host === 'github.com' && !link.username && !link.password
        ? url
        : undefined;
}

/** Sends one change. Without an answer nobody knows whether it was made, and the words say so. */
async function change(
    call: GitHubCall,
    path: string,
    body: Record<string, unknown>,
    words: { unconfirmed: string; refused: string },
    signal: AbortSignal
): Promise<unknown> {
    let response: GitHubResponse;
    try {
        response = await call('POST', path, body);
    } catch (error) {
        signal.throwIfAborted();
        if (error instanceof CommandError) throw unavailable(words.unconfirmed);
        throw error;
    }
    if (response.status === 422) throw conflict(words.refused);
    if (response.status !== 201)
        throw unavailable(
            response.rateLimited || response.status === 403 || response.status === 404
                ? failureMessage(response)
                : words.unconfirmed
        );
    return response.body;
}

/** Creates a pull request and gives its page. */
export async function postPullRequest(
    call: GitHubCall,
    repo: Repo,
    pull: { title: string; body: string; head: string; base: string; draft?: boolean },
    signal: AbortSignal
): Promise<string> {
    const created = await change(
        call,
        `${pathOf(repo)}/pulls`,
        pull,
        {
            unconfirmed: 'GitHub did not confirm creation; refresh Changes before retrying',
            refused: 'GitHub did not take the PR; refresh Changes and check the branches',
        },
        signal
    );
    const url = gitHubPage(asObject(created)?.html_url);
    if (!url) throw unavailable('GitHub did not confirm the PR; refresh Changes before retrying');
    return url;
}

/** In the details of a refusal to open a pull request: there is one already, at `url`. */
export const OPEN_PULL_REQUEST = 'pull_request_open';

/** The address of the pull request that is open already, when that is why none was opened. */
export function openPullRequestOf(error: unknown): string | undefined {
    const details = error instanceof CommandError ? asObject(error.details) : undefined;
    return details?.reason === OPEN_PULL_REQUEST ? asString(details.url) : undefined;
}

/** Opens a pull request from a branch GitHub has at `commit`. One that is open for the branch already is refused with its address. */
export async function openPullRequest(
    api: GitHubApi,
    repo: Repo,
    { commit, head, base: chosen, title, body, draft }: OpenPullRequestInput,
    signal: AbortSignal
): Promise<{ url: string; base: string }> {
    const path = pathOf(repo);
    const withRepository = <T>(run: (call: GitHubCall) => Promise<T>): Promise<T> => {
        signal.throwIfAborted();
        return api.repository(repo.owner, repo.name, run, signal);
    };
    const base = await withRepository(async call => {
        const read = async (url: string, missing?: string) => {
            const response = await call('GET', url);
            signal.throwIfAborted();
            if (response.status === 404 && missing) throw conflict(missing);
            if (!isOk(response)) throw unavailable(failureMessage(response));
            return response.body;
        };
        const [ref, open] = await Promise.all([
            read(
                `${path}/git/ref/heads/${encodeURIComponent(head)}`,
                `${head} is not on GitHub yet. Run git push first`
            ),
            read(`${path}/pulls?state=open&head=${encodeURIComponent(`${repo.owner}:${head}`)}&per_page=100`),
        ]);
        if (!Array.isArray(open)) throw unavailable(UNREADABLE);
        if (open.length > 0) {
            const url = asString(asObject(open[0])?.html_url);
            throw conflict(
                `A pull request is already open for ${head}${url ? `: ${url}` : ''}`,
                url && { reason: OPEN_PULL_REQUEST, url }
            );
        }
        if (asString(asObject(asObject(ref)?.object)?.sha) !== commit)
            throw conflict(`GitHub has another commit of ${head} than this checkout. Run git push first`);
        const name = chosen ?? asString(asObject(await read(path))?.default_branch);
        if (!name) throw unavailable(UNREADABLE);
        if (name === head) throw invalid(`${head} is the base itself. Work on another branch, or give another --base`);
        if (chosen !== undefined)
            await read(
                `${path}/git/ref/heads/${encodeURIComponent(name)}`,
                `${name} is not a branch on GitHub. Name the branch to merge into with --base`
            );
        return name;
    });
    const url = await withRepository(call =>
        postPullRequest(call, repo, { title, body, head, base, ...(draft && { draft: true }) }, signal)
    );
    return { url, base };
}

function listed(entry: unknown): ListedPullRequest | undefined {
    const item = asObject(entry);
    const number = typeof item?.number === 'number' ? item.number : undefined;
    const title = asString(item?.title);
    const url = asString(item?.html_url);
    const state = asString(item?.state);
    const head = asObject(item?.head);
    const headRef = asString(head?.ref);
    const baseRef = asString(asObject(item?.base)?.ref);
    const sha = asString(head?.sha);
    if (!number || !title || !url || !state || !headRef || !baseRef || !sha) return undefined;
    return { number, title, url, state, draft: item?.draft === true, head: headRef, base: baseRef, sha };
}

export async function listPullRequests(
    api: GitHubApi,
    repo: Repo,
    request: ListPullRequestsInput,
    signal: AbortSignal
): Promise<ListedPullRequest[]> {
    const params = new URLSearchParams({
        state: request.state ?? 'open',
        per_page: String(Math.min(100, Math.max(1, request.limit ?? 30))),
    });
    const head = request.head?.trim();
    if (head) params.set('head', head.includes(':') ? head : `${repo.owner}:${head}`);
    if (request.base?.trim()) params.set('base', request.base.trim());

    return api.repository(
        repo.owner,
        repo.name,
        async call => {
            const response = await call('GET', `${pathOf(repo)}/pulls?${params.toString()}`);
            signal.throwIfAborted();
            if (!isOk(response)) throw unavailable(failureMessage(response));
            if (!Array.isArray(response.body)) throw unavailable(UNREADABLE);
            return response.body.flatMap(entry => listed(entry) ?? []);
        },
        signal
    );
}

/** The state of one pull request and the commit its branch is at. */
export function readPullRequestHead(
    api: GitHubApi,
    repo: Repo,
    number: number,
    signal: AbortSignal
): Promise<{ state: string; merged: boolean; sha: string; url: string }> {
    return api.repository(
        repo.owner,
        repo.name,
        async call => {
            const response = await call('GET', `${pathOf(repo)}/pulls/${number}`);
            signal.throwIfAborted();
            if (response.status === 404) throw unavailable('Pull request was not found on GitHub');
            if (!isOk(response)) throw unavailable(failureMessage(response));
            const body = asObject(response.body);
            const state = asString(body?.state);
            const sha = asString(asObject(body?.head)?.sha);
            if (!state || !sha) throw unavailable(UNREADABLE);
            return {
                state,
                merged: body?.merged === true,
                sha,
                url: asString(body?.html_url) ?? `https://github.com/${repo.owner}/${repo.name}/pull/${number}`,
            };
        },
        signal
    );
}

/** Writes a comment into the conversation of a pull request and gives its page. */
export function commentOnPullRequest(
    api: GitHubApi,
    repo: Repo,
    { number, body }: { number: number; body: string },
    signal: AbortSignal
): Promise<{ url: string }> {
    return api.repository(
        repo.owner,
        repo.name,
        async call => {
            const created = await change(
                call,
                `${pathOf(repo)}/issues/${number}/comments`,
                { body },
                {
                    unconfirmed: 'GitHub did not confirm the comment. Look at the pull request before you try again',
                    refused: 'GitHub did not take the comment',
                },
                signal
            );
            const url = gitHubPage(asObject(created)?.html_url);
            if (!url) throw unavailable('GitHub did not confirm the comment. Look at the pull request first');
            return { url };
        },
        signal
    );
}
