import * as m from '@clowdy/i18n/messages';

import { displayError } from '../../shared/i18nDaemon';
import { samePath } from './workspaceChoice';

import type { ChatWorkspace, FolderId, ProjectId } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';

/** Registers an existing Git worktree so the panels can address it by workspace ID. */
export async function openWorktreeWorkspace(
    transport: Transport,
    projectId: ProjectId,
    folderId: FolderId,
    path: string
): Promise<ChatWorkspace> {
    const result = await transport.command({ type: 'workspace.open', projectId, folderId, path });
    if (!result.ok) throw new Error(displayError(result.error));

    const { workspace } = result.data as { workspace?: ChatWorkspace };
    if (!workspace?.ready || workspace.folderId !== folderId || !samePath(workspace.path, path))
        throw new Error(m.desktop_conversation_couldn_t_open_this_path());
    return workspace;
}
