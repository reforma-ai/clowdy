import { CommandError, invalid, unavailable } from '../errors';
import { graphql, UNREADABLE } from '../github/api';
import { asArray, checksOf, GITHUB_CHECKS_QUERY, parsePullRequestChecks } from './ciRuns';
import { asObject, asString } from './pullRequestRollup';
import {
    GITHUB_INTEGRATION_TRIAGE_QUERY,
    type PullRequestTriageDetails,
    parseGitHubPullRequestTriageNode,
} from './pullRequestTriage';

import type { GitChecks, GitHubRepo } from '@clowdy/protocol';
import type { GitHubApi, GitHubCall } from '../github/api';

export interface PullRequestMergeReadiness {
    details: PullRequestTriageDetails;
    checks?: GitChecks;
}

/**
 * Parses `GITHUB_CHECKS_QUERY` results for an open pull request pinned to `expectedHeadCommit`.
 * Returns `undefined` (unknown) when checks cannot be verified cleanly or head drifted, never `state: 'none'`.
 */
function checksForOpenHead(prNode: unknown, expectedNumber: number, expectedHeadCommit: string): GitChecks | undefined {
    const pr = asObject(prNode);
    if (!pr || pr.number !== expectedNumber || pr.state !== 'OPEN') return undefined;
    if (asString(pr.headRefOid) !== expectedHeadCommit) return undefined;

    const commit = asObject(asObject(asArray(asObject(pr.commits)?.nodes)[0])?.commit);
    if (!commit || !('statusCheckRollup' in commit)) return undefined;
    if (asString(commit.oid) !== expectedHeadCommit) return undefined;

    const snapshot = parsePullRequestChecks(pr);
    if (!snapshot || snapshot.closed || snapshot.commit !== expectedHeadCommit) return undefined;

    if (commit.statusCheckRollup === null) return checksOf(snapshot);

    const rollup = asObject(commit.statusCheckRollup);
    const contexts = asObject(rollup?.contexts);
    if (!rollup || !contexts || !Array.isArray(contexts.nodes)) return undefined;
    // Null nodes indicate partially unreadable check/status entries (for example missing Commit statuses access).
    if (contexts.nodes.some(node => node === null || node === undefined)) return undefined;

    const checks = checksOf(snapshot);
    // A non-null statusCheckRollup with zero readable jobs cannot be reported as `none`.
    if (checks.state === 'none') return undefined;

    const rollupState = asString(rollup.state);
    // A non-null rollup must explicitly report SUCCESS to treat positive check nodes as passing.
    if (checks.state === 'passing' && rollupState !== 'SUCCESS') return undefined;
    if ((rollupState === 'FAILURE' || rollupState === 'ERROR') && checks.state !== 'failing') return undefined;

    return checks;
}

async function readChecksForHead(
    call: GitHubCall,
    repo: Pick<GitHubRepo, 'owner' | 'name'>,
    number: number,
    headCommit: string,
    signal: AbortSignal | undefined
): Promise<GitChecks | undefined> {
    let result: Awaited<ReturnType<typeof graphql>>;
    try {
        result = await graphql(call, GITHUB_CHECKS_QUERY, {
            owner: repo.owner,
            name: repo.name,
            number,
        });
    } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof CommandError) return undefined;
        throw error;
    }
    signal?.throwIfAborted();
    if (result.errors.length > 0) return undefined;
    return checksForOpenHead(asObject(result.data?.repository)?.pullRequest, number, headCommit);
}

/**
 * Reads pull request triage details and current-head checks through GitHub's GraphQL API using a read-only
 * integration credential (no `viewer` field). Fails closed on details GraphQL errors and omits `checks` for
 * closed/draft pull requests, head drift, or unavailable check reads (returning unknown instead of `none`).
 */
export async function readGitHubPullRequestMergeReadiness(
    api: GitHubApi,
    repo: Pick<GitHubRepo, 'owner' | 'name'>,
    input: { number: number },
    signal?: AbortSignal
): Promise<PullRequestMergeReadiness> {
    signal?.throwIfAborted();
    if (!input || typeof input !== 'object' || !Number.isSafeInteger(input.number) || input.number <= 0)
        throw invalid('Pull request number is not valid');

    return api.repository(
        repo.owner,
        repo.name,
        async call => {
            const { data, errors } = await graphql(call, GITHUB_INTEGRATION_TRIAGE_QUERY, {
                owner: repo.owner,
                name: repo.name,
                number: input.number,
            });
            signal?.throwIfAborted();
            if (errors.length > 0) throw unavailable(UNREADABLE);

            const repository = asObject(data?.repository);
            const details = repository ? parseGitHubPullRequestTriageNode(asObject(repository.pullRequest)) : undefined;
            if (!details || details.number !== input.number) throw unavailable(UNREADABLE);

            if (details.state !== 'open' || !details.headCommit) return { details };

            const checks = await readChecksForHead(call, repo, input.number, details.headCommit, signal);
            return checks ? { details, checks } : { details };
        },
        signal
    );
}
