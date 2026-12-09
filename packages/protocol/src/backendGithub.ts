/** Explicit selection per operation; personal credentials never enter the backend. */
export type BackendGitHubIdentity = 'personal' | 'team';
export type BackendGitHubOperation = 'clone' | 'fetch' | 'push' | 'create_pull_request';
export interface BackendGitHubGrant {
    spaceId: string;
    repository: string;
    installationId: number;
    repositoryId: number;
    operations: BackendGitHubOperation[];
    revision: number;
}
/** Not a GitHub credential: redeemable once by the named worker in the trusted executor. */
export interface BackendGitHubAuthorization {
    authorization: string;
    expiresAt: number;
    machineId: string;
    operation: BackendGitHubOperation;
    repository: string;
}
