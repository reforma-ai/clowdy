import { realpathSync } from 'node:fs';
import { parsePullRequestUrl } from '@clowdy/protocol';

import { getChatOwner, isAutomationAccount } from '../actor';
import { type BackendExecution, type BackendTaskLink, backendFetch, backendLinkOf } from '../backend/client';
import { automationRunOfChat } from '../db/automationRuns';
import { gitAnswer } from '../domain/git';
import { CommandError, conflict, unauthorized, unavailable } from '../errors';
import { isGitHubComRemote, parseRemote } from '../git/githubRemote';

import type { BackendGitHubGrant, ChatPullRequestLink, GitChecks, GitHubRepo } from '@clowdy/protocol';
import type { Place } from '../domain/places';
import type { mergeGitHubPullRequest } from '../git/mergePullRequest';
import type { PullRequestTriageDetails } from '../git/pullRequestTriage';
import type { GitHubApi } from '../github/api';
import type { RepositoryModes } from '../github/repositoryModes';
import type { Store } from '../store';

export const MERGE_METHODS = ['merge', 'squash', 'rebase'] as const;
export type MergeMethod = (typeof MERGE_METHODS)[number];

/** Whose access merges a pull request: the App of the Space's Team, the connected GitHub account, or the agent's own `gh` or `glab`. */
export type MergeRoute =
    | { kind: 'team'; link: BackendTaskLink; repo: GitHubRepo; grant: BackendGitHubGrant }
    | { kind: 'account'; repo: GitHubRepo }
    | { kind: 'native' };

export interface PullRequestMergeInput {
    link: ChatPullRequestLink;
    place: Place | undefined;
    runId: string;
    sha: string;
    method: MergeMethod;
    readyRoute: string;
    /** Throws when the merge is no longer allowed. It runs right before GitHub is asked to merge. */
    confirm: () => void;
}

export interface PullRequestReadiness {
    details?: PullRequestTriageDetails;
    checks?: GitChecks;
}

const REQUEST_TIMEOUT_MS = 15_000;
/** Longer than the backend waits for GitHub, so its answer is heard. */
const MERGE_TIMEOUT_MS = 60_000;

const realPath = (path: string): string | undefined => {
    try {
        return realpathSync(path);
    } catch {
        return undefined;
    }
};

const slugOf = ({ owner, name }: GitHubRepo) => `${owner}/${name}`.toLowerCase();

/** Access authorized for the ready commit. The lease still checks the live grant before GitHub is asked. */
export function mergeRouteKey(route: MergeRoute): string | undefined {
    if (route.kind === 'native') return undefined;
    if (route.kind === 'account') return JSON.stringify(['account', slugOf(route.repo)]);
    const { backendId, spaceId } = route.link;
    const { installationId, repositoryId, revision } = route.grant;
    return JSON.stringify(['team', backendId, spaceId, installationId, repositoryId, revision]);
}

/** The github.com repository of a linked pull request, read from its address alone. */
function gitHubRepoOf(link: ChatPullRequestLink): GitHubRepo | undefined {
    const parsed = parsePullRequestUrl(link.url);
    if (link.provider === 'gitlab' || parsed?.provider !== 'github' || new URL(parsed.url).host !== 'github.com')
        return undefined;
    const [owner, name] = parsed.repo.split('/');
    return owner && name ? { host: 'github.com', owner, name } : undefined;
}

/**
 * Merges a linked pull request with the access its repository is set to use. A repository the Space's Team granted always goes through the Team: when that is refused or cannot be
 * read, nothing else is tried. No credential reaches the agent.
 */
export class PullRequestMerge {
    constructor(
        private readonly deps: {
            store: Store;
            dataDir: string;
            modes: Pick<RepositoryModes, 'read'>;
            api: GitHubApi;
            mergeWithAccount: typeof mergeGitHubPullRequest;
        }
    ) {}

    /** Fails when the Space's grants cannot be read: then nobody knows whose access it is. */
    async routeOf(link: ChatPullRequestLink, place: Place | undefined): Promise<MergeRoute> {
        const repo = gitHubRepoOf(link);
        if (!repo) return { kind: 'native' };

        const space = backendLinkOf(this.deps.dataDir, link.projectId);
        if (space) {
            const grants = await this.#request<BackendGitHubGrant[]>(space, 'GET', '/github', {});
            // One that allows nothing was turned off, and is as none.
            const grant = grants.find(
                ({ repository, operations }) => repository.toLowerCase() === slugOf(repo) && operations.length > 0
            );
            if (grant) return { kind: 'team', link: space, repo, grant };
        }

        // As everywhere else, the App is used for the repository of the folder's `origin`.
        const address = place && (await gitAnswer(place.folder.path, ['remote', 'get-url', 'origin']));
        const origin = address && isGitHubComRemote(address) ? parseRemote(address) : undefined;
        const usesApp =
            origin && slugOf(origin) === slugOf(repo) && this.deps.modes.read(repo.owner, repo.name) === 'app';

        return usesApp ? { kind: 'account', repo } : { kind: 'native' };
    }

