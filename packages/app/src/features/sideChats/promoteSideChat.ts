import { when } from 'mobx';

import { folderById } from '../agents/agentTree';
import { worktreeKey } from '../agents/worktreeCards';
import { perform } from '../chats/commands';
import { closeWithLastTab } from '../sidePanel/closeWithLastTab';
import { worktreeCache } from '../worktrees/worktreeCache';

import type { Chat } from '@clowdy/protocol';
import type { ProjectState, RootStore } from '../../stores';
import type { SideChatsStore } from './sideChatsStore';

const promoting = new Set<string>();

/**
 * Moves a side chat out of Ask into the main chat list, retaining its worktree, folder, history and threads.
 * Removes its Ask tab without archiving, opens the chat in the main pane, and hides floating Ask (or closes docked Ask if empty).
 */
export async function promoteSideChat(
    root: RootStore,
    store: SideChatsStore,
    project: ProjectState,
    chat: Chat,
    options: { daemonId?: string; docked: boolean; onClose: () => void }
): Promise<boolean> {
    if (promoting.has(chat.id)) return false;
    promoting.add(chat.id);
    try {
        const result = await perform(root, { type: 'chat.promote', chatId: chat.id }, options.daemonId);
        if (!result.ok) return false;

        await when(() => project.chats.get(chat.id)?.sideChat !== true, { timeout: 3000 }).catch(() => undefined);

        store.close(chat.id);

        const ui = root.projectUi(root.uiProjectIdFor(project.id));
        const current = project.chats.get(chat.id) ?? chat;
        if (current.workspace) {
            ui.expandWorktree(worktreeKey(current.workspace.folderId, current.workspace.path));
            const transport = options.daemonId
                ? root.daemons.transportOf(options.daemonId)
                : root.transportFor({ projectId: project.id, chatId: current.id });
            const folders = worktreeCache(transport).projects.entry(project.id).value.folders;
            const actual = folders
                ?.flatMap(entry => entry.worktrees)
                .find(tree => tree.workspaceId === current.workspace?.id);
            if (actual) ui.expandWorktree(worktreeKey(current.workspace.folderId, actual.path));
        } else {
            const folder = folderById(project.project.folders, current.folderId);
            if (folder) ui.expandWorktree(worktreeKey(folder.id, folder.path));
        }

        if (!options.docked) {
            if (store.visible) store.toggle();
        } else if (store.tabs.length === 0 && closeWithLastTab.enabled) {
            options.onClose();
        }

        ui.openChat(chat.id);
        return true;
    } finally {
        promoting.delete(chat.id);
    }
}
