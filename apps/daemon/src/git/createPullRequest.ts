import { COMMIT_MESSAGE_SETTING_ID, parsePullRequestUrl } from '@clowdy/protocol';

import { gitAnswer, gitRead } from '../domain/git';
import { CommandError, conflict, invalid, unavailable } from '../errors';
import { failureMessage, GitHubApi, UNREADABLE } from '../github/api';
import { PullRequestDescriptionError } from '../providers/prDescription';
import { PULL_REQUEST_ATTRIBUTION } from '../runs/prompts';
import {
    commentOnPullRequest,
    type ListedPullRequest,
    type ListPullRequestsInput,
    listPullRequests,
    type OpenPullRequestInput,
    openPullRequest,
    postPullRequest,
    readPullRequestHead,
} from './gitHubPullRequests';
import { isGitHubComRemote, parseRemote } from './githubRemote';
import { type GitHubPullRequestMergeMethod, mergeGitHubPullRequest } from './mergePullRequest';
import { hostAccess } from './pullRequest';
import { asObject, asString } from './pullRequestRollup';
import { checkCreateRepository, checkRequestDestination, pullRequestBaseName } from './pullRequestTarget';
import { workingTreeRoot } from './state';
import { mergeBaseOf } from './status';

import type { GitHubRepo, GitPullRequestCreateTarget } from '@clowdy/protocol';
import type { Place } from '../domain/places';
import type { AgentRegistry } from '../engine/acp/registry';
import type { GitHubTokens } from '../github/access';
import type { GitHubCall } from '../github/api';
import type { ProvidersService } from '../providers/service';
import type { CreatePullRequests as NativeCreatePullRequests } from './nativeCreatePullRequest';
import type { BaseOptions } from './status';

/** The generated body plus the footer when attribution is on, without a second copy, and without a trailing footer when it is off. */
function pullRequestBody(body: string, attribution: boolean | undefined): string {
    const footer = `\n\n${PULL_REQUEST_ATTRIBUTION}`;
    if (attribution) return body.includes(PULL_REQUEST_ATTRIBUTION) ? body : `${body}${footer}`;
    if (body.trim() === PULL_REQUEST_ATTRIBUTION) return '';
    return body.endsWith(footer) ? body.slice(0, -footer.length) : body;
}

/** The repository of the place's `origin`, when it is on GitHub.com. */
export async function gitHubOrigin(place: Place): Promise<GitHubRepo> {
    const address = await gitAnswer(place.path, ['remote', 'get-url', 'origin']);
    const repo = address && parseRemote(address);
    if (!address || !repo || !isGitHubComRemote(address)) throw invalid('Add a GitHub.com origin remote');
    return repo;
}

/** The number of a pull request an agent named by its address or its number, which has to be one of `repo`. */
export function pullRequestNumber(target: string, repo: Pick<GitHubRepo, 'owner' | 'name'>): number {
    const text = target.trim();
    const plain = /^#?(\d+)$/.exec(text)?.[1];
    let number = Number(plain);
    if (plain === undefined) {
        const parsed = parsePullRequestUrl(text);
        if (!parsed || parsed.provider !== 'github' || new URL(parsed.url).host !== 'github.com')
            throw invalid('Give a GitHub pull request URL or number');
        if (parsed.repo.toLowerCase() !== `${repo.owner}/${repo.name}`.toLowerCase())
            throw invalid(`Pull request belongs to ${parsed.repo}, not ${repo.owner}/${repo.name}`);
        number = parsed.number;
    }
    if (!Number.isSafeInteger(number) || number <= 0) throw invalid('Pull request number is not valid');
    return number;
}

/** The commit to merge: what the pull request is at, which is the one that was looked at when that is named. */
export function mergeableHead(live: { state: string; merged: boolean; sha: string }, expected?: string): string {
    if (live.merged) throw conflict('Pull request is already merged');
    if (live.state !== 'open') throw conflict('Pull request is closed');
    if (expected && live.sha !== expected) throw conflict(`Pull request head changed to ${live.sha}`);
    return live.sha;
}

/** Opens a pull request that is ready to go, on the access of whoever gives it. */
export type SendPullRequest = (
    repo: GitHubRepo,
    pull: OpenPullRequestInput,
    signal: AbortSignal
) => Promise<{ url: string; base: string }>;

