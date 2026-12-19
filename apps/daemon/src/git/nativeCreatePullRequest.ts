import { statSync } from 'node:fs';
import { COMMIT_MESSAGE_SETTING_ID } from '@clowdy/protocol';

import { gitAnswer, gitRead } from '../domain/git';
import { conflict, invalid, unavailable } from '../errors';
import { failureWords, GITLAB_WORDS } from '../gitlab/glab';
import { hostnameOf } from '../gitlab/hosts';
import { projectId } from '../gitlab/mergeRequests';
import { runProgram } from '../process/run';
import { PullRequestDescriptionError } from '../providers/prDescription';
import { PULL_REQUEST_ATTRIBUTION } from '../runs/prompts';
import { parseRemote, remoteAccess } from './githubRemote';
import { asObject, asString } from './pullRequestRollup';
import { workingTreeRoot } from './state';
import { commitAt, mergeBaseOf } from './status';

import type { GitHubRepo } from '@clowdy/protocol';
import type { Place } from '../domain/places';
import type { AgentRegistry } from '../engine/acp/registry';
import type { Glab } from '../gitlab/glab';
import type { GitLabHosts } from '../gitlab/hosts';
import type { ProvidersService } from '../providers/service';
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

/** What creating a pull request asks of the repository's host. */
interface HostApi {
    /** `GitHub`, `GitLab`: for the words of an error. */
    name: string;
    /** The commit a branch of the repository is at on the host. */
    branchCommit(branch: string): Promise<string | undefined>;
    /** How many open pull requests (merge requests) come from the branch. */
    openCount(branch: string): Promise<number>;
    /** Creates it and gives its page. */
    create(input: { title: string; body: string; head: string; base: string }): Promise<string>;
}

/** GitHub's REST API through the user's `gh`. */
function gitHubApi(repo: GitHubRepo, place: Place, signal: AbortSignal): HostApi {
    const gh =
        Bun.which('gh', { PATH: process.env.PATH ?? '' }) ??
        ['/opt/homebrew/bin/gh', '/usr/local/bin/gh'].find(path => {
            try {
                return statSync(path).isFile();
            } catch {
                return false;
            }
        });
    const path = `repos/${repo.owner}/${repo.name}`;
    const api = async (args: string[], creating = false): Promise<unknown> => {
        if (!gh) throw unavailable('Install GitHub CLI and sign in');
        signal.throwIfAborted();
        const result = await runProgram(gh, ['api', '--hostname', repo.host, ...args], {
            cwd: place.path,
            env: Object.fromEntries(
                Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)
            ),
            signal,
            timeoutMs: 30_000,
            maxChars: 2 * 1024 * 1024,
        });
        signal.throwIfAborted();
        if (result.code !== 0 || result.error || result.timedOut)
            throw unavailable(
                creating
                    ? 'GitHub did not confirm creation; refresh Changes before retrying'
                    : 'GitHub request failed; check GitHub CLI sign-in and repository access'
            );
        try {
            return JSON.parse(result.stdout) as unknown;
        } catch {
            throw unavailable(
                creating
                    ? 'GitHub did not confirm creation; refresh Changes before retrying'
                    : "GitHub's answer couldn't be read"
            );
        }
    };

    if (!gh) throw unavailable('Install GitHub CLI and sign in');

    return {
        name: 'GitHub',
        branchCommit: async branch =>
            asString(
                asObject(asObject(await api([`${path}/git/ref/heads/${encodeURIComponent(branch)}`]))?.object)?.sha
            ),
        openCount: async branch => {
            const pulls = await api([
                `${path}/pulls?state=open&head=${encodeURIComponent(`${repo.owner}:${branch}`)}&per_page=100`,
            ]);
            if (!Array.isArray(pulls)) throw unavailable("GitHub's answer couldn't be read");
            return pulls.length;
        },
        create: async ({ title, body, head, base }) => {
            const created = await api(
                [
                    `${path}/pulls`,
                    '--method',
                    'POST',
                    '-f',
                    `title=${title}`,
                    '-f',
                    `body=${body}`,
                    '-f',
                    `head=${head}`,
                    '-f',
                    `base=${base}`,
                ],
                true
            );
            const url = asString(asObject(created)?.html_url);
            if (!url || !/^https?:\/\//.test(url))
                throw unavailable('GitHub did not confirm the PR; refresh Changes before retrying');
            return url;
        },
    };
}

