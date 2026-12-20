import type { Task, TaskId } from '@clowdy/protocol';

/** The loaded tasks archived on one local calendar day. */
export interface ArchiveBatch {
    archivedAt: number;
    /** In the order the daemon gave them. */
    tasks: Task[];
}

/** Groups loaded archive operations by local day, keeping the daemon's newest-first day order. */
export function archiveBatches(tasks: readonly Task[]): ArchiveBatch[] {
    const batches = new Map<number, Task[]>();

    for (const task of tasks) {
        if (task.archivedAt === undefined) continue;

        const date = new Date(task.archivedAt);
        date.setHours(0, 0, 0, 0);
        const day = date.getTime();
        const batch = batches.get(day);

        if (batch) batch.push(task);
        else batches.set(day, [task]);
    }

    return [...batches].map(([archivedAt, members]) => ({ archivedAt, tasks: members }));
}

/**
 * Whether Restore is offered on the top of a batch: only when the task has no parent or its parent is on the board, the same for a batch the end of the loaded list cuts and
 * one that is whole. The daemon refuses to restore a task whose parent is still archived (`unarchiveTask`), and a task never has a parent that is gone (deleting a task moves
 * what is inside it up), so a parent that is not on the board is archived: in this batch, when the list ends before it and the next page brings it, or in another batch, archived
 * earlier or later.
 */
export function offersRestore(top: Pick<Task, 'parentId'>, isOnBoard: (taskId: TaskId) => boolean): boolean {
    return top.parentId === undefined || isOnBoard(top.parentId);
}
