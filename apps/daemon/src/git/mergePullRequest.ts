import { CommandError, conflict, invalid, unavailable } from '../errors';
import { failureMessage } from '../github/api';
import { asObject, asString } from './pullRequestRollup';

import type { GitHubRepo } from '@clowdy/protocol';
import type { GitHubApi, GitHubCall } from '../github/api';

const COMMIT_SHA = /^[0-9a-f]{40}$/;

export type GitHubPullRequestMergeMethod = 'merge' | 'squash' | 'rebase';

export interface MergeGitHubPullRequestInput {
    number: number;
    sha: string;
    method: GitHubPullRequestMergeMethod;
}

/**
 * Merges a GitHub pull request at an exact reviewed commit SHA through GitHub's REST API.
 * Used by both the account GitHub App token path and the Team GitHub App installation path.
 * Never passes GitHub's raw error text or credentials to callers and never bypasses GitHub protections.
 */
export async function mergeGitHubPullRequest(
    api: GitHubApi,
    repo: Pick<GitHubRepo, 'owner' | 'name'>,
    input: MergeGitHubPullRequestInput,
    signal?: AbortSignal
): Promise<{ sha: string }> {
    signal?.throwIfAborted();
    if (!input || typeof input !== 'object') throw invalid('Pull request merge request is not valid');
    if (!Number.isSafeInteger(input.number) || input.number <= 0) throw invalid('Pull request number is not valid');
    if (typeof input.sha !== 'string' || !COMMIT_SHA.test(input.sha))
        throw invalid('Pull request commit SHA is not valid');
    if (input.method !== 'merge' && input.method !== 'squash' && input.method !== 'rebase')
        throw invalid('Merge method is not valid');

    return api.repository(
        repo.owner,
        repo.name,
        async call => {
            const path = `/repos/${repo.owner}/${repo.name}/pulls/${input.number}/merge`;
            let response: Awaited<ReturnType<GitHubCall>>;
            try {
                response = await call('PUT', path, {
                    sha: input.sha,
                    merge_method: input.method,
                });
            } catch (error) {
                signal?.throwIfAborted();
                if (error instanceof CommandError) throw unavailable('GitHub did not confirm the merge');
                throw error;
            }
            signal?.throwIfAborted();
            if (response.rateLimited) throw unavailable(failureMessage(response));
            if (response.status === 405) throw conflict('GitHub refused to merge the pull request');
            if (response.status === 409) throw conflict('Pull request head changed or has merge conflicts');
            if (response.status === 422) throw conflict('GitHub did not accept the pull request merge');
            if (response.status === 404) throw unavailable('Pull request was not found on GitHub');
            if (response.status === 403 || response.status >= 500) throw unavailable(failureMessage(response));
            if (response.status !== 200) throw unavailable('GitHub did not confirm the merge');

            const body = asObject(response.body);
            const sha = asString(body?.sha);
            if (body?.merged !== true || !sha || !COMMIT_SHA.test(sha))
                throw unavailable('GitHub did not confirm the merge');
            return { sha };
        },
        signal
    );
}
