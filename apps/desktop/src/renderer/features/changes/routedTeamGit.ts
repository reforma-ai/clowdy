import { backends } from '../backends/backendsStore';
import { gitHubRepositoryOf, grantOf, teamOperationReason } from './gitHubIdentityRules';

import type { BackendChat, BackendFolder, BackendGitHubGrant, BackendIdentity } from '@clowdy/protocol';
import type { Backends } from '../backends/backendsStore';
import type { ChatWorkspaceScope } from '../sidePanel/workspaceTarget';
import type { TeamPullRequest } from './gitHubIdentityGate';
import type { TeamGitHubOperation } from './gitHubIdentityRules';

/** One explicit action through the backend actor; never uses the worker's native Git credentials */
export async function executeRoutedTeamGit(
    workspace: ChatWorkspaceScope,
    operation: TeamGitHubOperation,
    pullRequest?: TeamPullRequest,
    store: Backends = backends
): Promise<void> {
    const target = workspace.target;
    const current = () => {
        const connection = store.connectionOf(target.connectionId);
        if (
            !workspace.isAvailable() ||
            !connection ||
            !store.connected.includes(connection) ||
            connection.backendId !== target.backendId ||
            connection.user?.id !== target.accountId
        )
            throw new Error('The selected backend account or workspace is unavailable');
    };
    if (!['fetch', 'push', 'create_pull_request'].includes(operation)) throw new Error('Team operation unavailable');
    if (
        operation === 'create_pull_request' &&
        (!pullRequest || !pullRequest.title.trim() || !pullRequest.head.trim() || !pullRequest.base.trim())
    )
        throw new Error('A title, head and base branch are required');
    if (operation !== 'create_pull_request' && pullRequest) throw new Error('Unexpected pull request');
    current();
    const path = `/v1/spaces/${encodeURIComponent(target.spaceId)}`;
    const identity = await store.request<BackendIdentity>(target.connectionId, 'GET', '/v1/identity');
    current();
    if (
        identity.backendId !== target.backendId ||
        identity.principal.kind !== 'client' ||
        identity.principal.userId !== target.accountId
    )
        throw new Error('The backend actor could not be verified');
    const { chat } = await store.request<{ chat: BackendChat }>(
        target.connectionId,
        'GET',
        `${path}/chats/${encodeURIComponent(target.chatId)}`
    );
    current();
    if (
        chat.id !== target.chatId ||
        chat.spaceId !== target.spaceId ||
        chat.machineId !== target.machineId ||
        chat.state !== 'ready' ||
        !chat.folderId
    )
        throw new Error('The chat Git folder could not be verified');
    const folders = await store.request<BackendFolder[]>(target.connectionId, 'GET', `${path}/folders`);
    current();
    const folder = folders.find(folder => folder.id === chat.folderId && folder.spaceId === target.spaceId);
    const repository = gitHubRepositoryOf(folder?.git?.url);
    if (!repository) throw new Error('The chat folder is not a verified GitHub repository');
    const grants = await store.request<BackendGitHubGrant[]>(target.connectionId, 'GET', `${path}/github`);
    current();
    const reason = teamOperationReason(
        operation,
        repository,
        grantOf(
            grants.filter(grant => grant.spaceId === target.spaceId),
            repository
        )
    );
    if (reason) throw new Error(reason);
    await store.request(target.connectionId, 'POST', `${path}/github/execute`, {
        identity: 'team',
        repository,
        machineId: target.machineId,
        chatId: target.chatId,
        folderId: folder!.id,
        operation,
        ...(pullRequest && { pullRequest }),
    });
    current();
}
