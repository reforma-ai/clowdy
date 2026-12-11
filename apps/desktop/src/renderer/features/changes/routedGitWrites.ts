import { selectedWorkspaceTransport } from '../../daemon/selectedWorkspaceTransport';

import type { ChatWorkspaceScope } from '../sidePanel/workspaceTarget';

/** Compatibility for the commit form while it adopts the shared selected-workspace context */
export function routedGitWrites(workspace: ChatWorkspaceScope) {
    const transport = selectedWorkspaceTransport(workspace);
    return {
        commitGit: workspace.target.operations?.includes('chat-git-commit') ? transport.commitGit : undefined,
        discardGit: workspace.target.operations?.includes('chat-git-discard') ? transport.discardGit : undefined,
    };
}
