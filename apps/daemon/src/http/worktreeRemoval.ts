import { z } from 'zod';

import { assertProjectAccess, getChatOwner, isOwnerVisible, requestActor } from '../actor';
import { workerStoreFor } from '../backend/client';
import { localWorkspaceProject } from '../backend/workspace/commands';
import { resolvePlace } from '../domain/places';
import { requireProject } from '../domain/projects';
import {
    NativeWorktreeRemovalJournal,
    previewWorktreeRemoval,
    worktreeRemovalSnapshot,
} from '../domain/worktreeRemovalJournal';
import { conflict, invalid, notFound } from '../errors';
import { json } from './responses';

import type { Route, RouteContext } from './routes';

const querySchema = z.strictObject({
    folderId: z.string().min(1),
    workspaceId: z.string().min(1),
    tidy: z.literal('true').optional(),
});

/** Native machine API only. Routed chats retain their independent backend actor policy. */
export function worktreeRemovalRoutes(context: RouteContext): Route[] {
    const { services } = context;
    const { store, config } = services;
    const nativeProject = (request: Request, id: string) => {
        assertProjectAccess(requestActor(context, request), id);
        const worker = workerStoreFor(config.dataDir);
        if (!localWorkspaceProject(worker, id))
            throw invalid('Use the backend worktree removal route for a linked project');
        return { project: requireProject(store, id), worker };
    };
    return [
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/worktree-removal-options$/,
            handle: async (request, url, [id]) => {
                const actor = requestActor(context, request);
                const raw = Object.fromEntries(url.searchParams);
                const parsed = querySchema.safeParse(raw);
                if (
                    !parsed.success ||
                    [...url.searchParams.keys()].some(key => url.searchParams.getAll(key).length !== 1)
                )
                    throw invalid('Expected one folderId and workspaceId, with optional tidy=true');
                const { project, worker } = nativeProject(request, id);
                const { folderId, workspaceId, tidy } = parsed.data;
                resolvePlace(store, project, folderId, workspaceId);
                const initial = worktreeRemovalSnapshot(store, id, workspaceId);
                if (initial.localChatIds.some(chatId => !isOwnerVisible(getChatOwner(store.db, chatId), actor)))
                    throw conflict('Another member has chats in this worktree');
                if (initial.localChatIds.some(chatId => worker.chatOfLocal(chatId)))
                    throw invalid('Use the backend worktree removal route for a routed chat');
                context.keepOpen(request);
                const result = await previewWorktreeRemoval(store, id, workspaceId, true, tidy === 'true');
                nativeProject(request, id);
                if (result.snapshot.localChatIds.some(chatId => !isOwnerVisible(getChatOwner(store.db, chatId), actor)))
                    throw conflict('Another member has chats in this worktree');
                if (result.snapshot.localChatIds.some(chatId => worker.chatOfLocal(chatId)))
                    throw invalid('Use the backend worktree removal route for a routed chat');
                return json({
                    removable: result.removable,
                    ...('reason' in result && { reason: result.reason }),
                    workspaceId,
                    folderId,
                    path: result.snapshot.path,
                    chatIds: result.snapshot.localChatIds,
                    ...('confirmation' in result && { confirmation: result.confirmation }),
                });
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/worktree-removal-operations\/([^/]+)$/,
            handle: (request, _url, [id, operationId]) => {
                const actor = requestActor(context, request);
                const { worker } = nativeProject(request, id);
                const journal = new NativeWorktreeRemovalJournal(services);
                const record = operationId.startsWith('native-worktree:') ? journal.get(operationId) : undefined;
                if (!record || record.projectId !== id) throw notFound('Worktree removal', operationId);
                if (record.localChatIds.some(chatId => !isOwnerVisible(getChatOwner(store.db, chatId), actor)))
                    throw notFound('Worktree removal', operationId);
                if (record.localChatIds.some(chatId => worker.chatOfLocal(chatId)))
                    throw invalid('Use the backend worktree removal route for a routed chat');
                const running = journal.isExecuting(operationId);
                return json({
                    operationId,
                    path: record.path,
                    phase: record.phase,
                    branchOutcome: record.branchOutcome,
                    originOutcome: record.originOutcome,
                    ...(record.error && { error: record.error }),
                    running,
                    needsReconciliation:
                        !running && ['removing', 'uncertain', 'tree-removed', 'local-disposed'].includes(record.phase),
                });
            },
        },
    ];
}
