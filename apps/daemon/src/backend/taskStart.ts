import { actorKey, LOCAL_OWNER_ACTOR } from '../actor';
import { CommandError, invalid, notFound, unavailable } from '../errors';
import { BackendTaskClient } from './client';

import type { BackendTaskDetail } from '@clowdy/protocol';
import type { ActorContext } from '../actor';
import type { CachedTask, TaskCacheScope, WorkerStore } from './worker/store';

type ProjectLink = NonNullable<ReturnType<WorkerStore['linkOf']>>;

const refreshes = new WeakMap<WorkerStore, Map<string, Promise<CachedTask>>>();

export function taskCacheScope(link: ProjectLink, actor: ActorContext = LOCAL_OWNER_ACTOR): TaskCacheScope {
    return [link.membership.backendId, link.spaceId, actorKey(actor)];
}

export function sameTaskSource(left: ProjectLink, right: ProjectLink | undefined): boolean {
    return (
        left.spaceId === right?.spaceId &&
        left.membership.backendId === right.membership.backendId &&
        left.membership.machineId === right.membership.machineId &&
        left.membership.token === right.membership.token &&
        left.membership.url === right.membership.url &&
        left.membership.ca === right.membership.ca
    );
}

export function assertTaskCanStart(task: CachedTask): void {
    if (task.archivedAt !== null) throw invalid(`Task ${task.key} is archived: restore it first`);
    if (task.canceled) throw invalid(`Task ${task.key} is canceled: reopen it first`);
}

/** A persisted task can open its chat immediately. A cold read shares the same refresh with simultaneous requests. */
export async function readTaskForChat(
    worker: WorkerStore,
    link: ProjectLink,
    taskId: string,
    actor: ActorContext = LOCAL_OWNER_ACTOR
): Promise<CachedTask> {
    if (!actor.owner && actor.backendId !== link.membership.backendId) throw notFound('Task', taskId);
    const scope = taskCacheScope(link, actor);
    const cached = worker.cachedTask(scope, taskId);
    let flights = refreshes.get(worker);
    if (!flights) refreshes.set(worker, (flights = new Map()));

    const key = JSON.stringify([...scope, taskId, link.projectId, link.membership.token]);
    let refresh = flights.get(key);
    if (!refresh) {
        const client = new BackendTaskClient(
            { ...link, ...link.membership, store: worker },
            { ownerUserId: actor.userId }
        );
        const current = () => sameTaskSource(link, worker.linkOf(link.projectId));
        refresh = client
            .request<BackendTaskDetail>('GET', `/tasks/${encodeURIComponent(taskId)}`)
            .then(({ task, statusCategory }) => {
                if (!current()) throw unavailable('The backend Space changed while reading the task. Try again');
                if (task.id !== taskId || task.spaceId !== link.spaceId || task.backendId !== link.membership.backendId)
                    throw notFound('Task', taskId);
                const record = { ...task, canceled: Number(statusCategory === 'canceled') };
                worker.cacheTask(scope, record);
                return record;
            })
            .catch(error => {
                if (error instanceof CommandError && ['not_found', 'unauthorized'].includes(error.code) && current())
                    worker.dropCachedTask(scope, taskId);
                throw error;
            })
            .finally(() => flights.delete(key));
        flights.set(key, refresh);
    }

    // Recheck cached refusals against the backend so a restored task can be started as soon as it reappears.
    if (cached && cached.archivedAt === null && !cached.canceled) {
        void refresh.catch(() => undefined);
        return cached;
    }
    const task = await refresh;
    assertTaskCanStart(task);
    return task;
}
