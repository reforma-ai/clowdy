import * as m from '@clowdy/i18n/messages';

import { browserStorage, type KeyValueStorage, readStored, writeStored } from '../../stores/storage';
import { NO_ACCESS } from '../backends/backendsStore';

import type { BackendGitHubGrant, BackendGitHubOperation } from '@clowdy/protocol';

/**
 * The GitHub identity a chat of a Space uses for the moves to GitHub in Changes: `personal` is Git and `gh` on this computer, with the account signed in
 * there; `team` is the team's GitHub App, through the backend, for the one repository of the chat's folder.
 */
export type GitHubIdentityChoice = 'personal' | 'team';

/** The operations the backend runs with the team's GitHub App from Changes. */
export type TeamGitHubOperation = Exclude<BackendGitHubOperation, 'clone'>;

export const TEAM_OPERATIONS: readonly TeamGitHubOperation[] = ['fetch', 'push', 'create_pull_request'];

export const TEAM_OPERATION_LABELS: Record<TeamGitHubOperation, string> = {
    get fetch() {
        return m.desktop_git_github_fetch();
    },
    get push() {
        return m.desktop_git_github_push();
    },
    get create_pull_request() {
        return m.desktop_git_github_create_pull_request();
    },
};

export const IDENTITY_LABELS: Record<GitHubIdentityChoice, string> = {
    get personal() {
        return m.desktop_git_github_personal();
    },
    get team() {
        return m.desktop_git_github_team();
    },
};

export const NOT_OWNER = 'Only the machine owner can use their own account';
export const OWNER_UNCONFIRMED = "Couldn't confirm the machine owner";
export const TEAM_UPSTREAM = "Upstream isn't tracked after a team push";
export const TEAM_PR_STATUS = "Pull request status isn't available with the team app";
export const CHOOSE_IDENTITY = 'Choose a GitHub identity';
export const FOLDER_UNKNOWN = "Couldn't find the chat's Space folder";
export const CHECKING_IDENTITY = 'Checking the GitHub identity';
export const IDENTITY_UNREADABLE = "Couldn't read the GitHub identity";
export const NOT_WITH_TEAM = 'Not available with the team GitHub App';
export const PUSH_CURRENT_ONLY = 'The team GitHub App pushes only the checked-out branch';

/**
 * `owner/name` in lower case for a github.com address of a repository (`https://github.com/o/n.git`, `git@github.com:o/n.git`,
 * `ssh://git@github.com/o/n`), else undefined: another host, or no repository path.
 */
export function gitHubRepositoryOf(url: string | undefined): string | undefined {
    if (!url) return undefined;
    const trimmed = url.trim();
    const scp = /^[\w.-]+@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(trimmed);
    if (scp) return `${scp[1]}/${scp[2]}`.toLowerCase();
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        return undefined;
    }
    if (!['https:', 'http:', 'ssh:', 'git:'].includes(parsed.protocol)) return undefined;
    if (parsed.hostname.toLowerCase() !== 'github.com' && parsed.hostname.toLowerCase() !== 'www.github.com')
        return undefined;
    const parts = parsed.pathname
        .replace(/\/+$/, '')
        .replace(/\.git$/i, '')
        .split('/')
        .filter(Boolean);
    if (parts.length !== 2) return undefined;
    return `${parts[0]}/${parts[1]}`.toLowerCase();
}

/** The grant of exactly that repository, when it still allows anything. */
export function grantOf(grants: readonly BackendGitHubGrant[], repository: string): BackendGitHubGrant | undefined {
    const grant = grants.find(candidate => candidate.repository.toLowerCase() === repository);
    return grant && grant.operations.length > 0 ? grant : undefined;
}

/** Why the team identity cannot be used for the repository at all, or undefined when a grant exists. */
export function teamUnavailable(repository: string, grant: BackendGitHubGrant | undefined): string | undefined {
    return grant ? undefined : `Your team has no GitHub App access to ${repository}`;
}

/** Why one operation cannot run with the team identity, or undefined when the grant allows it. */
export function teamOperationReason(
    operation: TeamGitHubOperation,
    repository: string,
    grant: BackendGitHubGrant | undefined
): string | undefined {
    if (!grant) return teamUnavailable(repository, grant);
    if (grant.operations.includes(operation)) return undefined;
    return operation === 'create_pull_request'
        ? `Your team can't create pull requests in ${repository}`
        : `Your team has no ${operation} access to ${repository}`;
}

/** What a refusal of the backend's execute route means to the person. Never followed by another try. */
export function teamRefusalWords(
    operation: TeamGitHubOperation,
    repository: string,
    status: number,
    message: string
): string {
    // The backend's own words for a refusal that is not the grant (a Git operation that failed) are shown as they are; the generic refusal means the grant.
    if (status === 403 && (!message || message === NO_ACCESS)) {
        return operation === 'create_pull_request'
            ? `Your team can't create pull requests in ${repository}`
            : `Your team has no ${operation} access to ${repository}`;
    }
    if (status === 0) return m.desktop_connections_can_t_reach_the_backend();
    return message || 'The team GitHub App could not do it';
}

const PREFERENCE_PREFIX = 'clowdy:github-identity:';

/** The identity the person picked for one backend chat on this device, remembered apart from the chat's creation identity. */
export class GitHubIdentityPreferences {
    readonly #storage: KeyValueStorage | undefined;

    constructor(storage: KeyValueStorage | undefined = browserStorage()) {
        this.#storage = storage;
    }

    read(backendId: string, chatId: string): GitHubIdentityChoice | undefined {
        const value = readStored(this.#storage, `${PREFERENCE_PREFIX}${backendId}:${chatId}`);
        return value === 'team' || value === 'personal' ? value : undefined;
    }

    write(backendId: string, chatId: string, choice: GitHubIdentityChoice): void {
        writeStored(this.#storage, `${PREFERENCE_PREFIX}${backendId}:${chatId}`, choice);
    }
}