/** GitLab's REST API through the user's `glab`, on the repository's host only. */
function gitLabApi(glab: Pick<Glab, 'api'>, repo: GitHubRepo, signal: AbortSignal): HostApi {
    const host = hostnameOf(repo);
    const id = projectId(repo);
    /** One call: GitLab's answer; `undefined` for a 404 when `missing` allows it. */
    const api = async (args: string[], creating = false, missing = false): Promise<unknown> => {
        signal.throwIfAborted();
        const answer = await glab.api(host, args);
        signal.throwIfAborted();
        if (answer.ok) return answer.body;
        if (missing && answer.status === 404) return undefined;
        if (creating)
            throw answer.status === 409
                ? conflict('A merge request already exists for this branch; refresh Changes')
                : unavailable('GitLab did not confirm creation; refresh Changes before retrying');
        if (answer.status === 401) throw unavailable('Sign in to GitLab with GitLab CLI');
        throw unavailable(
            failureWords(answer, 'GitLab request failed; check GitLab CLI sign-in and project access') ??
                GITLAB_WORDS.noAnswer
        );
    };

    return {
        name: 'GitLab',
        // A branch GitLab does not have is one that was not published.
        branchCommit: async branch =>
            asString(
                asObject(
                    asObject(
                        await api([`projects/${id}/repository/branches/${encodeURIComponent(branch)}`], false, true)
                    )?.commit
                )?.id
            ),
        openCount: async branch => {
            const open = await api([
                `projects/${id}/merge_requests?state=opened&source_branch=${encodeURIComponent(branch)}&per_page=100`,
            ]);
            if (!Array.isArray(open)) throw unavailable(GITLAB_WORDS.unreadable);
            // A merge request from a fork's branch of the same name is not this branch's.
            return open.filter(mr => {
                const object = asObject(mr);
                return object?.source_project_id === undefined || object.source_project_id === object.target_project_id;
            }).length;
        },
        create: async ({ title, body, head, base }) => {
            const created = await api(
                [
                    `projects/${id}/merge_requests`,
                    '--method',
                    'POST',
                    '-f',
                    `source_branch=${head}`,
                    '-f',
                    `target_branch=${base}`,
                    '-f',
                    `title=${title}`,
                    '-f',
                    `description=${body}`,
                ],
                true
            );
            const url = asString(asObject(created)?.web_url);
            if (!url || !/^https?:\/\//.test(url))
                throw unavailable('GitLab did not confirm the merge request; refresh Changes before retrying');
            return url;
        },
    };
}

/** Creates only a new PR for the published commit the caller saw. */
export class CreatePullRequests {
    readonly #running = new Set<string>();
    readonly #stopper = new AbortController();

    constructor(
        readonly agents: Pick<AgentRegistry, 'setting' | 'gitTextProviders'>,
        readonly providers: Pick<ProvidersService, 'signedIn'>,
        readonly writer: DescriptionWriter,
        /** GitLab hosts, whose merge requests are created through `glab`. */
        readonly gitlab?: {
            hosts: Pick<GitLabHosts, 'holds'> & Partial<Pick<GitLabHosts, 'refresh' | 'isRegistered'>>;
            glab: Pick<Glab, 'api'>;
        }
    ) {}

    /** The calls of the repository's host: GitLab's through `glab` for a GitLab host, else GitHub's through `gh`. */
    #hostOf(repo: GitHubRepo, place: Place, signal: AbortSignal): HostApi {
        return this.gitlab?.hosts.holds(repo)
            ? gitLabApi(this.gitlab.glab, repo, signal)
            : gitHubApi(repo, place, signal);
    }

    stop(): void {
        this.#stopper.abort();
        this.writer.stop();
    }

    async create(
        place: Place,
        target: { branch: string; commit: string; base: { name: string; commit: string }; attribution?: boolean },
        requestSignal: AbortSignal,
        current: () => Promise<{ place: Place; options: BaseOptions }> = async () => ({ place, options: {} })
    ): Promise<{ url: string }> {
        const signal = AbortSignal.any([requestSignal, this.#stopper.signal]);
        signal.throwIfAborted();
        if (!(await workingTreeRoot(place.path))) throw invalid('Choose a repository');
        const address = await gitAnswer(place.path, ['remote', 'get-url', 'origin']);
        const repo = address && parseRemote(address);
        if (repo && repo.host !== 'github.com' && !this.gitlab?.hosts.isRegistered?.(repo)) {
            await this.gitlab?.hosts.refresh?.(hostnameOf(repo).toLowerCase());
            signal.throwIfAborted();
        }
        const gitlab = repo && this.gitlab?.hosts.holds(repo);
        if (!repo || (!gitlab && remoteAccess(repo))) throw invalid('Add a supported GitHub origin remote');
        const noun = gitlab ? 'merge request' : 'PR';
        const key = `${repo.host.toLowerCase()}\0${repo.owner.toLowerCase()}\0${repo.name.toLowerCase()}\0${target.branch}`;
        if (this.#running.has(key)) throw conflict(`A ${noun} is already being created for this branch`);
        this.#running.add(key);
        try {
            const provider = this.agents
                .gitTextProviders()
                .find(id => this.agents.setting(id, COMMIT_MESSAGE_SETTING_ID));
            if (!provider) throw invalid('Choose a Git text provider in Settings');
            if (!(await this.providers.signedIn(provider))) throw invalid('Sign in to the selected agent');
            const host = this.#hostOf(repo, place, signal);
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
                const [branch, commit, currentAddress, comparison, refs, pulls] = await Promise.all([
                    gitAnswer(place.path, ['branch', '--show-current']),
                    gitAnswer(place.path, ['rev-parse', '--verify', 'HEAD']),
                    gitAnswer(place.path, ['remote', 'get-url', 'origin']),
                    mergeBaseOf(fresh.place, fresh.options),
                    host.branchCommit(target.branch),
                    host.openCount(target.branch),
                ]);
                if (branch !== target.branch || commit !== target.commit || currentAddress !== address)
                    throw conflict('The branch or remote changed; refresh and try again');
                if (refs !== target.commit) throw conflict(`Publish the current branch before creating a ${noun}`);
                if (pulls > 0) throw conflict(`A ${noun} already exists for this branch; refresh Changes`);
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
                const baseCommit = await host.branchCommit(baseName);
                if (!baseCommit || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(baseCommit))
                    throw unavailable(`${host.name}'s base branch couldn't be read`);
                if (baseCommit !== comparison.commit)
                    throw conflict(`The comparison base differs from ${host.name}; sync it before creating a ${noun}`);
                return { branch: baseName, commit: baseCommit };
            };
            const base = await inspect();
            const exists = await gitRead(place.path, ['cat-file', '-e', `${base.commit}^{commit}`], { parsed: true });
            if (!exists.ok) throw conflict(`Fetch the base branch before creating a ${noun}`);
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
                    if (error.reason === 'unsupported') throw invalid(`The selected agent cannot describe ${noun}s`);
                    if (error.reason === 'configuration')
                        throw invalid(
                            'Check Codex configuration: PR creation supports the default OpenAI provider without a profile'
                        );
                    if (error.reason === 'unavailable')
                        throw unavailable('Install and enable the selected agent, then try again');
                    if (error.reason === 'too_large')
                        throw invalid('The branch comparison is too large for the selected agent to describe');
                    if (error.reason === 'timed_out')
                        throw unavailable(`The agent took too long to describe the ${noun}; try again`);
                }
                throw unavailable(`The agent could not describe the ${noun}; check its sign-in and configuration`);
            }
            if (!this.agents.setting(provider, COMMIT_MESSAGE_SETTING_ID))
                throw conflict('The selected agent changed; try again');
            if (!description.title.trim() || !description.body.trim())
                throw unavailable(`The agent returned an empty ${noun} description; try again`);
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
            const url = await host.create({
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
}