    async merge(input: PullRequestMergeInput, signal?: AbortSignal): Promise<{ sha: string }> {
        const { link, place, sha, method } = input;
        const route = await this.routeOf(link, place);

        if (mergeRouteKey(route) !== input.readyRoute)
            throw conflict('The GitHub access for this pull request changed after it was ready');
        if (route.kind === 'team') return this.#mergeWithTeam(route, input, signal);
        if (route.kind === 'native')
            throw conflict(
                `This repository does not use the Clowdy GitHub App. Merge it with ${link.provider === 'gitlab' ? 'glab mr merge' : 'gh pr merge'}`
            );

        const owner = getChatOwner(this.deps.store.db, link.chatId);
        if (owner) throw unauthorized('A chat on a shared device needs Team GitHub access to merge a pull request');

        signal?.throwIfAborted();
        input.confirm();
        return this.deps.mergeWithAccount(this.deps.api, route.repo, { number: link.number, sha, method }, signal);
    }

    /** Read through the installation when a Team repository has opted in and its regular reader is unavailable. */
    async readTeamReadiness(
        link: ChatPullRequestLink,
        place: Place | undefined
    ): Promise<PullRequestReadiness | undefined> {
        const route = await this.routeOf(link, place);
        if (route.kind !== 'team' || !route.grant.operations.includes('merge_pull_request')) return undefined;

        const { folderId, execution } = this.#teamTarget(route.link, link, place);
        const input = { chatId: link.chatId, folderId, repository: slugOf(route.repo), number: link.number };
        const read = () =>
            this.#request<PullRequestReadiness>(route.link, 'POST', '/github/merge-readiness', execution, input);
        try {
            return await read();
        } catch (error) {
            if (!(error instanceof CommandError) || error.code !== 'not_found') throw error;
            // A chat that never used a shared task has no backend registration yet.
            await this.#request(route.link, 'PUT', `/machine-chats/${encodeURIComponent(link.chatId)}`, execution, {
                projectId: link.projectId,
            });
            return read();
        }
    }

    async #mergeWithTeam(
        { link: space, repo, grant }: Extract<MergeRoute, { kind: 'team' }>,
        { link, place, runId, sha, method, confirm }: PullRequestMergeInput,
        signal: AbortSignal | undefined
    ): Promise<{ sha: string }> {
        if (!grant.operations.includes('merge_pull_request'))
            throw unauthorized(
                `The Team's GitHub access to ${slugOf(repo)} does not allow merging pull requests. A Team admin can allow it`
            );

        const { folderId, execution } = this.#teamTarget(space, link, place, runId);
        // The backend acts only for a chat it knows.
        await this.#request(space, 'PUT', `/machine-chats/${encodeURIComponent(link.chatId)}`, execution, {
            projectId: link.projectId,
            runStatus: 'running',
        });

        signal?.throwIfAborted();
        confirm();
        const merged = await this.#request<{ sha?: unknown }>(space, 'POST', '/github/merge', execution, {
            chatId: link.chatId,
            folderId,
            repository: slugOf(repo),
            number: link.number,
            sha,
            method,
            grant: { installationId: grant.installationId, repositoryId: grant.repositoryId, revision: grant.revision },
        });
        if (typeof merged.sha !== 'string')
            throw unavailable('The answer about the merge could not be read. Check the pull request before you retry');
        return { sha: merged.sha };
    }

    #teamTarget(space: BackendTaskLink, link: ChatPullRequestLink, place: Place | undefined, runId?: string) {
        const root = place && realPath(place.folder.path);
        const folder =
            root && space.backendId
                ? space.store
                      ?.folderLinks(space.backendId, space.spaceId)
                      .find(({ rootPath }) => realPath(rootPath) === root)
                : undefined;
        if (!folder) throw conflict('The folder of this pull request is not a folder of the Space on this device');

        const owner = getChatOwner(this.deps.store.db, link.chatId);
        if (owner && owner.backendId !== space.backendId)
            throw unauthorized('The Space of this chat is no longer linked to the backend of its member');
        // The backend merges for a chat of automations only when it is one of a run.
        const automationRunId = isAutomationAccount(owner)
            ? automationRunOfChat(this.deps.store.db, link.chatId)
            : undefined;
        return {
            folderId: folder.folderId,
            execution: {
                chatId: link.chatId,
                runId,
                ...(owner && { ownerUserId: owner.userId }),
                ...(automationRunId && { automationRunId }),
            },
        };
    }

    /** Asked live and never queued or cached: a grant can be withdrawn, and a merge must not run later. */
    #request<T>(
        space: BackendTaskLink,
        method: 'GET' | 'PUT' | 'POST',
        path: string,
        execution: BackendExecution,
        body?: unknown
    ): Promise<T> {
        const merges = path === '/github/merge';

        return backendFetch<T>(space, `/v1/spaces/${encodeURIComponent(space.spaceId)}${path}`, execution, {
            method,
            contentType: 'application/json',
            payload: body === undefined ? undefined : JSON.stringify(body),
            timeoutMs: merges ? MERGE_TIMEOUT_MS : REQUEST_TIMEOUT_MS,
            unreachable: merges
                ? 'The collaboration backend did not answer. Check the pull request before you retry: it may be merged'
                : "The Space's GitHub access could not be read",
        });
    }
}