interface DescriptionWriter {
    generate(input: {
        agentId: string;
        cwd: string;
        base: string;
        head: string;
        signal: AbortSignal;
    }): Promise<{ title: string; body: string }>;
    stop(): void;
}

/**
 * Creates only a new PR for the published commit the caller saw, through GitHub's REST API with the GitHub App user token of the connected account, for a github.com repository
 * granted to the app (re-checked for every group of requests). No `gh` or other credential of the machine is used, and the token is never held while the agent writes.
 */
export class CreatePullRequests {
    readonly #running = new Set<string>();
    readonly #stopper = new AbortController();
    readonly #api: GitHubApi;

    constructor(
        readonly agents: Pick<AgentRegistry, 'setting' | 'gitTextProviders'>,
        readonly providers: Pick<ProvidersService, 'signedIn'>,
        readonly writer: DescriptionWriter,
        github: GitHubTokens,
        private readonly options: {
            fetch?: typeof fetch;
            native?: NativeCreatePullRequests;
            useApp?: (place: Place) => Promise<boolean>;
        } = {}
    ) {
        this.#api = new GitHubApi({ tokens: github, ...(options.fetch && { fetch: options.fetch }) });
    }

    stop(): void {
        this.options.native?.stop();
        this.#stopper.abort();
        this.#api.stop();
        this.writer.stop();
    }

