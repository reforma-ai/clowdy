import { mainFolder } from '@clowdy/protocol';

import { fallbackNewChatWorkspace, newChatDefaults } from '../chats/newChatDefaults';
import { groupFolderOf, resolveSelection, visibleChats } from './agentTree';

import type { ChatWorkspace, ChatWorkspaceChoice, FolderId, ProjectFolder } from '@clowdy/protocol';
import type { ProjectState, ProjectUi, RootStore } from '../../stores';

/** A folder action starts in its checkout; the shortcut uses the open chat's place. */
export function openNewChat(
    project: ProjectState | undefined,
    ui: ProjectUi,
    folderId?: FolderId,
    daemonId?: string | null
): void {
    if (folderId === undefined && ui.checkout) {
        const { folder, workspace, daemonId } = ui.checkout;
        if (project?.project.folders.some(candidate => candidate.id === folder.id))
            openNewChatIn(project, ui, folder, workspace, daemonId);
        return;
    }
    if (!project) {
        if (ui.draft && folderId === undefined) ui.showChat();
        else {
            const workspace = folderId === undefined ? fallbackNewChatWorkspace() : null;
            ui.openDraft([], null, workspace, null, daemonId, {
                automaticWorkspace: workspace?.mode === 'new',
            });
        }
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

    const nextWorkspace: ChatWorkspaceChoice | null =
        newChatDefaults.worktree === 'new'
            ? { mode: 'new' }
            : newChatDefaults.worktree === 'main'
              ? null
              : chat && activeFolder === target
                ? workspace?.folderId === target
                    ? { mode: 'existing', path: workspace.path }
                    : null
                : fallbackNewChatWorkspace();

    ui.openDraft([], target === main ? null : target, nextWorkspace, null, daemonId, {
        automaticWorkspace: nextWorkspace?.mode === 'new',
    });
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
    daemonId?: string | null
): void {
    ui.openDraft(
        [],
        folder.id === mainFolder(project.project).id ? null : folder.id,
        workspace ? { mode: 'existing', path: workspace.path } : null,
        null,
        daemonId
    );
}

/** All Space entry points start beside the active place, or at the Space's last created chat place when Last used is active. */
export function startNewChat(
    root: Pick<
        RootStore,
        'selectedProjectId' | 'selectedProject' | 'ui' | 'activePlaceBinding' | 'requestedDaemonId'
    > & {
        lastSpaceChatPlace?: RootStore['lastSpaceChatPlace'];
    }
): void {
    if (!root.selectedProjectId) return;
    const ui = root.ui.forProject(root.selectedProjectId);
    const binding = root.activePlaceBinding(root.selectedProjectId);
    const requested = root.requestedDaemonId(root.selectedProjectId);
    const daemonId = requested ?? binding?.daemonId;
    root.ui.closeSettings();
    if (!ui.checkout && !ui.draft && newChatDefaults.worktree === 'last') {
        const remembered = root.lastSpaceChatPlace?.(root.selectedProjectId);
        if (remembered) {
            if (remembered.binding) {
                ui.openDraft([], remembered.folderId, remembered.workspace, null, remembered.binding.daemonId, {
                    automaticWorkspace: remembered.workspace?.mode === 'new',
                });
                return;
            }
            const project = binding ? binding.state : requested ? undefined : root.selectedProject;
            let fallbackFolder: FolderId | null = null;
            if (project && project.project.folders.length > 0) {
                const main = mainFolder(project.project).id;
                const { chat } = resolveSelection(
                    project.chats,
                    visibleChats(project.chatList, ui.chatOrder),
                    project.runs,
                    ui.chatId,
                    ui.runId,
                    ui.draft
                );
                const activeFolder = chat && groupFolderOf(project.chats, project.project.folders, chat.id);
                const target = activeFolder ?? main;
                fallbackFolder = target === main ? null : target;
            }
            ui.openDraft([], fallbackFolder, remembered.workspace, null, daemonId ?? null, {
                automaticWorkspace: remembered.workspace?.mode === 'new',
            });
            return;
        }
    }
    openNewChat(
        binding ? binding.state : requested ? undefined : root.selectedProject,
        ui,
        undefined,
        daemonId ?? null
    );
}
