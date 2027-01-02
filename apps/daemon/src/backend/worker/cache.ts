import { ASSIGNEES_WITH_ROLES, assigneeKey, assigneesOf, changedAssignees } from '@clowdy/protocol';

import { CommandError } from '../../errors';

import type {
    BackendTask,
    BackendTaskBoard,
    BackendTaskDetail,
    BackendTaskInput,
    MemoryNote,
    MemoryNoteSummary,
    TaskAssignee,
} from '@clowdy/protocol';
import type { WorkerStore, WorkerWrite } from './store';

export interface WorkerCacheScope {
    store: WorkerStore;
    backendId: string;
    scope: string;
    actor: string;
    prefix: string;
}

export function cachedRead<T>(cache: WorkerCacheScope, path: string): T | undefined {
    const { store, backendId, scope, actor, prefix } = cache;
    const exact = store.cachedResponse<T>(backendId, scope, actor, path);
    if (exact !== undefined) return exact;
    const noteMatch = /^\/memory\/([^/?]+)$/.exec(path.slice(prefix.length));
    if (noteMatch) {
        const ref = decodeURIComponent(noteMatch[1]);
        const index = store.cachedResponse<{ notes: MemoryNoteSummary[] }>(backendId, scope, actor, `${prefix}/memory`);
        const note = index?.notes.find(note => note.id === ref || note.name.toLowerCase() === ref.toLowerCase());
        if (note)
            return store.cachedResponse<T>(backendId, scope, actor, `${prefix}/memory/${encodeURIComponent(note.id)}`);
    }
    const match = /^\/tasks\/([^/?]+)$/.exec(path.slice(prefix.length));
    if (match) {
        const board = store.cachedResponse<BackendTaskBoard>(backendId, scope, actor, `${prefix}/tasks`);
        const ref = decodeURIComponent(match[1]);
        const task = board?.tasks.find(task => task.id === ref || task.key.toLowerCase() === ref.toLowerCase());
        if (task)
            return {
                task,
                statusCategory: board!.statuses.find(status => status.id === task.statusId)?.category,
                comments: [],
                children: board!.tasks.filter(item => item.parentId === task.id).map(item => item.id),
                dependents: board!.tasks.filter(item => item.dependsOn.includes(task.id)).map(item => item.id),
            } as T;
    }
    return undefined;
}

export function rememberRead(cache: WorkerCacheScope, path: string, value: unknown): void {
    const { store, backendId, scope, actor, prefix } = cache;
    store.cacheResponse(backendId, scope, actor, path, value);
    if (
        path.startsWith(`${prefix}/memory/`) &&
        value &&
        typeof value === 'object' &&
        'body' in value &&
        'id' in value
    ) {
        const note = value as MemoryNote;
        store.cacheResponse(backendId, scope, actor, `${prefix}/memory/${encodeURIComponent(note.id)}`, note);
        store.cacheResponse(backendId, scope, actor, `${prefix}/memory/${encodeURIComponent(note.name)}`, note);
    }
    if (path === `${prefix}/tasks`) {
        const board = value as BackendTaskBoard;
        for (const task of board.tasks ?? []) {
            for (const ref of [task.id, task.key]) {
                const detailPath = `${prefix}/tasks/${encodeURIComponent(ref)}`;
                const previous = cachedRead<BackendTaskDetail>(cache, detailPath);
                store.cacheResponse(backendId, scope, actor, detailPath, {
                    ...previous,
                    task,
                    statusCategory: board.statuses.find(status => status.id === task.statusId)?.category,
                    comments: previous?.comments ?? [],
                    children: board.tasks.filter(item => item.parentId === task.id).map(item => item.id),
                    dependents: board.tasks.filter(item => item.dependsOn.includes(task.id)).map(item => item.id),
                });
            }
        }
    }
}

