import { useEffect } from 'react';

import { useProjectState } from '../../stores';
import { useProjectWorktreeFolders } from '../worktrees/useProjectWorktrees';

import type { FolderWorktrees } from '@clowdy/protocol';

/** Read only while enabled, and refresh after folder Git changes, chat/workspace changes, and focus. */
export function useSidebarWorktrees(enabled: boolean): FolderWorktrees[] | undefined {
    const project = useProjectState();
    const projectId = project.id;
    const { folders: read, reload } = useProjectWorktreeFolders(projectId, enabled);
    const links = enabled
        ? JSON.stringify(
              [...project.chats.values()]
                  .filter(chat => chat.workspace)
                  .map(chat => [
                      chat.id,
                      chat.archivedAt,
                      chat.workspace?.id,
                      chat.workspace?.ready,
                      chat.workspace?.path,
                  ])
          )
        : '';
    const folders = enabled ? JSON.stringify(project.project.folders.map(folder => [folder.id, folder.path])) : '';
    useEffect(() => {
        if (enabled) void reload();
    }, [enabled, reload, links, folders]);
    return enabled ? read : undefined;
}
