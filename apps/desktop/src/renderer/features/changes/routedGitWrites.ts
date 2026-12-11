import { TransportError } from '../../daemon/transport';

import type { Transport } from '../../daemon/transport';
import type { ChatWorkspaceScope } from '../sidePanel/workspaceTarget';

/** Fixed methods only, pinned to the binding; a lost response must never replay a write */
export function routedGitWrites(workspace: ChatWorkspaceScope) {
    const { target } = workspace;
    const writes =
        target.bindingChatId &&
        target.transport.chatGitSelectedWrites?.(target.spaceId, target.chatId, {
            projectId: target.projectId,
            chatId: target.bindingChatId,
            folderId: target.place.folder.id,
            workspaceId: target.place.workspace?.id ?? null,
        });
    let busy = false;
    const guard =
        <A extends unknown[], R>(write: (...args: A) => Promise<R>) =>
        async (...args: A) => {
            if (!workspace.isAvailable()) throw new Error('Workspace changed; reopen Changes before continuing');
            if (busy) throw new Error('A Git operation is already running');
            busy = true;
            try {
                const result = await write(...args);
                if (!workspace.isAvailable()) throw new Error('Workspace disconnected');
                return result;
            } catch (error) {
                if (
                    !workspace.isAvailable() ||
                    !(error instanceof TransportError) ||
                    [0, 502, 503, 504].includes(error.status ?? 0)
                )
                    throw new Error(
                        'Git outcome is uncertain after the connection was lost. Refresh the worktree before trying again'
                    );
                throw error;
            } finally {
                busy = false;
            }
        };
    return {
        commitGit: writes && target.operations?.includes('chat-git-commit') ? guard(writes.commitGit) : undefined,
        discardGit: writes && target.operations?.includes('chat-git-discard') ? guard(writes.discardGit) : undefined,
    } satisfies Partial<Pick<Transport, 'commitGit' | 'discardGit'>>;
}
