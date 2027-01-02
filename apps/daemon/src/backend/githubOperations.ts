import { localAutomationRef } from '@clowdy/protocol';

import { CommandError } from '../errors';
import { mergeGitHubPullRequest } from '../git/mergePullRequest';
import { readGitHubPullRequestMergeReadiness } from '../git/mergeReadiness';
import { accessProblemOf, GitHubApi } from '../github/api';
import { GitHubGitTransport, teamGitEnv } from '../github/gitTransport';
import { runProgram } from '../process/run';
import { BackendError } from './errors';
import { validRemoteBranchName } from './githubChannel';

import type { BackendPrincipal } from '@clowdy/protocol';
import type { MergeGitHubPullRequestInput } from '../git/mergePullRequest';
import type { PullRequestMergeReadiness } from '../git/mergeReadiness';
import type { GitHubTokens } from '../github/access';
import type { BackendGitHub, TeamGitHubIssuer } from './github';

const COMMIT_SHA = /^[0-9a-f]{40}$/;

/** Adapter for one trusted built-in operation only; no account access or native credential fallback. */
export function tokensFor(repository: string, token: string): GitHubTokens {
    return {
        async withRepositoryToken(owner, name, use) {
            if (`${owner}/${name}`.toLowerCase() !== repository.toLowerCase()) throw new BackendError('forbidden');
            return use(token);
        },
        async withAccountToken() {
            throw new BackendError('forbidden');
        },
        async checkRepository() {
            throw new BackendError('forbidden');
        },
    };
}
export interface MappedTeamGit {
    /** Trusted machine-local Space/folder resolver supplies these; never take paths or refs from the credential message. */
    cwd: string;
    cloneDestination?: string;
    pushBranch?: string;
    /** What a fetch brings beside the branches. */
    ref?: string;
    deleteOrigin?: { branch: string; commit: string; url: string };
    beforeEffect?: () => void;
    validate?: () => Promise<void>;
}
/** Executes fixed Git commands through the existing credential/config/remote hardening. Output never leaves this boundary. */
export async function runTeamGit(
    input: {
        repository: string;
        operation: 'clone' | 'fetch' | 'push' | 'delete_branch';
        token: string;
        mapping: MappedTeamGit;
        credentialDirectory: string;
        signal?: AbortSignal;
        /** Tests only, as in `GitHubGitTransport`. */
        server?: string;
    },
    program = runProgram
): Promise<void> {
    const { repository, operation, mapping, signal } = input;
    if (!['clone', 'fetch', 'push', 'delete_branch'].includes(operation) || !input.token || /[\r\n]/.test(input.token))
        throw new BackendError('invalid');
    let credentialGranted = false;
    if (!/^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i.test(repository) || /\/(?:\.|\.\.)$/.test(repository))
        throw new BackendError('invalid');
    const transport = new GitHubGitTransport({
        directory: input.credentialDirectory,
        ...(input.server && { server: input.server }),
        team: true,
        tokens: {
            ...tokensFor(repository, input.token),
            async withRepositoryToken(owner, name, use) {
                return tokensFor(repository, input.token).withRepositoryToken(owner, name, token => {
                    credentialGranted = true;
                    return use(token);
                });
            },
        },
        modes: {
            read: () => 'app',
            write: () => {
                throw new BackendError('forbidden');
            },
        },
    });
    const env = Object.fromEntries(
        Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)
    );
    const target =
        operation === 'clone'
            ? { cwd: mapping.cwd, address: `https://github.com/${repository}.git` }
            : { cwd: mapping.cwd, remote: 'origin' };
    try {
        const route = await transport.route(target, env);
        if (!route || `${route.owner}/${route.name}`.toLowerCase() !== repository.toLowerCase())
            throw new BackendError('forbidden');
        if (operation === 'clone' && !mapping.cloneDestination) throw new BackendError('invalid');
        if (operation === 'push' && (!mapping.pushBranch || !/^[a-z\d][a-z\d/_-]*$/i.test(mapping.pushBranch)))
            throw new BackendError('invalid');
        if (
            operation === 'delete_branch' &&
            (!mapping.deleteOrigin ||
                !mapping.beforeEffect ||
                !mapping.validate ||
                !validRemoteBranchName(mapping.deleteOrigin.branch) ||
                !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(mapping.deleteOrigin.commit))
        )
            throw new BackendError('invalid');
        const verifyOrigin = async () => {
            if (operation !== 'delete_branch') return;
            const result = await program('git', ['remote', 'get-url', '--push', '--all', 'origin'], {
                cwd: mapping.cwd,
                env: teamGitEnv(env),
                signal,
                timeoutMs: 10_000,
                maxChars: 4096,
                untilGone: true,
            });
            if (
                result.code !== 0 ||
                result.error ||
                result.timedOut ||
                result.stdout.trim() !== mapping.deleteOrigin!.url
            )
                throw new BackendError('forbidden');
        };
        await verifyOrigin();
        if (operation === 'push' || operation === 'delete_branch') {
            // Private repositories require authentication to advertise HEAD. The read gets its own
            // one-shot helper for the same repository token, and completes before any push starts.
            await transport.run(target, 'read', env, async (config, scoped, remote) => {
                const ref = operation === 'delete_branch' ? `refs/heads/${mapping.deleteOrigin!.branch}` : undefined;
                const result = await program(
                    'git',
                    [...config, 'ls-remote', '--symref', '--', remote, 'HEAD', ...(ref ? [ref] : [])],
                    {
                        cwd: mapping.cwd,
                        env: scoped,
                        signal,
                        timeoutMs: 10_000,
                        maxChars: 4096,
                        untilGone: true,
                    }
                );
                const defaultBranch = /^ref: refs\/heads\/(.+)\s+HEAD$/m.exec(result.stdout)?.[1];
                if (
                    result.code !== 0 ||
                    result.error ||
                    result.timedOut ||
                    !defaultBranch ||
                    (operation === 'delete_branch' ? mapping.deleteOrigin!.branch : mapping.pushBranch) ===
                        defaultBranch
                )
                    throw new BackendError('forbidden');
                if (
                    ref &&
                    result.stdout
                        .split('\n')
                        .find(line => line.trim().split(/\s+/)[1] === ref)
                        ?.split(/\s+/)[0] !== mapping.deleteOrigin!.commit
                )
                    throw new BackendError('forbidden');
            });
        }
        await transport.run(
            target,
            operation === 'push' || operation === 'delete_branch' ? 'write' : 'read',
            env,
            async (config, scoped, remote) => {
                if (!credentialGranted || config.length === 0) throw new BackendError('forbidden');
                const args =
                    operation === 'clone'
                        ? // Without the files: checking them out may run a filter, and no program runs while the credential is there.
                          ['clone', '--no-checkout', '--', remote, mapping.cloneDestination!]
                        : operation === 'fetch'
                          ? [
                                // One more line for the remote, so its branches come as well.
                                ...(mapping.ref
                                    ? [
                                          '-c',
                                          `remote.${remote}.fetch=+${mapping.ref}:${localAutomationRef(mapping.ref)}`,
                                      ]
                                    : []),
                                'fetch',
                                '--prune',
                                '--no-recurse-submodules',
                                '--',
                                remote,
                            ]
                          : operation === 'delete_branch'
                            ? [
                                  'push',
                                  '--no-verify',
                                  '--no-follow-tags',
                                  '--no-recurse-submodules',
                                  `--force-with-lease=refs/heads/${mapping.deleteOrigin!.branch}:${mapping.deleteOrigin!.commit}`,
                                  '--',
                                  remote,
                                  `:refs/heads/${mapping.deleteOrigin!.branch}`,
                              ]
                            : [
                                  'push',
                                  '--no-verify',
                                  '--',
                                  remote,
                                  `refs/heads/${mapping.pushBranch}:refs/heads/${mapping.pushBranch}`,
                              ];
                await verifyOrigin();
                if (operation === 'delete_branch') await mapping.validate!();
                signal?.throwIfAborted();
                if (operation === 'delete_branch') mapping.beforeEffect!();
                const result = await program('git', [...config, ...args], {
                    cwd: mapping.cwd,
                    env: scoped,
                    signal,
                    timeoutMs: 120_000,
                    maxChars: 1024,
                    untilGone: true,
                });
                if (result.code !== 0 || result.error || result.timedOut) throw new BackendError('forbidden');
            }
        );
        if (operation === 'clone') {
            const local = (args: string[]) =>
                program('git', args, {
                    cwd: mapping.cloneDestination!,
                    env,
                    signal,
                    timeoutMs: 120_000,
                    maxChars: 1024,
                    untilGone: true,
                });
            if (input.server) await local(['remote', 'set-url', 'origin', `https://github.com/${repository}.git`]);
            // A repository with no commit has no files to check out.
            const head = await local(['rev-parse', '--verify', '--quiet', 'HEAD']);
            if (head.code !== 1) {
                const files = await local(['-c', 'core.hooksPath=/dev/null', 'checkout', '--quiet', 'HEAD']);
                if (files.code !== 0 || files.error || files.timedOut) throw new BackendError('forbidden');
            }
        }
    } catch {
        throw new BackendError('forbidden', 'Team Git operation failed');
    }
}
/** Backend REST operation, independent of worker filesystem/provider state. Only an explicitly supplied PR description is accepted. */
export function createTeamPullRequest(
    github: BackendGitHub,
    issuer: TeamGitHubIssuer,
    worker: BackendPrincipal,
    authorization: string,
    input: { title: string; body: string; head: string; base: string },
    request?: typeof fetch,
    current?: () => void | Promise<void>
): Promise<void> {
    if (
        !input ||
        typeof input !== 'object' ||
        Object.keys(input).some(key => !['title', 'body', 'head', 'base'].includes(key)) ||
        !['title', 'body', 'head', 'base'].every(key => typeof input[key as keyof typeof input] === 'string') ||
        !input.title.trim() ||
        input.title.length > 256 ||
        input.body.length > 65_536 ||
        ![input.head, input.base].every(ref => /^[a-z\d][a-z\d/_-]{0,200}$/i.test(ref))
    )
        throw new BackendError('invalid');
    return github.execute(worker, authorization, issuer, async (token, context) => {
        await current?.();
        if (context.operation !== 'create_pull_request') throw new BackendError('forbidden');
        const api = new GitHubApi({ tokens: tokensFor(context.repository, token), ...(request && { fetch: request }) });
        const [owner, name] = context.repository.split('/');
        try {
            await api.repository(owner, name, async call => {
                const response = await call('POST', `/repos/${owner}/${name}/pulls`, input);
                if (response.status !== 201) throw new BackendError('forbidden');
            });
        } finally {
            api.stop();
        }
    });
}

