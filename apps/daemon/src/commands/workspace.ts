import { getChat } from '../db/chats';
import { chatsOfWorkspace, getWorkspace, updateWorkspace } from '../db/workspaces';
import { mergeFolderSettings } from '../domain/folderSettings';
import { requireProject } from '../domain/projects';
import { removeWorktree } from '../domain/workspaceRemoval';
import { assertWorkspaceAvailable, createStandaloneWorktree, openWorkspace } from '../domain/workspaces';
import { notFound } from '../errors';
import { cancelWorkflowsOfTrees } from './chat';

import type { AsyncHandlers, Handlers } from './context';

export const workspaceHandlers: Pick<Handlers, 'workspace.open' | 'workspace.setComparisonBase'> = {
    'workspace.setComparisonBase': ({ store }, command) => {
        const workspace = getWorkspace(store.db, command.workspaceId);
        if (!workspace || workspace.projectId !== command.projectId) throw notFound('Workspace', command.workspaceId);
        requireProject(store, command.projectId);
        assertWorkspaceAvailable(store, workspace.path);
        const base = mergeFolderSettings(undefined, { baseBranch: command.baseBranch })!.baseBranch!;
        updateWorkspace(store.db, workspace.id, { comparisonBase: base });
        for (const id of chatsOfWorkspace(store.db, workspace.id)) {
            const chat = getChat(store.db, id);
            if (chat) store.emit(chat.projectId, { type: 'chat.upserted', chat });
        }
        return { baseBranch: base };
    },
    /** The row of a worktree that exists, for a page that shows its places before a chat works there: `chat.create` with the same path shares it. */
    'workspace.open': ({ store }, command) => ({
        workspace: openWorkspace(store, requireProject(store, command.projectId), command.folderId, command.path),
    }),
};

export const workspaceAsyncHandlers: Pick<AsyncHandlers, 'workspace.create' | 'workspace.remove'> = {
    'workspace.create': async ({ store, config }, command) => {
        const created = await createStandaloneWorktree(
            store,
            config,
            requireProject(store, command.projectId),
            command
        );

        return () => created;
    },
    /** Waits for Git to remove the worktree and, when asked, its branch. The removal updates the store as it goes. */
    'workspace.remove': async (services, command) => {
        const { store, config, attachments } = services;
        const removed = await removeWorktree(
            store,
            config,
            requireProject(store, command.projectId),
            command,
            attachments,
            {
                // The chats go with the worktree, and so do the workflows they started: their workers are stopped now, or the removal would refuse them as busy.
                beforeChatDisposition: roots =>
                    cancelWorkflowsOfTrees(
                        services,
                        roots.map(root => root.id),
                        'The worktree of the chat that started the workflow was removed'
                    ),
            }
        );

        return () => removed;
    },
};