    async create(
        place: Place,
        target: GitPullRequestCreateTarget,
        requestSignal: AbortSignal,
        current: () => Promise<{ place: Place; options: BaseOptions }> = async () => ({ place, options: {} })
    ): Promise<{ url: string }> {
        if (this.options.native && !(await this.options.useApp!(place)))
            return this.options.native.create(place, target, requestSignal, current);
        const signal = AbortSignal.any([requestSignal, this.#stopper.signal]);
        signal.throwIfAborted();
        if (!(await workingTreeRoot(place.path))) throw invalid('Choose a repository');
        if (target.destination) await checkRequestDestination(place.path, target.base.name);
        const address = await gitAnswer(place.path, ['remote', 'get-url', 'origin']);
        const repo = address && parseRemote(address);
        if (!address || !repo || hostAccess(repo)) throw invalid('Add a GitHub.com origin remote');
        checkCreateRepository(address, repo, target);
        const key = `${repo.host.toLowerCase()}\0${repo.owner.toLowerCase()}\0${repo.name.toLowerCase()}\0${target.branch}`;
        if (this.#running.has(key)) throw conflict('A PR is already being created for this branch');
        this.#running.add(key);
        try {
            const provider = this.agents
                .gitTextProviders()
                .find(id => this.agents.setting(id, COMMIT_MESSAGE_SETTING_ID));
            if (!provider) throw invalid('Choose a Git text provider in Settings');
            if (!(await this.providers.signedIn(provider))) throw invalid('Sign in to the selected agent');
            const path = `/repos/${repo.owner}/${repo.name}`;
            /** One group of requests, on the repository's token, which is re-checked for each group and never kept between them. */
            const withRepository = <T>(run: (call: GitHubCall) => Promise<T>): Promise<T> => {
                signal.throwIfAborted();
                return this.#api.repository(repo.owner, repo.name, run, signal);
            };
            const read = async (call: GitHubCall, url: string, missing?: () => never): Promise<unknown> => {
                const response = await call('GET', url);
                signal.throwIfAborted();
                if (response.status === 404 && missing) missing();
                if (response.status < 200 || response.status >= 300) throw unavailable(failureMessage(response));
                return response.body;
            };
            const initial = await current();
            const configuredBase = initial.place.folder.settings?.baseBranch;
            const workspaceBase = initial.place.workspace?.base;
            const comparisonBase = initial.place.workspace?.comparisonBase;
            const hint = initial.options.base;
            const inspect = async () => {
                const fresh = await current();
                if (
                    fresh.place.path !== place.path ||
                    (!target.destination &&
                        (fresh.place.folder.settings?.baseBranch !== configuredBase ||
                            fresh.place.workspace?.base !== workspaceBase ||
                            fresh.place.workspace?.comparisonBase !== comparisonBase ||
                            fresh.options.base !== hint))
                )
                    throw conflict('The comparison base changed; refresh and try again');
                const [branch, commit, currentAddress, [refs, pulls]] = await Promise.all([
                    gitAnswer(place.path, ['branch', '--show-current']),
                    gitAnswer(place.path, ['rev-parse', '--verify', 'HEAD']),
                    gitAnswer(place.path, ['remote', 'get-url', 'origin']),
                    withRepository(call =>
                        Promise.all([
                            read(call, `${path}/git/ref/heads/${encodeURIComponent(target.branch)}`, () => {
                                throw conflict('Publish the current branch before creating a PR');
                            }),
                            read(
                                call,
                                `${path}/pulls?state=open&head=${encodeURIComponent(`${repo.owner}:${target.branch}`)}&per_page=100`
                            ),
                        ])
                    ),
                ]);
                if (branch !== target.branch || commit !== target.commit || currentAddress !== address)
                    throw conflict('The branch or remote changed; refresh and try again');
                if (asString(asObject(asObject(refs)?.object)?.sha) !== target.commit)
                    throw conflict('Publish the current branch before creating a PR');
                if (!Array.isArray(pulls)) throw unavailable(UNREADABLE);
                if (pulls.length) throw conflict('A PR already exists for this branch; refresh Changes');
                const baseName = await pullRequestBaseName(fresh, target);
                const base = await withRepository(call =>
                    read(call, `${path}/git/ref/heads/${encodeURIComponent(baseName)}`, () => {
                        throw conflict('Publish the base branch before creating a PR');
                    })
                );
                const baseRef = asObject(base);
                if (target.destination && baseRef?.ref !== `refs/heads/${baseName}`)
                    throw conflict('The destination branch changed; refresh and try again');
                const baseCommit = asString(asObject(baseRef?.object)?.sha);
                if (!baseCommit || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(baseCommit))
                    throw unavailable("GitHub's base branch couldn't be read");
                if (baseCommit !== target.base.commit)
                    throw conflict(
                        target.destination
                            ? 'The destination branch changed; refresh and try again'
                            : 'The comparison base differs from GitHub; sync it before creating a PR'
                    );
                return { branch: baseName, commit: baseCommit };
            };
            const base = await inspect();
            const exists = await gitRead(place.path, ['cat-file', '-e', `${base.commit}^{commit}`], { parsed: true });
            if (!exists.ok) throw conflict('Fetch the base branch before creating a PR');
            let description: { title: string; body: string };
            try {
                description = await this.writer.generate({
                    agentId: provider,
                    cwd: place.path,
                    base: base.commit,
                    head: target.commit,
                    signal,
                });
            } catch (error) {
                signal.throwIfAborted();
                if (error instanceof PullRequestDescriptionError) {
                    // The agent knew why before it started anything (no key, no model, a program too old): the person is told that.
                    if (error.hint) throw unavailable(error.hint);
                    if (error.reason === 'unsupported') throw invalid('The selected agent cannot describe PRs');
                    if (error.reason === 'configuration')
                        throw invalid(
                            'Check Codex configuration: PR creation supports the default OpenAI provider without a profile'
                        );
                    if (error.reason === 'unavailable')
                        throw unavailable('Install and enable the selected agent, then try again');
                    if (error.reason === 'too_large')
                        throw invalid('The branch comparison is too large for the selected agent to describe');
                    if (error.reason === 'timed_out')
                        throw unavailable('The agent took too long to describe the PR; try again');
                }
                throw unavailable('The agent could not describe the PR; check its sign-in and configuration');
            }
            if (!this.agents.setting(provider, COMMIT_MESSAGE_SETTING_ID))
                throw conflict('The selected agent changed; try again');
            if (!description.title.trim() || !description.body.trim())
                throw unavailable('The agent returned an empty PR description; try again');
            const currentBase = await inspect();
            if (currentBase.branch !== base.branch || currentBase.commit !== base.commit)
                throw conflict('The base branch changed; refresh and try again');
            // The final GitHub read can itself take time. Recheck the local place after it, before posting.
            const latest = await current();
            if (
                latest.place.path !== place.path ||
                (!target.destination &&
                    (latest.place.folder.settings?.baseBranch !== configuredBase ||
                        latest.place.workspace?.base !== workspaceBase ||
                        latest.place.workspace?.comparisonBase !== comparisonBase ||
                        latest.options.base !== hint))
            )
                throw conflict('The comparison base changed; refresh and try again');
            const [latestBranch, latestCommit, latestAddress, latestBase] = await Promise.all([
                gitAnswer(place.path, ['branch', '--show-current']),
                gitAnswer(place.path, ['rev-parse', '--verify', 'HEAD']),
                gitAnswer(place.path, ['remote', 'get-url', 'origin']),
                pullRequestBaseName(latest, target),
            ]);
            if (
                latestBranch !== target.branch ||
                latestCommit !== target.commit ||
                latestAddress !== address ||
                latestBase !== base.branch
            )
                throw conflict('The branch or comparison base changed; refresh and try again');
            const pull = {
                title: description.title,
                body: pullRequestBody(description.body, target.attribution),
                head: target.branch,
                base: base.branch,
            };
            const url = await withRepository(call => postPullRequest(call, repo, pull, signal));
            return { url };
        } finally {
            this.#running.delete(key);
        }
    }

    /** The branch a worktree is compared with, under the name it has on the host. Nothing for a folder's own checkout. */
    async #worktreeBase(place: Place, branch: string): Promise<string | undefined> {
        const { comparisonBase, base } = place.workspace ?? {};
        if (!comparisonBase && !base) return undefined;
        const found = await mergeBaseOf(place);
        const name = ('name' in found && found.name ? found.name : undefined)?.replace(
            /^(?:refs\/remotes\/)?origin\//,
            ''
        );

        return name === branch ? undefined : name;
    }

    /** Whether the place's repository is reached through the App. */
    usesApp(place: Place): Promise<boolean> {
        return this.options.useApp?.(place) ?? Promise.resolve(true);
    }

    /**
     * Opens a pull request that somebody already wrote (the agent, `clowdy git pr-create`), through the App alone: from the branch that is checked out, which GitHub has to
     * have at the commit it is at here. `send` opens it on another access. Without a `base` it goes into the base of the worktree, as the button's does, else into the repository's default branch. One that is open for the branch already is refused with its address.
     */
    async open(
        place: Place,
        request: { title: string; body: string; base?: string; draft?: boolean; attribution?: boolean },
        requestSignal: AbortSignal,
        send: SendPullRequest = (repo, pull, signal) => openPullRequest(this.#api, repo, pull, signal)
    ): Promise<{ url: string; branch: string; base: string }> {
        const signal = AbortSignal.any([requestSignal, this.#stopper.signal]);
        signal.throwIfAborted();
        if (!request.title.trim()) throw invalid('Give the pull request a title');
        if (request.base !== undefined) await checkRequestDestination(place.path, request.base);
        const [address, branch, commit] = await Promise.all([
            gitAnswer(place.path, ['remote', 'get-url', 'origin']),
            gitAnswer(place.path, ['branch', '--show-current']),
            gitAnswer(place.path, ['rev-parse', '--verify', 'HEAD']),
        ]);
        const repo = address && parseRemote(address);
        if (!address || !repo || !isGitHubComRemote(address)) throw invalid('Add a GitHub.com origin remote');
        if (!branch || !commit) throw invalid('HEAD is detached, switch to a branch to open a pull request');
        const key = `${repo.host.toLowerCase()}\0${repo.owner.toLowerCase()}\0${repo.name.toLowerCase()}\0${branch}`;
        if (this.#running.has(key)) throw conflict('A PR is already being created for this branch');
        this.#running.add(key);
        try {
            const base = request.base ?? (await this.#worktreeBase(place, branch));
            const pull = {
                title: request.title.trim(),
                body: pullRequestBody(request.body, request.attribution),
                head: branch,
                commit,
                ...(base !== undefined && { base }),
                ...(request.draft && { draft: true }),
            };
            return { ...(await send(repo, pull, signal)), branch };
        } finally {
            this.#running.delete(key);
        }
    }

    /** Lists pull requests of the place's GitHub.com origin repository through the App API. */
    async list(
        place: Place,
        request: ListPullRequestsInput,
        requestSignal: AbortSignal
    ): Promise<{ repository: string; pullRequests: ListedPullRequest[] }> {
        const signal = AbortSignal.any([requestSignal, this.#stopper.signal]);
        signal.throwIfAborted();
        const repo = await gitHubOrigin(place);

        return {
            repository: `${repo.owner}/${repo.name}`,
            pullRequests: await listPullRequests(this.#api, repo, request, signal),
        };
    }

    /** Comments on a pull request of the place's GitHub.com origin repository through the App API. */
    async comment(
        place: Place,
        request: { url: string; body: string },
        requestSignal: AbortSignal
    ): Promise<{ url: string }> {
        const signal = AbortSignal.any([requestSignal, this.#stopper.signal]);
        signal.throwIfAborted();
        const repo = await gitHubOrigin(place);

        return commentOnPullRequest(
            this.#api,
            repo,
            { number: pullRequestNumber(request.url, repo), body: request.body },
            signal
        );
    }

    /**
     * Merges an open pull request of the place's GitHub.com origin repository through the App API.
     * Accepts a pull request URL of that repository or a plain PR number, optionally pinned to an exact head SHA.
     */
    async merge(
        place: Place,
        request: { url: string; sha?: string; method: GitHubPullRequestMergeMethod },
        requestSignal: AbortSignal
    ): Promise<{ url: string; sha: string }> {
        const signal = AbortSignal.any([requestSignal, this.#stopper.signal]);
        signal.throwIfAborted();
        const repo = await gitHubOrigin(place);
        const number = pullRequestNumber(request.url, repo);
        const live = await readPullRequestHead(this.#api, repo, number, signal);

        const sha = mergeableHead(live, request.sha);

        const merged = await mergeGitHubPullRequest(this.#api, repo, { number, sha, method: request.method }, signal);
        return { url: live.url, sha: merged.sha };
    }

    /** Triggers a GitHub Actions `workflow_dispatch` run on the place's GitHub.com origin repository through the App API. */
    async dispatchWorkflow(
        place: Place,
        request: { workflow: string; ref?: string; inputs?: Record<string, string> },
        requestSignal: AbortSignal
    ): Promise<{ workflow: string; ref: string; repository: string; url: string }> {
        const signal = AbortSignal.any([requestSignal, this.#stopper.signal]);
        signal.throwIfAborted();
        const workflow = request.workflow.trim();
        if (!workflow || workflow === '.' || workflow === '..' || !/^[a-zA-Z0-9._-]+$/.test(workflow)) {
            throw invalid('Give a workflow file name (such as release.yml) or numeric workflow ID');
        }
        if (request.ref !== undefined && (!request.ref.trim() || /[\s\0]/.test(request.ref.trim()))) {
            throw invalid('Workflow ref is not valid');
        }
        const address = await gitAnswer(place.path, ['remote', 'get-url', 'origin']);
        const repo = address && parseRemote(address);
        if (!address || !repo || !isGitHubComRemote(address)) throw invalid('Add a GitHub.com origin remote');

        const repoPath = `/repos/${repo.owner}/${repo.name}`;
        const ref = await this.#api.repository(
            repo.owner,
            repo.name,
            async call => {
                let targetRef = request.ref?.trim();
                if (!targetRef) {
                    const info = await call('GET', repoPath);
                    signal.throwIfAborted();
                    if (info.status < 200 || info.status >= 300) throw unavailable(failureMessage(info));
                    targetRef = asString(asObject(info.body)?.default_branch);
                    if (!targetRef) throw unavailable(UNREADABLE);
                }
                const payload: Record<string, unknown> = { ref: targetRef };
                if (request.inputs && Object.keys(request.inputs).length > 0) {
                    payload.inputs = request.inputs;
                }
                const response = await call(
                    'POST',
                    `${repoPath}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`,
                    payload
                );
                signal.throwIfAborted();
                if (response.rateLimited) throw unavailable(failureMessage(response));
                if (response.status === 403) {
                    throw unavailable(
                        failureMessage(response, 'The Clowdy GitHub App does not have permission to dispatch workflows')
                    );
                }
                if (response.status === 404 || response.status === 422) {
                    throw conflict(
                        `GitHub refused to dispatch ${workflow} on ${targetRef}: check the workflow file, ref, inputs, and workflow_dispatch trigger`
                    );
                }
                if (response.status < 200 || response.status >= 300) {
                    throw unavailable(failureMessage(response, 'GitHub did not dispatch the workflow'));
                }
                return targetRef;
            },
            signal
        );

        return {
            workflow,
            ref,
            repository: `${repo.owner}/${repo.name}`,
            url: `https://github.com/${repo.owner}/${repo.name}/actions/workflows/${encodeURIComponent(workflow)}`,
        };
    }
}