/** Backend REST operation, independent of worker filesystem/provider state. Only an exact 40-digit SHA-pinned merge is accepted. */
export async function mergeTeamPullRequest(
    github: BackendGitHub,
    issuer: TeamGitHubIssuer,
    worker: BackendPrincipal,
    authorization: string,
    input: MergeGitHubPullRequestInput,
    request?: typeof fetch,
    current?: () => void | Promise<void>
): Promise<{ sha: string }> {
    if (
        !input ||
        typeof input !== 'object' ||
        Object.keys(input).some(key => !['number', 'sha', 'method'].includes(key)) ||
        !Number.isSafeInteger(input.number) ||
        input.number <= 0 ||
        typeof input.sha !== 'string' ||
        !COMMIT_SHA.test(input.sha) ||
        (input.method !== 'merge' && input.method !== 'squash' && input.method !== 'rebase')
    )
        throw new BackendError('invalid');

    type MergeOutcome = { ok: true; sha: string } | { ok: false; error: BackendError };
    let outcome: MergeOutcome | undefined;
    const merge = async (token: string, context: { repository: string; operation: string }): Promise<MergeOutcome> => {
        await current?.();
        if (context.operation !== 'merge_pull_request') throw new BackendError('forbidden');
        const api = new GitHubApi({ tokens: tokensFor(context.repository, token), ...(request && { fetch: request }) });
        const [owner, name] = context.repository.split('/');
        try {
            const merged = await mergeGitHubPullRequest(api, { owner, name }, input);
            return { ok: true, sha: merged.sha };
        } catch (error) {
            if (error instanceof CommandError && error.code === 'conflict' && !accessProblemOf(error)) {
                return { ok: false, error: new BackendError('conflict', error.message) };
            }
            throw new BackendError('forbidden');
        } finally {
            api.stop();
        }
    };
    try {
        await github.execute(worker, authorization, issuer, async (token, context) => {
            outcome = await merge(token, context);
        });
    } catch (error) {
        if (!outcome) throw error;
        // GitHub gave its answer, and to call a merge failed would have it done again. The token ends by itself within the hour.
        console.error('A GitHub token of an Organization could not be revoked');
    }
    if (!outcome) throw new BackendError('forbidden');
    if (!outcome.ok) throw outcome.error;
    return { sha: outcome.sha };
}

