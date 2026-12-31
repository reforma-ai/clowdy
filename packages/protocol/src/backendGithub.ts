export type BackendGitHubOperation = 'clone' | 'fetch' | 'push' | 'create_pull_request' | 'merge_pull_request';
export interface BackendGitHubGrant {
    spaceId: string;
    repository: string;
    installationId: number;
    repositoryId: number;
    operations: BackendGitHubOperation[];
    revision: number;
}
