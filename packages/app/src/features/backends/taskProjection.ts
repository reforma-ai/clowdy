import { assigneesOf, changedAssignees } from '@clowdy/protocol';

import type {
    BackendTask,
    BackendTaskBoard,
    BackendTaskComment,
    BackendTaskLabel,
    BackendTaskStatus,
    TaskAssignee,
} from '@clowdy/protocol';

/** Who a change puts on a task and takes off it: others may change the same list meanwhile. */
export interface AssigneeChange {
    add: TaskAssignee[];
    remove: TaskAssignee[];
}

/** What a change does to the board and the comments, before the backend has said so. Plain data: it is saved with the change. */
export type TaskEffect =
    | { type: 'task.put'; task: BackendTask }
    | { type: 'task.patch'; taskId: string; fields: Partial<BackendTask>; assignees?: AssigneeChange }
    | { type: 'task.archive'; taskIds: string[]; archivedAt: number }
    /** `task` is the archived task as the window read it: without it the task shows again only with the backend's answer. */
    | { type: 'task.restore'; taskId: string; task?: BackendTask }
    | { type: 'task.remove'; taskId: string }
    | { type: 'comment.put'; comment: BackendTaskComment }
    | { type: 'comment.patch'; taskId: string; commentId: string; body: string; editedAt: number }
    | { type: 'comment.remove'; taskId: string; commentId: string }
    | { type: 'label.put'; label: BackendTaskLabel }
    | { type: 'label.patch'; labelId: string; name?: string; color?: string }
    | { type: 'label.remove'; labelId: string };

export interface ProjectedChange {
    id: string;
    effect: TaskEffect;
}

export interface TaskProjection {
    board: BackendTaskBoard;
    /** The tasks the changes took into the archive. */
    archived: Map<string, BackendTask>;
    removed: Set<string>;
    /** For each task a change touched, which changes: a task shows anew when this differs, though its revision is the same. */
    marks: Map<string, string>;
}

/** The list with the item in its place, or at the end when it is new. */
const putById = <T extends { id: string }>(items: readonly T[], item: T): T[] =>
    items.some(held => held.id === item.id) ? items.map(held => (held.id === item.id ? item : held)) : [...items, item];

const isClosed = (statuses: readonly BackendTaskStatus[], statusId: string): boolean => {
    const category = statuses.find(status => status.id === statusId)?.category;

    return category === 'done' || category === 'canceled';
};

/** The tasks and everything inside them that is on the board, the given ones first. */
export function withDescendants(tasks: Iterable<BackendTask>, roots: readonly string[]): string[] {
    const children = new Map<string, string[]>();
    const known = new Set<string>();

    for (const task of tasks) {
        known.add(task.id);
        if (task.parentId !== null) children.set(task.parentId, [...(children.get(task.parentId) ?? []), task.id]);
    }

    const found = new Set(roots.filter(id => known.has(id)));

    for (const id of found) children.get(id)?.forEach(child => void found.add(child));

    return [...found];
}

/** The board as it is with the changes made on it, in order. The board given is not changed. */
export function projectBoard(base: BackendTaskBoard, changes: readonly ProjectedChange[]): TaskProjection {
    const archived = new Map<string, BackendTask>();
    const removed = new Set<string>();
    const marks = new Map<string, string>();

    if (changes.length === 0) return { board: base, archived, removed, marks };

    const tasks = new Map(base.tasks.map(task => [task.id, task]));
    let labels = base.labels;

    for (const { id, effect } of changes) {
        const put = (task: BackendTask) => {
            tasks.set(task.id, task);
            marks.set(task.id, `${marks.get(task.id) ?? ''}${id};`);
        };

        switch (effect.type) {
            case 'task.put':
                put(effect.task);
                break;
            case 'task.patch': {
                const task = tasks.get(effect.taskId);

                if (!task) break;

                const { statusId } = effect.fields;

                put({
                    ...task,
                    ...effect.fields,
                    ...(effect.assignees && { assignees: changedAssignees(assigneesOf(task), effect.assignees) }),
                    ...(statusId !== undefined &&
                        statusId !== task.statusId && {
                            closedAt: isClosed(base.statuses, statusId) ? (effect.fields.updatedAt ?? null) : null,
                        }),
                });
                break;
            }
            case 'task.archive':
                for (const taskId of withDescendants(tasks.values(), effect.taskIds)) {
                    archived.set(taskId, { ...tasks.get(taskId)!, archivedAt: effect.archivedAt, claim: null });
                    tasks.delete(taskId);
                }
                break;
            case 'task.restore': {
                const batch = archived.get(effect.taskId)?.archivedAt;

                if (batch !== undefined) {
                    for (const taskId of withDescendants(archived.values(), [effect.taskId])) {
                        const task = archived.get(taskId)!;

                        if (task.archivedAt !== batch) continue;

                        archived.delete(taskId);
                        put({ ...task, archivedAt: null });
                    }
                } else if (effect.task && !tasks.has(effect.taskId)) put({ ...effect.task, archivedAt: null });
                break;
            }
            case 'task.remove': {
                const parentId = (tasks.get(effect.taskId) ?? archived.get(effect.taskId))?.parentId ?? null;

                tasks.delete(effect.taskId);
                archived.delete(effect.taskId);
                removed.add(effect.taskId);

                // What was inside moves to the task's own parent, and what waited for it waits no more, as on the backend.
                for (const task of tasks.values()) {
                    const isInside = task.parentId === effect.taskId;

                    if (isInside || task.dependsOn.includes(effect.taskId))
                        put({
                            ...task,
                            ...(isInside && { parentId }),
                            dependsOn: task.dependsOn.filter(dependency => dependency !== effect.taskId),
                        });
                }
                break;
            }
            case 'label.put':
                labels = putById(labels, effect.label);
                break;
            case 'label.patch':
                labels = labels.map(label =>
                    label.id === effect.labelId
                        ? {
                              ...label,
                              ...(effect.name !== undefined && { name: effect.name }),
                              ...(effect.color !== undefined && { color: effect.color }),
                          }
                        : label
                );
                break;
            case 'label.remove':
                labels = labels.filter(label => label.id !== effect.labelId);

                for (const task of tasks.values())
                    if (task.labelIds.includes(effect.labelId))
                        put({ ...task, labelIds: task.labelIds.filter(labelId => labelId !== effect.labelId) });
                break;
        }
    }

    return { board: { ...base, labels, tasks: [...tasks.values()] }, archived, removed, marks };
}

