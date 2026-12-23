import { CommandError, conflict } from '../errors';
import { GITHUB_INSTALL_URL, GitHubAppError } from './appAuth';

import type { GitHubAccessDetails } from '@clowdy/protocol';
import type { GitHubAppAuth } from './appAuth';

/**
 * What the daemon's GitHub consumers (source control API calls and the Git transport) may ask of the GitHub App connection. The token
 * only ever reaches the callback: it is never returned from a route, written to a log, put in a URL, a config file or an environment.
 * `withRepositoryToken` checks a short-lived cached grant of that repository and throws `GitHubAppError('denied')` when it is not granted,
 * `'login_required'` when no account is connected and `'unavailable'` when GitHub cannot be asked.
 */
export type GitHubTokens = Pick<GitHubAppAuth, 'withRepositoryToken' | 'withAccountToken' | 'checkRepository'> &
    Partial<Pick<GitHubAppAuth, 'invalidateRepositoryGrant'>>;

const WORDS: Record<GitHubAccessDetails['github'], (repo: string) => string> = {
    login_required: () => 'Connect GitHub to use this repository',
    grant_required: repo => `Grant Clowdy access to ${repo} on GitHub`,
    unavailable: () => "GitHub didn't answer",
};

/**
 * The error a built-in GitHub operation fails with when the App connection refused it, with `GitHubAccessDetails` for the UI: `conflict` for a missing
 * login or grant (the user can act), `unavailable` when GitHub could not be asked. Any other error is returned as it was.
 */
export function gitHubAccessError(error: unknown, owner?: string, name?: string): unknown {
    if (!(error instanceof GitHubAppError)) return error;

    const github: GitHubAccessDetails['github'] =
        error.code === 'login_required' ? 'login_required' : error.code === 'denied' ? 'grant_required' : 'unavailable';
    const details: GitHubAccessDetails = {
        github,
        ...(owner !== undefined && name !== undefined && { owner, name }),
        installUrl: GITHUB_INSTALL_URL,
    };
    const message = WORDS[github](owner !== undefined && name !== undefined ? `${owner}/${name}` : 'this repository');

    return github === 'unavailable' ? new CommandError('unavailable', message, details) : conflict(message, details);
}
