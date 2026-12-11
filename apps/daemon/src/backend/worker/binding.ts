import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { getChat } from '../../db/chats';
import { getProject } from '../../db/projects';
import { getWorkspace } from '../../db/workspaces';

import type { BackendChatBinding } from '@clowdy/protocol';
import type { Store } from '../../store';
import type { WorkerMembership, WorkerStore } from './store';

/** Resolve only persisted links in the membership that received the request. Never provision or repair here. */
export function resolveChatBinding(
    store: Store,
    worker: WorkerStore,
    membership: WorkerMembership,
    target: string,
    expected: { folderId: string; mode: 'root' | 'worktree' },
    managedRoot: string
): BackendChatBinding {
    const [, , , spaceId, , chatId] = target.split('/');
    const link = worker.chatLink(membership.backendId, chatId!);
    const projectLink = link && worker.linkOf(link.projectId);
    if (
        !link ||
        !projectLink ||
        projectLink.membership.backendId !== membership.backendId ||
        projectLink.spaceId !== spaceId ||
        link.folderId !== expected.folderId
    )
        return { state: 'missing' };
    const chat = getChat(store.db, link.localChatId);
    const project = getProject(store.db, link.projectId);
    const folder = project?.folders.find(f => f.id === chat?.folderId);
    if (!chat || chat.projectId !== link.projectId || !folder) return { state: 'missing' };
    const root = worker.folderLinks(membership.backendId, spaceId!).find(f => f.folderId === link.folderId);
    // Same persistent managed-folder identity as WorkspaceProvisioner; no clone or fallback to another folder.
    const key = createHash('sha256')
        .update(JSON.stringify([membership.backendId, spaceId, link.folderId]))
        .digest('hex');
    const rootPath = root?.rootPath ?? join(managedRoot, 'folders', key, 'repository');
    try {
        if (realpathSync(rootPath) !== realpathSync(folder.path)) return { state: 'missing' };
        if (!statSync(folder.path).isDirectory()) return { state: 'missing' };
        if (expected.mode === 'worktree') {
            const workspace = chat.workspace && getWorkspace(store.db, chat.workspace.id);
            if (!workspace || workspace.projectId !== project!.id || workspace.folderId !== folder.id)
                return { state: 'missing' };
            if (!workspace.ready) return { state: 'not_ready' };
            if (!statSync(workspace.path).isDirectory()) return { state: 'missing' };
        } else if (chat.workspace) return { state: 'missing' };
    } catch {
        return { state: 'missing' };
    }
    return {
        state: 'ready',
        projectId: project!.id,
        chatId: chat.id,
        folder: { id: folder.id, path: folder.path },
        ...(chat.workspace && { workspace: chat.workspace }),
    };
}