/** Read-only backend GraphQL readiness check, bound to the repository's opt-in merge grant and a read-only token. */
export async function readTeamPullRequestMergeReadiness(
    github: BackendGitHub,
    issuer: TeamGitHubIssuer,
    worker: BackendPrincipal,
    authorization: string,
    input: { number: number },
    request?: typeof fetch,
    current?: () => void | Promise<void>
): Promise<PullRequestMergeReadiness> {
    if (
        !input ||
        typeof input !== 'object' ||
        Object.keys(input).some(key => key !== 'number') ||
        !Number.isSafeInteger(input.number) ||
        input.number <= 0
    )
        throw new BackendError('invalid');

    return github.execute(worker, authorization, issuer, async (token, context) => {
        await current?.();
        if (context.operation !== 'read_merge_readiness') throw new BackendError('forbidden');
        const api = new GitHubApi({ tokens: tokensFor(context.repository, token), ...(request && { fetch: request }) });
        const [owner, name] = context.repository.split('/');
        try {
            return await readGitHubPullRequestMergeReadiness(api, { owner, name }, { number: input.number });
        } finally {
            api.stop();
        }
    });
}

/** Local preflight never uses a credential; the authenticated transport checks remote HEAD separately */
export async function checkTeamPush(cwd: string, expected: string, program = runProgram): Promise<string> {
    if (!expected) throw new BackendError('forbidden');
    const env = teamGitEnv(
        Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined))
    );
    const result = await program('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], {
        cwd,
        env,
        timeoutMs: 10_000,
        maxChars: 4096,
        untilGone: true,
    });
    if (result.code !== 0 || result.error || result.timedOut || result.stdout.trim() !== expected)
        throw new BackendError('forbidden');
    return expected;
}
