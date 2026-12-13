import type { ProjectId } from '@clowdy/protocol';

export interface RepoQueueHooks {
    /** Called synchronously when another write is already running on this repository. */
    onQueued?: () => void;
    /** Called right when this task reaches the front of the queue and begins running. */
    onStart?: () => void;
}

const queuesByTransport = new WeakMap<object, Map<string, Promise<void>>>();

function queuesOf(transport: object): Map<string, Promise<void>> {
    let queues = queuesByTransport.get(transport);
    if (!queues) {
        queues = new Map();
        queuesByTransport.set(transport, queues);
    }
    return queues;
}

/**
 * Serializes repository-mutating Git actions (`update`, `pull`, `push`, `sync`, `abort`, and branch merges)
 * across all worktrees of the same folder so rapid or overlapping operations run in FIFO order without racing.
 * Starts immediately when the queue is empty.
 */
export function enqueueRepoAction<T>(
    transport: object,
    projectId: ProjectId,
    folderId: string,
    work: () => Promise<T>,
    hooks?: RepoQueueHooks
): Promise<T> {
    const queues = queuesOf(transport);
    const key = `${projectId}:${folderId}`;
    const current = queues.get(key);

    let run: Promise<T>;
    if (!current) {
        hooks?.onStart?.();
        try {
            run = work();
        } catch (error) {
            run = Promise.reject(error);
        }
    } else {
        hooks?.onQueued?.();
        run = current.then(() => {
            hooks?.onStart?.();
            return work();
        });
    }

    const tail = run.then(
        () => undefined,
        () => undefined
    );
    queues.set(key, tail);
    void tail.finally(() => {
        if (queues.get(key) === tail) queues.delete(key);
    });

    return run;
}
