export type BackendGitHubOperation = 'clone' | 'fetch' | 'push' | 'create_pull_request' | 'merge_pull_request';
export interface BackendGitHubGrant {
    spaceId: string;
    repository: string;
    installationId: number;
    repositoryId: number;
    operations: BackendGitHubOperation[];
    revision: number;
}

/** What an administrator chooses for a repository, each with the operations it allows. */
export const GITHUB_ACCESS_LEVELS = {
    off: [],
    read: ['clone', 'fetch'],
    push: ['clone', 'fetch', 'push', 'create_pull_request'],
    merge: ['clone', 'fetch', 'push', 'create_pull_request', 'merge_pull_request'],
} as const satisfies Record<string, readonly BackendGitHubOperation[]>;
export type GitHubAccessLevel = keyof typeof GITHUB_ACCESS_LEVELS;

/** The level that allows exactly these operations. `custom`: none does, as a grant made through the API can. */
export function gitHubAccessLevelOf(operations: readonly BackendGitHubOperation[]): GitHubAccessLevel | 'custom' {
    const given = new Set(operations);
    const levels = Object.entries(GITHUB_ACCESS_LEVELS) as [GitHubAccessLevel, readonly BackendGitHubOperation[]][];
    return (
        levels.find(
            ([, allowed]) => allowed.length === given.size && allowed.every(operation => given.has(operation))
        )?.[0] ?? 'custom'
    );
}

/**
 * The answer of `GET /v1/spaces/:space/folders/:folder/github` for an administrator: what a grant for the repository of the folder needs and what the App may do there
 * (`operations`), or why there is no such access. `not_bound`: no installation is connected to the Organization.
 */
export type BackendFolderGitHub =
    | { repository: string; installationId: number; repositoryId: number; operations: BackendGitHubOperation[] }
    | {
          repository: string;
          reason: 'not_configured' | 'not_bound' | 'not_installed' | 'not_covered' | 'unavailable';
      };
