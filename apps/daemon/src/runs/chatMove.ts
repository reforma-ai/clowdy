import { mainFolder } from '@clowdy/protocol';

import { listChatDescendants, setChatPlace } from '../db/chats';
import { getRunWork, setRunWork } from '../db/runs';
import { requireChat } from '../domain/chats';
import { forgetRewindPoints } from '../domain/items';
import { MOVED_SESSION_PREFIX, sessionReconstructionPrefix } from './sessionReconstruction';

import type { Chat, Project } from '@clowdy/protocol';
import type { Store } from '../store';
import type { RunService } from './service';

/** Unarchived descendants that shared `root`'s folder and worktree without an explicit cwd override. */
export function samePlaceDescendants(store: Store, project: Project, root: Chat): Chat[] {
    const sourceFolderId = root.folderId ?? mainFolder(project).id;
    const sourceWorkspaceId = root.workspace?.id;

    return listChatDescendants(store.db, root.id)
        .map(entry => entry.chat)
        .filter(descendant => {
            if (descendant.archivedAt !== undefined) return false;
            if ((descendant.folderId ?? mainFolder(project).id) !== sourceFolderId) return false;
            if (descendant.workspace?.id !== sourceWorkspaceId) return false;
            if (descendant.orchestratorRunId && getRunWork(store.db, descendant.orchestratorRunId).cwd !== undefined) {
                return false;
            }
            return true;
        });
}

/** Updates a chat's folder/worktree place, clears stale session bindings so the next turn reconstructs in the new cwd, and emits `chat.upserted`. */
export function applyMovedPlace(
    store: Store,
    runs: RunService,
    chat: Chat,
    folderId: string,
    workspaceId: string | undefined,
    options?: { forceSessionPrefix?: boolean }
): Chat {
    setChatPlace(store.db, chat.id, folderId, workspaceId);
    if (chat.orchestratorRunId) {
        const run = runs.require(chat.orchestratorRunId);
        setRunWork(store.db, run.id, { cwd: null });
        forgetRewindPoints(store, run);
        if (options?.forceSessionPrefix) {
            runs.setSessionId(run.id, MOVED_SESSION_PREFIX);
        } else if (run.sessionId) {
            runs.setSessionId(run.id, sessionReconstructionPrefix(run.sessionId) ?? MOVED_SESSION_PREFIX);
        }
    }
    const moved = requireChat(store, chat.id);
    store.emit(moved.projectId, { type: 'chat.upserted', chat: moved });
    return moved;
}
