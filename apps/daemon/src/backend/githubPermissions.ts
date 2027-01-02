import type { BackendGitHubOperation } from '@clowdy/protocol';

export type InternalGitHubOperation =
    | BackendGitHubOperation
    | 'delete_branch'
    | 'read_merge_readiness'
    | 'read_pull_requests'
    | 'comment_pull_request';

export interface GitHubPermissions {
    contents?: 'read' | 'write';
    pull_requests?: 'read' | 'write';
    checks?: 'read';
    actions?: 'read';
}

/** What a token of each operation may do, and nothing more. */
export const OPERATION_PERMISSIONS: Record<InternalGitHubOperation, GitHubPermissions> = {
    clone: { contents: 'read' },
    fetch: { contents: 'read' },
    push: { contents: 'write' },
    delete_branch: { contents: 'write' },
    merge_pull_request: { contents: 'write' },
    // GitHub refuses a pull request between branches the token cannot read.
    create_pull_request: { contents: 'read', pull_requests: 'write' },
    comment_pull_request: { pull_requests: 'write' },
    read_pull_requests: { pull_requests: 'read' },
    read_merge_readiness: { contents: 'read', pull_requests: 'read', checks: 'read', actions: 'read' },
};

/** What an administrator has to have allowed for each operation, one of these. Who may open pull requests may also read and comment on them. */
export const REQUIRED_GRANT: Record<InternalGitHubOperation, BackendGitHubOperation[]> = {
    clone: ['clone'],
    fetch: ['fetch'],
    push: ['push'],
    delete_branch: ['push'],
    merge_pull_request: ['merge_pull_request'],
    read_merge_readiness: ['merge_pull_request'],
    create_pull_request: ['create_pull_request'],
    comment_pull_request: ['create_pull_request'],
    read_pull_requests: ['create_pull_request', 'merge_pull_request'],
};

const keyOf = (permissions: object) => JSON.stringify(Object.entries(permissions).sort());
const KNOWN = new Set(Object.values(OPERATION_PERMISSIONS).map(keyOf));

/** Whether the permissions are exactly those of an operation. */
export const isOperationPermissions = (permissions: object): boolean => KNOWN.has(keyOf(permissions));
