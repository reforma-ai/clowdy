import { parseBackendWorkspaceBody } from '@clowdy/protocol';

import { getChat } from '../../db/chats';
import { getRun } from '../../db/runs';
import { getTask } from '../../db/tasks';

import type { Store } from '../../store';
import type { WorkerStore } from '../worker/store';

/** Machine trust conveys no backend principal. Linked projects and routed chats stay on their actor-aware APIs. */
export function localWorkspaceCommand(store: Store, worker: WorkerStore, raw: string): boolean {
    const canonical = parseBackendWorkspaceBody('workspace-command', raw);
    if (!canonical) return false;
    const command = JSON.parse(canonical) as Record<string, unknown>;
    const projects = new Set<string>();
    if (typeof command.projectId === 'string') projects.add(command.projectId);
    for (const project of (command.projectIds as string[] | undefined) ?? []) projects.add(project);
    for (const key of ['taskId', 'parentId', 'chatId', 'runId']) {
        const id = command[key];
        if (typeof id !== 'string') continue;
        const entity =
            key === 'chatId' ? getChat(store.db, id) : key === 'runId' ? getRun(store.db, id) : getTask(store.db, id);
        if (entity) projects.add(entity.projectId);
        const chatId =
            key === 'chatId' ? id : key === 'runId' && entity && 'chatId' in entity ? entity.chatId : undefined;
        if (chatId && routedContext(store, worker, chatId)) return false;
    }
    // A removal that archives or deletes chats acts on each confirmed chat and its threads.
    for (const chatId of (command.expectedChatIds as string[] | undefined) ?? []) {
        const chat = getChat(store.db, chatId);
        if (chat) projects.add(chat.projectId);
        if (routedContext(store, worker, chatId)) return false;
    }
    return !worker.links().some(link => projects.has(link.projectId));
}

/** A repository write through a machine session stays on projects no backend links: those use the backend's own Git identity. */
export function localWorkspaceProject(worker: WorkerStore, projectId: string): boolean {
    return !worker.links().some(link => link.projectId === projectId);
}

/** A routed parent or thread belongs to the actor-aware chat API, not the machine workspace command API. */
function routedContext(store: Store, worker: WorkerStore, chatId: string): boolean {
    if (worker.chatOfLocal(chatId)) return true;
    const related = store.db
        .query(
            `WITH RECURSIVE below(id) AS (SELECT id FROM chats WHERE parent_chat_id = ?1
                UNION SELECT c.id FROM chats c JOIN below b ON c.parent_chat_id = b.id)
            , above(id) AS (SELECT parent_chat_id FROM chats WHERE id = ?1 AND parent_chat_id IS NOT NULL
                UNION SELECT c.parent_chat_id FROM chats c JOIN above a ON c.id = a.id WHERE c.parent_chat_id IS NOT NULL)
             SELECT id FROM below UNION SELECT id FROM above`
        )
        .all(chatId) as { id: string }[];
    return related.some(row => worker.chatOfLocal(row.id));
}