export function cacheMutationEligible(method: string, relative: string): boolean {
    if (method === 'GET' || method === 'PUT') return false;
    return (
        /^\/tasks(?:\/[^/?]+(?:\/(?:archive|unarchive|local-chats|comments(?:\/[^/?]+)?|locations(?:\/[^/?]+)?))?)?$/.test(
            relative
        ) || /^\/memory(?:\/[^/?]+)?$/.test(relative)
    );
}

/** Build an honest local result only for operations whose required state is already cached. */
export function optimisticWrite(
    cache: WorkerCacheScope,
    write: Pick<WorkerWrite, 'path' | 'method' | 'body' | 'idempotencyKey' | 'execution'>
): unknown {
    const { store, backendId, scope, actor, prefix } = cache;
    const body = (write.body ?? {}) as Record<string, unknown>;
    const now = Date.now();
    const id = `pending_${crypto.randomUUID()}`;
    const author = {
        kind: 'agent' as const,
        machineId: store.membership(backendId)!.machineId,
        ownerUserId: write.execution.ownerUserId ?? '',
        ...(write.execution.chatId && { chatId: write.execution.chatId }),
        ...(write.execution.runId && { runId: write.execution.runId }),
    };
    const relative = write.path.slice(prefix.length);
    const get = <T>(path: string) => cachedRead<T>(cache, `${prefix}${path}`);
    const put = (path: string, value: unknown) => rememberRead(cache, `${prefix}${path}`, value);
    if (relative === '/memory' || relative.startsWith('/memory/')) {
        const noteId = decodeURIComponent(relative.slice('/memory/'.length));
        const index = get<{ notes: MemoryNoteSummary[] }>('/memory') ?? { notes: [] };
        if (write.method === 'DELETE') {
            put('/memory', { notes: index.notes.filter(note => note.id !== noteId) });
            put(relative, null);
            return { noteId };
        }
        const prior = write.method === 'PATCH' ? get<MemoryNote>(relative) : undefined;
        if (write.method === 'PATCH' && !prior)
            throw new CommandError('unavailable', 'Read the note before changing it offline');
        const note = { id, revision: 0, author, createdAt: now, ...prior, ...body, updatedAt: now } as MemoryNote;
        note.revision++;
        if (prior && prior.name !== note.name) put(`/memory/${encodeURIComponent(prior.name)}`, null);
        put(`/memory/${encodeURIComponent(note.id)}`, note);
        put('/memory', { notes: [...index.notes.filter(item => item.id !== note.id), note] });
        return note;
    }
    const board = get<BackendTaskBoard>('/tasks');
    if (!board) throw new CommandError('unavailable', 'Read the task board before changing tasks offline');
    const match = /^\/tasks(?:\/([^/]+))?(?:\/(comments|locations|archive|unarchive|local-chats)(?:\/([^/]+))?)?$/.exec(
        relative
    );
    if (!match) throw new CommandError('unavailable', 'This operation requires the collaboration backend');
    const taskRef = match[1] && decodeURIComponent(match[1]);
    const detail = taskRef ? get<BackendTaskDetail>(`/tasks/${encodeURIComponent(taskRef)}`) : undefined;
    const task = detail?.task;
    const action = match[2];
    if (taskRef && !task) throw new CommandError('unavailable', 'Read the task before changing it offline');
    if (action === 'local-chats')
        return { taskId: task!.id, localChatId: write.execution.chatId, runStatus: body.runStatus ?? null };
    const resolve = (ref: unknown) =>
        ref == null
            ? null
            : (board.tasks.find(item => item.id === ref || item.key.toLowerCase() === String(ref).toLowerCase())?.id ??
              String(ref));
    let changed: BackendTask;
    let result: unknown;
    if (action === 'comments') {
        const commentId = match[3] && decodeURIComponent(match[3]);
        const comments = detail!.comments;
        if (write.method === 'DELETE') {
            detail!.comments = comments.filter(item => item.id !== commentId);
            result = { commentId };
        } else {
            const previous = commentId ? comments.find(item => item.id === commentId) : undefined;
            if (commentId && !previous)
                throw new CommandError('unavailable', 'Read the comment before changing it offline');
            const comment = {
                id,
                taskId: task!.id,
                author,
                body: String(body.body ?? ''),
                createdAt: now,
                ...previous,
                ...(commentId && { body: String(body.body ?? ''), editedAt: now }),
            };
            detail!.comments = [...comments.filter(item => item.id !== comment.id), comment];
            result = comment;
        }
        put(`/tasks/${encodeURIComponent(task!.id)}`, detail);
        put(`/tasks/${encodeURIComponent(task!.key)}`, detail);
        return result;
    }
    if (action === 'locations') {
        const locationId = match[3] && decodeURIComponent(match[3]);
        const previous = locationId ? task!.locations.find(item => item.id === locationId) : undefined;
        if (locationId && !previous)
            throw new CommandError('unavailable', 'Read the location before changing it offline');
        const location = {
            id,
            taskId: task!.id,
            backendId,
            spaceId: scope,
            machineId: author.machineId,
            chatId: write.execution.chatId ?? '',
            runId: write.execution.runId ?? '',
            path: '',
            ...previous,
            ...body,
        };
        changed = { ...task!, locations: task!.locations.filter(item => item.id !== locationId) };
        if (write.method !== 'DELETE') changed.locations.push(location);
        result = write.method === 'DELETE' ? { ok: true } : location;
    } else if (action === 'archive' || action === 'unarchive') {
        const restoring = action === 'unarchive';
        const all = new Map(
            [...store.taskDetails(backendId, scope, actor).map(detail => detail.task), ...board.tasks].map(item => [
                item.id,
                item,
            ])
        );
        const affected = new Set([task!.id]);
        if (restoring) {
            for (const item of all.values())
                if (task!.archivedAt !== null && item.archivedAt === task!.archivedAt) affected.add(item.id);
        } else {
            for (;;) {
                const before = affected.size;
                for (const item of all.values())
                    if (item.parentId && affected.has(item.parentId) && item.archivedAt === null) affected.add(item.id);
                if (affected.size === before) break;
            }
        }
        const changedTasks = [...affected]
            .map(taskId => all.get(taskId)!)
            .filter(Boolean)
            .map(item => {
                const canceled =
                    !restoring &&
                    Boolean(body.cancel) &&
                    !['done', 'canceled'].includes(
                        board.statuses.find(status => status.id === item.statusId)?.category ?? ''
                    );
                return {
                    ...item,
                    archivedAt: restoring ? null : now,
                    revision: item.revision + 1,
                    ...(canceled && {
                        statusId: board.statuses.find(status => status.category === 'canceled')?.id ?? item.statusId,
                        closedAt: now,
                    }),
                    claim: !restoring ? null : item.claim,
                };
            });
        board.tasks = board.tasks.filter(item => !affected.has(item.id));
        if (restoring) board.tasks.push(...changedTasks);
        put('/tasks', board);
        for (const changedTask of changedTasks) {
            const previous = get<BackendTaskDetail>(`/tasks/${encodeURIComponent(changedTask.id)}`);
            for (const ref of [changedTask.id, changedTask.key])
                put(`/tasks/${encodeURIComponent(ref)}`, {
                    ...previous,
                    task: changedTask,
                    statusCategory: board.statuses.find(status => status.id === changedTask.statusId)?.category,
                    comments: previous?.comments ?? [],
                    children: previous?.children ?? [],
                    dependents: previous?.dependents ?? [],
                });
        }
        const ids = changedTasks.map(item => item.id);
        return restoring
            ? { task: changedTasks.find(item => item.id === task!.id), restored: ids }
            : {
                  task: changedTasks.find(item => item.id === task!.id),
                  archived: ids,
                  canceled: changedTasks
                      .filter(item => item.statusId !== all.get(item.id)?.statusId)
                      .map(item => item.id),
              };
    } else if (write.method === 'DELETE') {
        board.tasks = board.tasks.filter(item => item.id !== task!.id);
        put('/tasks', board);
        put(`/tasks/${encodeURIComponent(task!.id)}`, null);
        put(`/tasks/${encodeURIComponent(task!.key)}`, null);
        return { taskId: task!.id };
    } else {
        const number = Math.max(0, ...board.tasks.map(task => task.number)) + 1;
        changed = {
            id,
            backendId,
            spaceId: scope,
            number,
            key: `${board.prefix}-${id}`,
            title: '',
            description: '',
            statusId: board.statuses.find(status => status.category === 'todo')?.id ?? board.statuses[0]?.id ?? '',
            parentId: null,
            dependsOn: [],
            labelIds: [],
            references: [],
            assignees: [],
            assigneeUserId: null,
            createdBy: author,
            createdAt: now,
            closedAt: null,
            archivedAt: null,
            revision: 0,
            claim: null,
            locations: [],
            ...task,
            ...(task && { assignees: [...assigneesOf(task)] }),
            ...Object.fromEntries(
                ['title', 'description', 'priority', 'estimate', 'references']
                    .filter(key => key in body)
                    .map(key => [key, body[key]])
            ),
            updatedAt: now,
        };
        changed.revision++;
        const { assignees, addAssignees, removeAssignees, assigneeUserId } = body as BackendTaskInput;
        if (assignees || addAssignees || removeAssignees || assigneeUserId !== undefined) {
            // Only for a server older than the list, which holds this one person.
            const only =
                assigneeUserId === undefined
                    ? undefined
                    : assigneeUserId
                      ? [{ kind: 'user' as const, id: assigneeUserId }]
                      : [];
            const whole = assignees ?? only;
            const now = assigneesOf(changed);
            const names = new Map(
                [...(get<TaskAssignee[]>(ASSIGNEES_WITH_ROLES) ?? []), ...now].map(item => [
                    assigneeKey({ ...item, kind: item.kind ?? 'user' }),
                    item.name,
                ])
            );
            changed.assignees = changedAssignees(whole ? [] : now, {
                add: (whole ?? addAssignees ?? []).map(({ kind, id }) => ({
                    kind,
                    id,
                    name: names.get(assigneeKey({ kind, id })) ?? id,
                })),
                remove: removeAssignees,
            });
            changed.assigneeUserId = changed.assignees.find(({ kind }) => kind === 'user')?.id ?? null;
        }
        if (body.status !== undefined) {
            const status = board.statuses.find(status =>
                [status.id, status.name.toLowerCase(), status.category].includes(String(body.status).toLowerCase())
            );
            if (!status) throw new CommandError('invalid', 'Unknown task status');
            changed.statusId = status.id;
            changed.closedAt = ['done', 'canceled'].includes(status.category) ? now : null;
        }
        if ('parent' in body) changed.parentId = resolve(body.parent);
        if (Array.isArray(body.dependsOn)) changed.dependsOn = body.dependsOn.map(ref => resolve(ref)!);
        if (Array.isArray(body.labels))
            changed.labelIds = body.labels.map(
                ref =>
                    board.labels.find(
                        label => label.id === ref || label.name.toLowerCase() === String(ref).toLowerCase()
                    )?.id ?? String(ref)
            );
        result = changed;
    }
    board.tasks = [...board.tasks.filter(item => item.id !== changed.id), changed];
    put('/tasks', board);
    for (const ref of [changed.id, changed.key])
        put(`/tasks/${encodeURIComponent(ref)}`, {
            ...detail,
            task: changed,
            statusCategory: board.statuses.find(status => status.id === changed.statusId)?.category,
            comments: detail?.comments ?? [],
            children: detail?.children ?? [],
            dependents: detail?.dependents ?? [],
        });
    return result;
}
