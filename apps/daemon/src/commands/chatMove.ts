import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';

import { getChatOwner } from '../actor';
import { setChatPlace } from '../db/chats';
import { getRunWork, setRunWork } from '../db/runs';
import { listWorkflowRuns } from '../db/workflowRuns';
import { chatFolder, requireChat, stoppedSubtree } from '../domain/chats';
import { forgetRewindPoints } from '../domain/items';
import { workingFolder } from '../domain/places';
import { requireProject } from '../domain/projects';
import {
    assertChatAvailable,
    assertManagedWorkspacePath,
    assertNoPendingChatChange,
    assertWorkspaceAvailable,
    openWorkspace,
    placeOf,
    samePlace,
    workspacePreparationInProgress,
} from '../domain/workspaces';
import { conflict, invalid } from '../errors';
import { MOVED_SESSION_PREFIX, sessionReconstructionPrefix } from '../runs/sessionReconstruction';

import type { AsyncHandlers } from './context';

const cannotMove = {
    key: 'daemon_chat_move_unavailable',
} as const;

function isDirectory(path: string): boolean {
    try {
        return statSync(path).isDirectory();
    } catch {
        return false;
    }
}

export const prepareChatMove: AsyncHandlers['chat.move'] = async (services, command) => {
    const { store, runs, driver, actor, config } = services;
    const check = () => {
        const chat = requireChat(store, command.chatId, actor);
        if (chat.parentChatId || chat.sideChat || chat.workflowRunId || chat.archivedAt !== undefined) {
            throw invalid('Only a chat in the active root list can be moved', undefined, cannotMove);
        }
        if (chat.folderId !== command.expected.folderId || chat.workspace?.id !== command.expected.workspaceId) {
            throw conflict('The chat’s working folder has changed', undefined, {
                key: 'daemon_chat_move_source_changed',
            });
        }
        for (const member of stoppedSubtree(store, chat)) {
            assertChatAvailable(store, member.id);
            if (listWorkflowRuns(store.db, { originChatId: member.id, states: ['queued', 'running'] }).length) {
                throw conflict('Stop the chat’s running workflows before moving it', undefined, {
                    key: 'daemon_chat_move_workflow_running',
                });
            }
        }
        assertNoPendingChatChange(store, chat.id);
        if (chat.queue?.length) {
            throw conflict('Clear the chat’s queued messages before moving it', undefined, {
                key: 'daemon_chat_move_queue',
            });
        }
        const project = requireProject(store, chat.projectId);
        const folder = chatFolder(project, command.folderId);
        const path = command.worktreePath ?? folder.path;
        if (!isAbsolute(path) || !isDirectory(folder.path) || !isDirectory(path)) {
            throw invalid('The destination folder no longer exists', undefined, {
                key: 'daemon_chat_move_destination_missing',
            });
        }
        if (actor && !actor.owner) assertManagedWorkspacePath(config, project, path);
        assertWorkspaceAvailable(store, folder.path);
        assertWorkspaceAvailable(store, path);
        if (workspacePreparationInProgress(store, path)) {
            throw conflict('The destination worktree is still preparing', undefined, {
                key: 'daemon_chat_move_preparing',
            });
        }
        const cwd = chat.orchestratorRunId ? getRunWork(store.db, chat.orchestratorRunId).cwd : undefined;
        return { chat, project, folder, path, cwd };
    };

    const before = check();
    const target = placeOf(before.path);
    if (before.chat.orchestratorRunId) await driver.closeIdleSessionForMove(before.chat.orchestratorRunId);

    return () => {
        const { chat, project, folder, path, cwd } = check();
        if (folder.path !== before.folder.path || placeOf(path) !== target) {
            throw conflict('The destination folder changed', undefined, {
                key: 'daemon_chat_move_destination_changed',
            });
        }
        if (
            samePlace(workingFolder(project, chat, cwd), path) &&
            (chat.workspace
                ? command.worktreePath !== undefined && chat.workspace.folderId === folder.id
                : command.worktreePath === undefined && chat.folderId === folder.id && cwd === undefined)
        ) {
            return { chat };
        }

        // A new turn might have ended and leased another process while the old one shut down.
        store.assertIdleSessionsStopped({ chatIds: new Set([chat.id]) });
        const workspace =
            command.worktreePath === undefined
                ? undefined
                : openWorkspace(store, project, folder.id, path, undefined, getChatOwner(store.db, chat.id));

        setChatPlace(store.db, chat.id, folder.id, workspace?.id);
        if (chat.orchestratorRunId) {
            const run = runs.require(chat.orchestratorRunId);
            setRunWork(store.db, run.id, { cwd: null });
            forgetRewindPoints(store, run);
            if (run.sessionId) {
                runs.setSessionId(run.id, sessionReconstructionPrefix(run.sessionId) ?? MOVED_SESSION_PREFIX);
            }
        }
        const moved = requireChat(store, chat.id);
        store.emit(chat.projectId, { type: 'chat.upserted', chat: moved });
        return { chat: moved };
    };
};
