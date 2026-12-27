import { mainFolder } from '@clowdy/protocol';

import { newChatDefaults } from '../chats/newChatDefaults';
import { groupFolderOf, resolveSelection, visibleChats } from './agentTree';

import type { ChatWorkspace, FolderId, ProjectFolder } from '@clowdy/protocol';
import type { ProjectState, ProjectUi, RootStore } from '../../stores';

/** A folder action starts in its checkout; the shortcut uses the open chat's place. */
export function openNewChat(
    project: ProjectState | undefined,
    ui: ProjectUi,
    folderId?: FolderId,
    daemonId: string | null = null
): void {
    if (folderId === undefined && ui.checkout) {
        const { folder, workspace, daemonId } = ui.checkout;
        if (project?.project.folders.some(candidate => candidate.id === folder.id))
            openNewChatIn(project, ui, folder, workspace, daemonId);
        return;
    }
    if (!project) {
        if (ui.draft && folderId === undefined) ui.showChat();
        else
            ui.openDraft(
                [],
                null,
                folderId === undefined && newChatDefaults.worktree === 'new' ? { mode: 'new' } : null,
                null,
                daemonId
            );
        return;
    }

    const { chats, runs } = project;
    const main = mainFolder(project.project).id;
    if (folderId !== undefined) {
        ui.openDraft([], folderId === main ? null : folderId, null, null, daemonId);
        return;
    }
    // Reopening the new-chat page must keep its chosen place, including when
    // the shortcut is used before the first message has created a chat.
    if (ui.draft) {
        ui.showChat();
        return;
    }
    const { chat } = resolveSelection(
        chats,
        visibleChats(project.chatList, ui.chatOrder),
        runs,
        ui.chatId,
        ui.runId,
        ui.draft
    );
    const activeFolder = chat && groupFolderOf(chats, project.project.folders, chat.id);
    const target = folderId ?? activeFolder ?? main;
    const workspace = activeFolder === target ? chat?.workspace : undefined;

    ui.openDraft(
        [],
        target === main ? null : target,
        newChatDefaults.worktree === 'new'
            ? { mode: 'new' }
            : newChatDefaults.worktree === 'current' && workspace?.folderId === target
              ? { mode: 'existing', path: workspace.path }
              : null,
        null,
        daemonId
    );
}

/**
 * A new chat in a place that was named, the chat's own folder or worktree (the folder's menu and the worktree chip under the message box): the main folder's chat has no folder of
 * its own, and a worktree that exists is chosen by its path. The folder's own checkout is no worktree to choose.
 */
export function openNewChatIn(
    project: Pick<ProjectState, 'project'>,
    ui: Pick<ProjectUi, 'openDraft'>,
    folder: ProjectFolder,
    workspace: Pick<ChatWorkspace, 'path'> | undefined,
    daemonId: string | null = null
): void {
    ui.openDraft(
        [],
        folder.id === mainFolder(project.project).id ? null : folder.id,
        workspace ? { mode: 'existing', path: workspace.path } : null,
        null,
        daemonId
    );
}

/** All Space entry points start beside the active place, including an unavailable device. */
export function startNewChat(
    root: Pick<RootStore, 'selectedProjectId' | 'selectedProject' | 'ui'> & {
        activePlaceBinding?: RootStore['activePlaceBinding'];
        resolveDaemonId?: RootStore['resolveDaemonId'];
        daemons?: Pick<RootStore['daemons'], 'primaryId'>;
    }
): void {
    if (!root.selectedProjectId) return;
    const ui = root.ui.forProject(root.selectedProjectId);
    const binding = root.activePlaceBinding?.(root.selectedProjectId);
    const daemonId =
        binding?.daemonId ??
        ui.draftDaemonId ??
        ui.checkout?.daemonId ??
        root.resolveDaemonId?.({
            projectId: root.selectedProjectId,
            chatId: ui.chatId,
            runId: ui.runId,
        });
    const otherDevice = Boolean(daemonId && daemonId !== root.daemons?.primaryId);
    root.ui.closeSettings();
    openNewChat(
        binding ? binding.state : otherDevice ? undefined : root.selectedProject,
        ui,
        undefined,
        binding ? (binding.isLocal ? null : binding.daemonId) : otherDevice ? daemonId! : null
    );
}
