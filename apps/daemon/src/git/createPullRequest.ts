import { COMMIT_MESSAGE_SETTING_ID, parsePullRequestUrl } from '@clowdy/protocol';

import { gitAnswer, gitRead } from '../domain/git';
import { CommandError, conflict, invalid, unavailable } from '../errors';
import { failureMessage, GitHubApi, UNREADABLE } from '../github/api';
import { PullRequestDescriptionError } from '../providers/prDescription';
import { PULL_REQUEST_ATTRIBUTION } from '../runs/prompts';
import { isGitHubComRemote, parseRemote } from './githubRemote';
import { type GitHubPullRequestMergeMethod, mergeGitHubPullRequest } from './mergePullRequest';
import { hostAccess } from './pullRequest';
import { asObject, asString } from './pullRequestRollup';
import { checkCreateRepository, checkRequestDestination, pullRequestBaseName } from './pullRequestTarget';
import { workingTreeRoot } from './state';
import { mergeBaseOf } from './status';

import type { GitPullRequestCreateTarget } from '@clowdy/protocol';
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
            const url = await this.#post(withRepository, path, signal, {
                title: description.title,
                body: pullRequestBody(description.body, target.attribution),
                head: target.branch,
                base: base.branch,
            });
            return { url };
        } finally {
            this.#running.delete(key);
        }
    }

    /** Creates it and gives its page, which is GitHub's own address or none. */
    async #post(
        withRepository: <T>(run: (call: GitHubCall) => Promise<T>) => Promise<T>,
        path: string,
        signal: AbortSignal,
        pull: { title: string; body: string; head: string; base: string; draft?: boolean }
    ): Promise<string> {
        const created = await withRepository(async call => {
            let response: Awaited<ReturnType<GitHubCall>>;
            try {
                response = await call('POST', `${path}/pulls`, pull);
            } catch (error) {
                signal.throwIfAborted();
                // A request that got no answer may have created it: the user is told to look before retrying.
                if (error instanceof CommandError)
                    throw unavailable('GitHub did not confirm creation; refresh Changes before retrying');
                throw error;
            }
            if (response.status === 422)
                throw conflict('GitHub did not take the PR; refresh Changes and check the branches');
            if (response.status !== 201)
                throw unavailable(
                    response.rateLimited || response.status === 403 || response.status === 404
                        ? failureMessage(response)
                        : 'GitHub did not confirm creation; refresh Changes before retrying'
                );
            return response.body;
        });
        const url = asString(asObject(created)?.html_url);
        const link = url === undefined ? undefined : URL.parse(url);
        if (!url || !link || link.protocol !== 'https:' || link.host !== 'github.com' || link.username || link.password)
            throw unavailable('GitHub did not confirm the PR; refresh Changes before retrying');
        return url;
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
     * have at the commit it is at here. Without a `base` it goes into the base of the worktree, as the button's does, else into the repository's default branch. One that is open for the branch already is refused with its address.
     */
    async open(
        place: Place,
        request: { title: string; body: string; base?: string; draft?: boolean; attribution?: boolean },
        requestSignal: AbortSignal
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
        if (!branch) throw invalid('HEAD is detached, switch to a branch to open a pull request');
        const key = `${repo.host.toLowerCase()}\0${repo.owner.toLowerCase()}\0${repo.name.toLowerCase()}\0${branch}`;
        if (this.#running.has(key)) throw conflict('A PR is already being created for this branch');
        this.#running.add(key);
        try {
            const chosen = request.base ?? (await this.#worktreeBase(place, branch));
            const path = `/repos/${repo.owner}/${repo.name}`;
            const withRepository = <T>(run: (call: GitHubCall) => Promise<T>): Promise<T> => {
                signal.throwIfAborted();
                return this.#api.repository(repo.owner, repo.name, run, signal);
            };
            const base = await withRepository(async call => {
                const read = async (url: string, missing?: string) => {
                    const response = await call('GET', url);
                    signal.throwIfAborted();
                    if (response.status === 404 && missing) throw conflict(missing);
                    if (response.status < 200 || response.status >= 300) throw unavailable(failureMessage(response));
                    return response.body;
                };
                const [ref, open] = await Promise.all([
                    read(
                        `${path}/git/ref/heads/${encodeURIComponent(branch)}`,
                        `${branch} is not on GitHub yet. Run git push first`
                    ),
                    read(`${path}/pulls?state=open&head=${encodeURIComponent(`${repo.owner}:${branch}`)}&per_page=100`),
                ]);
                if (!Array.isArray(open)) throw unavailable(UNREADABLE);
                if (open.length > 0) {
                    const url = asString(asObject(open[0])?.html_url);
                    throw conflict(`A pull request is already open for ${branch}${url ? `: ${url}` : ''}`);
                }
                if (asString(asObject(asObject(ref)?.object)?.sha) !== commit)
                    throw conflict(`GitHub has another commit of ${branch} than this checkout. Run git push first`);
                const name = chosen ?? asString(asObject(await read(path))?.default_branch);
                if (!name) throw unavailable(UNREADABLE);
                if (name === branch)
                    throw invalid(`${branch} is the base itself. Work on another branch, or give another --base`);
                if (chosen !== undefined)
                    await read(
                        `${path}/git/ref/heads/${encodeURIComponent(name)}`,
                        `${name} is not a branch on GitHub${request.base === undefined ? '. Name the branch to merge into with --base' : ''}`
                    );
                return name;
            });
            const url = await this.#post(withRepository, path, signal, {
                title: request.title.trim(),
                body: pullRequestBody(request.body, request.attribution),
                head: branch,
                base,
                ...(request.draft && { draft: true }),
            });
            return { url, branch, base };
        } finally {
            this.#running.delete(key);
        }
    }

    /** Lists pull requests of the place's GitHub.com origin repository through the App API. */
    async list(
        place: Place,
        request: { state?: 'open' | 'closed' | 'all'; head?: string; base?: string; limit?: number },
        requestSignal: AbortSignal
    ): Promise<{
        repository: string;
        pullRequests: Array<{
            number: number;
            title: string;
            url: string;
            state: string;
            draft: boolean;
            head: string;
            base: string;
            sha: string;
        }>;
    }> {
        const signal = AbortSignal.any([requestSignal, this.#stopper.signal]);
        signal.throwIfAborted();
        const address = await gitAnswer(place.path, ['remote', 'get-url', 'origin']);
        const repo = address && parseRemote(address);
        if (!address || !repo || !isGitHubComRemote(address)) throw invalid('Add a GitHub.com origin remote');

        const params = new URLSearchParams({
            state: request.state ?? 'open',
            per_page: String(Math.min(100, Math.max(1, request.limit ?? 30))),
        });
        if (request.head?.trim()) {
            const head = request.head.trim();
            params.set('head', head.includes(':') ? head : `${repo.owner}:${head}`);
        }
        if (request.base?.trim()) params.set('base', request.base.trim());

        const path = `/repos/${repo.owner}/${repo.name}/pulls?${params.toString()}`;
        const raw = await this.#api.repository(
            repo.owner,
            repo.name,
            async call => {
                const response = await call('GET', path);
                signal.throwIfAborted();
                if (response.status < 200 || response.status >= 300) throw unavailable(failureMessage(response));
                if (!Array.isArray(response.body)) throw unavailable(UNREADABLE);
                return response.body;
            },
            signal
        );

        const pullRequests = raw.flatMap(entry => {
            const item = asObject(entry);
            const number = typeof item?.number === 'number' ? item.number : undefined;
            const title = asString(item?.title);
            const url = asString(item?.html_url);
            const state = asString(item?.state);
            const head = asObject(item?.head);
            const base = asObject(item?.base);
            const headRef = asString(head?.ref);
            const baseRef = asString(base?.ref);
            const sha = asString(head?.sha);
            if (!number || !title || !url || !state || !headRef || !baseRef || !sha) return [];
            return [{ number, title, url, state, draft: item?.draft === true, head: headRef, base: baseRef, sha }];
        });

        return { repository: `${repo.owner}/${repo.name}`, pullRequests };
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
        const address = await gitAnswer(place.path, ['remote', 'get-url', 'origin']);
        const repo = address && parseRemote(address);
        if (!address || !repo || !isGitHubComRemote(address)) throw invalid('Add a GitHub.com origin remote');

        const slug = `${repo.owner}/${repo.name}`.toLowerCase();
        const rawTarget = request.url.trim();
        let number: number;
        const plainNumber = /^#?(\d+)$/.exec(rawTarget)?.[1];
        if (plainNumber) {
            number = Number(plainNumber);
        } else {
            const parsed = parsePullRequestUrl(rawTarget);
            if (!parsed || parsed.provider !== 'github' || new URL(parsed.url).host !== 'github.com') {
                throw invalid('Give a GitHub pull request URL or number');
            }
            if (parsed.repo.toLowerCase() !== slug) {
                throw invalid(`Pull request belongs to ${parsed.repo}, not ${repo.owner}/${repo.name}`);
            }
            number = parsed.number;
        }
        if (!Number.isSafeInteger(number) || number <= 0) throw invalid('Pull request number is not valid');

        const live = await this.#api.repository(
            repo.owner,
            repo.name,
            async call => {
                const response = await call('GET', `/repos/${repo.owner}/${repo.name}/pulls/${number}`);
                signal.throwIfAborted();
                if (response.status === 404) throw unavailable('Pull request was not found on GitHub');
                if (response.status < 200 || response.status >= 300) throw unavailable(failureMessage(response));
                const body = asObject(response.body);
                const state = asString(body?.state);
                const headSha = asString(asObject(body?.head)?.sha);
                const htmlUrl =
                    asString(body?.html_url) ?? `https://github.com/${repo.owner}/${repo.name}/pull/${number}`;
                if (!state || !headSha) throw unavailable(UNREADABLE);
                return { state, merged: body?.merged === true, headSha, htmlUrl };
            },
            signal
        );

        if (live.merged) throw conflict('Pull request is already merged');
        if (live.state !== 'open') throw conflict('Pull request is closed');
        if (request.sha && live.headSha !== request.sha) {
            throw conflict(`Pull request head changed to ${live.headSha}`);
        }

        const merged = await mergeGitHubPullRequest(
            this.#api,
            repo,
            { number, sha: request.sha ?? live.headSha, method: request.method },
            signal
        );
        return { url: live.htmlUrl, sha: merged.sha };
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
