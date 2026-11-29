import { statSync } from 'node:fs';
import { COMMIT_MESSAGE_PROVIDERS, COMMIT_MESSAGE_SETTING_ID } from '@clowdy/protocol';

import { gitAnswer, gitRead } from '../domain/git';
import { conflict, invalid, unavailable } from '../errors';
import { runProgram } from '../process/run';
import { PullRequestDescriptionError } from '../providers/prDescription';
import { parseRemote } from './githubRemote';
import { asObject, asString } from './pullRequestRollup';
import { workingTreeRoot } from './state';

import type { Place } from '../domain/places';
import type { AgentRegistry } from '../engine/acp/registry';
import type { ProvidersService } from '../providers/service';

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

/** Creates only a new PR for the published commit the caller saw. */
export class CreatePullRequests {
    readonly #running = new Set<string>();
    readonly #stopper = new AbortController();

    constructor(
        readonly agents: Pick<AgentRegistry, 'setting'>,
        readonly providers: Pick<ProvidersService, 'signedIn'>,
        readonly writer: DescriptionWriter
    ) {}

    stop(): void {
        this.#stopper.abort();
        this.writer.stop();
    }

    async create(
        place: Place,
        target: { branch: string; commit: string },
        requestSignal: AbortSignal
    ): Promise<{ url: string }> {
        const signal = AbortSignal.any([requestSignal, this.#stopper.signal]);
        signal.throwIfAborted();
        if (!(await workingTreeRoot(place.path))) throw invalid('Choose a repository');
        const address = await gitAnswer(place.path, ['remote', 'get-url', 'origin']);
        const repo = address && parseRemote(address);
        if (!repo) throw invalid('Add a GitHub origin remote');
        const key = `${repo.host.toLowerCase()}\0${repo.owner.toLowerCase()}\0${repo.name.toLowerCase()}\0${target.branch}`;
        if (this.#running.has(key)) throw conflict('A pull request is already being created for this branch');
        this.#running.add(key);
        try {
            const provider = COMMIT_MESSAGE_PROVIDERS.find(id => this.agents.setting(id, COMMIT_MESSAGE_SETTING_ID));
            if (!provider) throw invalid('Choose an agent for commit messages in Settings');
            if (!(await this.providers.signedIn(provider))) throw invalid('Sign in to the selected agent');
            const gh =
                Bun.which('gh', { PATH: process.env.PATH ?? '' }) ??
                ['/opt/homebrew/bin/gh', '/usr/local/bin/gh'].find(path => {
                    try {
                        return statSync(path).isFile();
                    } catch {
                        return false;
                    }
                });
            if (!gh) throw unavailable('Install GitHub CLI and sign in');
            const path = `repos/${repo.owner}/${repo.name}`;
            const api = async (args: string[], creating = false): Promise<unknown> => {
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
            const inspect = async () => {
                const [branch, commit, currentAddress, repository, refs, pulls] = await Promise.all([
                    gitAnswer(place.path, ['branch', '--show-current']),
                    gitAnswer(place.path, ['rev-parse', '--verify', 'HEAD']),
                    gitAnswer(place.path, ['remote', 'get-url', 'origin']),
                    api([path]),
                    api([`${path}/git/ref/heads/${encodeURIComponent(target.branch)}`]),
                    api([
                        `${path}/pulls?state=open&head=${encodeURIComponent(`${repo.owner}:${target.branch}`)}&per_page=100`,
                    ]),
                ]);
                if (branch !== target.branch || commit !== target.commit || currentAddress !== address)
                    throw conflict('The branch or remote changed; refresh and try again');
                if (asString(asObject(asObject(refs)?.object)?.sha) !== target.commit)
                    throw conflict('Publish the current branch before creating a pull request');
                if (!Array.isArray(pulls)) throw unavailable("GitHub's answer couldn't be read");
                if (pulls.length) throw conflict('A pull request already exists for this branch; refresh Changes');
                const defaultBranch = asString(asObject(repository)?.default_branch);
                if (!defaultBranch) throw unavailable("GitHub's default branch couldn't be read");
                if (defaultBranch === target.branch) throw invalid('Choose a branch other than the default branch');
                const base = await api([`${path}/git/ref/heads/${encodeURIComponent(defaultBranch)}`]);
                const baseCommit = asString(asObject(asObject(base)?.object)?.sha);
                if (!baseCommit || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(baseCommit))
                    throw unavailable("GitHub's base branch couldn't be read");
                return { branch: defaultBranch, commit: baseCommit };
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
                    if (error.reason === 'unsupported')
                        throw invalid('Select Codex for commit messages in Settings to create a pull request');
                    if (error.reason === 'configuration')
                        throw invalid(
                            'Check Codex configuration: PR creation supports the default OpenAI provider without a profile'
                        );
                    if (error.reason === 'unavailable')
                        throw unavailable('Install and enable the selected agent, then try again');
                    if (error.reason === 'timed_out')
                        throw unavailable('The agent took too long to describe the pull request; try again');
                }
                throw unavailable('The agent could not describe the pull request; check its sign-in and configuration');
            }
            if (!this.agents.setting(provider, COMMIT_MESSAGE_SETTING_ID))
                throw conflict('The selected agent changed; try again');
            if (!description.title.trim() || !description.body.trim())
                throw unavailable('The agent returned an empty pull request description; try again');
            const current = await inspect();
            if (current.branch !== base.branch || current.commit !== base.commit)
                throw conflict('The base branch changed; refresh and try again');
            const created = await api(
                [
                    path + '/pulls',
                    '--method',
                    'POST',
                    '-f',
                    `title=${description.title}`,
                    '-f',
                    `body=${description.body}`,
                    '-f',
                    `head=${target.branch}`,
                    '-f',
                    `base=${base.branch}`,
                ],
                true
            );
            const url = asString(asObject(created)?.html_url);
            if (!url || !/^https?:\/\//.test(url))
                throw unavailable('GitHub did not confirm the pull request; refresh Changes before retrying');
            return { url };
        } finally {
            this.#running.delete(key);
        }
    }
}
