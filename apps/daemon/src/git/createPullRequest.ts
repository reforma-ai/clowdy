import { COMMIT_MESSAGE_SETTING_ID } from '@clowdy/protocol';

import { gitAnswer, gitRead } from '../domain/git';
import { CommandError, conflict, invalid, unavailable } from '../errors';
import { failureMessage, GitHubApi, UNREADABLE } from '../github/api';
import { PullRequestDescriptionError } from '../providers/prDescription';
import { PULL_REQUEST_ATTRIBUTION } from '../runs/prompts';
import { parseRemote } from './githubRemote';
import { hostAccess } from './pullRequest';
import { asObject, asString } from './pullRequestRollup';
import { workingTreeRoot } from './state';
import { commitAt, mergeBaseOf } from './status';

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
        target: { branch: string; commit: string; base: { name: string; commit: string }; attribution?: boolean },
        requestSignal: AbortSignal,
        current: () => Promise<{ place: Place; options: BaseOptions }> = async () => ({ place, options: {} })
    ): Promise<{ url: string }> {
        if (this.options.native && !(await this.options.useApp!(place)))
            return this.options.native.create(place, target, requestSignal, current);
        const signal = AbortSignal.any([requestSignal, this.#stopper.signal]);
        signal.throwIfAborted();
        if (!(await workingTreeRoot(place.path))) throw invalid('Choose a repository');
        const address = await gitAnswer(place.path, ['remote', 'get-url', 'origin']);
        const repo = address && parseRemote(address);
        if (!repo || hostAccess(repo)) throw invalid('Add a GitHub.com origin remote');
        const key = `${repo.host.toLowerCase()}\0${repo.owner.toLowerCase()}\0${repo.name.toLowerCase()}\0${target.branch}`;
        if (this.#running.has(key)) throw conflict('A pull request is already being created for this branch');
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
                    fresh.place.folder.settings?.baseBranch !== configuredBase ||
                    fresh.place.workspace?.base !== workspaceBase ||
                    fresh.place.workspace?.comparisonBase !== comparisonBase ||
                    fresh.options.base !== hint
                )
                    throw conflict('The comparison base changed; refresh and try again');
                const [branch, commit, currentAddress, comparison, [refs, pulls]] = await Promise.all([
                    gitAnswer(place.path, ['branch', '--show-current']),
                    gitAnswer(place.path, ['rev-parse', '--verify', 'HEAD']),
                    gitAnswer(place.path, ['remote', 'get-url', 'origin']),
                    mergeBaseOf(fresh.place, fresh.options),
                    withRepository(call =>
                        Promise.all([
                            read(call, `${path}/git/ref/heads/${encodeURIComponent(target.branch)}`, () => {
                                throw conflict('Publish the current branch before creating a pull request');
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
                    throw conflict('Publish the current branch before creating a pull request');
                if (!Array.isArray(pulls)) throw unavailable(UNREADABLE);
                if (pulls.length) throw conflict('A pull request already exists for this branch; refresh Changes');
                if (
                    comparison.state !== 'ready' ||
                    comparison.name !== target.base.name ||
                    comparison.commit !== target.base.commit
                )
                    throw conflict('The comparison base changed; refresh and try again');
                const baseName = comparison.name.startsWith('origin/') ? comparison.name.slice(7) : comparison.name;
                const localRef = comparison.name.startsWith('origin/')
                    ? `refs/remotes/${comparison.name}`
                    : `refs/heads/${comparison.name}`;
                if (
                    comparison.name.startsWith('origin/') &&
                    (await commitAt(place.path, `refs/heads/${comparison.name}`))
                )
                    throw invalid('Choose an unambiguous comparison base');
                if (!baseName || (await commitAt(place.path, localRef)) !== comparison.commit)
                    throw invalid('Choose a local or origin branch as the comparison base');
                if (baseName === target.branch) throw invalid('Choose a branch other than the comparison base');
                const base = await withRepository(call =>
                    read(call, `${path}/git/ref/heads/${encodeURIComponent(baseName)}`, () => {
                        throw conflict('Publish the base branch before creating a pull request');
                    })
                );
                const baseCommit = asString(asObject(asObject(base)?.object)?.sha);
                if (!baseCommit || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(baseCommit))
                    throw unavailable("GitHub's base branch couldn't be read");
                if (baseCommit !== comparison.commit)
                    throw conflict('The comparison base differs from GitHub; sync it before creating a pull request');
                return { branch: baseName, commit: baseCommit };
            };
            const base = await inspect();
            const exists = await gitRead(place.path, ['cat-file', '-e', `${base.commit}^{commit}`], { parsed: true });
            if (!exists.ok) throw conflict('Fetch the base branch before creating a pull request');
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
                    if (error.reason === 'unsupported')
                        throw invalid('The selected agent cannot describe pull requests');
                    if (error.reason === 'configuration')
                        throw invalid(
                            'Check Codex configuration: PR creation supports the default OpenAI provider without a profile'
                        );
                    if (error.reason === 'unavailable')
                        throw unavailable('Install and enable the selected agent, then try again');
                    if (error.reason === 'too_large')
                        throw invalid('The branch comparison is too large for the selected agent to describe');
                    if (error.reason === 'timed_out')
                        throw unavailable('The agent took too long to describe the pull request; try again');
                }
                throw unavailable('The agent could not describe the pull request; check its sign-in and configuration');
            }
            if (!this.agents.setting(provider, COMMIT_MESSAGE_SETTING_ID))
                throw conflict('The selected agent changed; try again');
            if (!description.title.trim() || !description.body.trim())
                throw unavailable('The agent returned an empty pull request description; try again');
            const currentBase = await inspect();
            if (currentBase.branch !== base.branch || currentBase.commit !== base.commit)
                throw conflict('The base branch changed; refresh and try again');
            // The final GitHub read can itself take time. Recheck the local place after it, before posting.
            const latest = await current();
            if (
                latest.place.path !== place.path ||
                latest.place.folder.settings?.baseBranch !== configuredBase ||
                latest.place.workspace?.base !== workspaceBase ||
                latest.place.workspace?.comparisonBase !== comparisonBase ||
                latest.options.base !== hint
            )
                throw conflict('The comparison base changed; refresh and try again');
            const [latestBranch, latestCommit, latestAddress, latestBase] = await Promise.all([
                gitAnswer(place.path, ['branch', '--show-current']),
                gitAnswer(place.path, ['rev-parse', '--verify', 'HEAD']),
                gitAnswer(place.path, ['remote', 'get-url', 'origin']),
                mergeBaseOf(latest.place, latest.options),
            ]);
            if (
                latestBranch !== target.branch ||
                latestCommit !== target.commit ||
                latestAddress !== address ||
                latestBase.state !== 'ready' ||
                latestBase.name !== target.base.name ||
                latestBase.commit !== target.base.commit
            )
                throw conflict('The branch or comparison base changed; refresh and try again');
            const created = await withRepository(async call => {
                let response: Awaited<ReturnType<GitHubCall>>;
                try {
                    response = await call('POST', `${path}/pulls`, {
                        title: description.title,
                        body: pullRequestBody(description.body, target.attribution),
                        head: target.branch,
                        base: base.branch,
                    });
                } catch (error) {
                    signal.throwIfAborted();
                    // A request that got no answer may have created it: the user is told to look before retrying.
                    if (error instanceof CommandError)
                        throw unavailable('GitHub did not confirm creation; refresh Changes before retrying');
                    throw error;
                }
                if (response.status === 422)
                    throw conflict('GitHub did not take the pull request; refresh Changes and check the branches');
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
            if (
                !url ||
                !link ||
                link.protocol !== 'https:' ||
                link.host !== 'github.com' ||
                link.username ||
                link.password
            )
                throw unavailable('GitHub did not confirm the pull request; refresh Changes before retrying');
            return { url };
        } finally {
            this.#running.delete(key);
        }
    }
}