/** The comments of a task with the changes made to them. */
export function projectComments(
    taskId: string,
    base: readonly BackendTaskComment[],
    changes: readonly ProjectedChange[]
): BackendTaskComment[] {
    let comments = [...base];

    for (const { effect } of changes) {
        if (effect.type === 'comment.put' && effect.comment.taskId === taskId)
            comments = putById(comments, effect.comment);
        else if (effect.type === 'comment.patch' && effect.taskId === taskId)
            comments = comments.map(comment =>
                comment.id === effect.commentId ? { ...comment, body: effect.body, editedAt: effect.editedAt } : comment
            );
        else if (effect.type === 'comment.remove' && effect.taskId === taskId)
            comments = comments.filter(comment => comment.id !== effect.commentId);
    }

    return comments;
}

/** The effect of a change as the backend's answer to it says: the board that was read last takes it in. */
export function settledEffects(effect: TaskEffect, reply: unknown): TaskEffect[] {
    const answer = (reply && typeof reply === 'object' ? reply : {}) as Record<string, unknown>;

    switch (effect.type) {
        case 'task.put':
        case 'task.patch':
            return 'id' in answer ? [{ type: 'task.put', task: reply as BackendTask }] : [effect];
        case 'task.archive': {
            const task = answer.task as BackendTask | undefined;
            const archived = answer.archived as string[] | undefined;
            // None when they were in the archive already.
            const taskIds = archived?.length ? archived : effect.taskIds;
            const archivedAt = (answer.archivedAt as number | undefined) ?? task?.archivedAt ?? effect.archivedAt;

            // The answer's own task first: it carries the status a cancel moved it to.
            return [
                ...(task && taskIds.includes(task.id)
                    ? [{ type: 'task.patch', taskId: task.id, fields: task } as const]
                    : []),
                { type: 'task.archive', taskIds, archivedAt },
            ];
        }
        case 'task.restore': {
            const task = answer.task as BackendTask | undefined;

            return task ? [{ type: 'task.put', task }] : [effect];
        }
        case 'label.put':
        case 'label.patch':
            return 'id' in answer ? [{ type: 'label.put', label: reply as BackendTaskLabel }] : [effect];
        case 'comment.put':
        case 'comment.patch':
            return 'id' in answer ? [{ type: 'comment.put', comment: reply as BackendTaskComment }] : [effect];
        default:
            return [effect];
    }
}

/** The board with one answered change in it. An answer older than what the board holds changes nothing. */
export function settleBoard(board: BackendTaskBoard, effect: TaskEffect, reply: unknown): TaskProjection {
    const effects = settledEffects(effect, reply).flatMap((settled): TaskEffect[] => {
        if (settled.type !== 'task.put') return [settled];

        const { id, revision, archivedAt } = settled.task;

        if ((board.tasks.find(task => task.id === id)?.revision ?? 0) > revision) return [];

        // The board holds no archived task.
        return archivedAt === null
            ? [settled]
            : [
                  { type: 'task.patch', taskId: id, fields: settled.task },
                  { type: 'task.archive', taskIds: [id], archivedAt },
              ];
    });

    return projectBoard(
        board,
        effects.map(settled => ({ id: '', effect: settled }))
    );
}
