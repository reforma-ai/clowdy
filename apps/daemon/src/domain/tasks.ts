import { isClosedCategory, localTaskAssignees, MAX_TASK_DEPTH } from '@clowdy/protocol';

import { recordActivity } from '../db/activity';
import { chatIdsOfTask, insertChatTaskLink } from '../db/chats';
import { listStatuses, takeTaskNumber } from '../db/projects';
import { insertRunTaskLink, linksOfTask } from '../db/runs';
import {
    childIdsOf,
    deleteTask as deleteTaskRow,
    dependenciesOf,
    dependentsOf,
    getTask,
    getTaskByNumber,
    listAllTasks,
    upsertTask,
} from '../db/tasks';
import { CommandError, invalid, notFound } from '../errors';
import { newId } from '../ids';
import { requireChat } from './chats';
import { requireProject, requireStatus, statusOfCategory } from './projects';
import { checkLabelIds } from './taskLabels';
import { checkReferences, sameReferences } from './taskReferences';
import { TaskTree } from './taskTree';

import type {
    Actor,
    ChatTaskLink,
    Project,
    RunTaskLink,
    Task,
    TaskReference,
    TaskStatusCategory,
} from '@clowdy/protocol';
import type { AttachmentsService } from '../attachments/service';
import type { Store } from '../store';

export function requireTask(store: Store, taskId: string): Task {
    const task = getTask(store.db, taskId);

    if (!task) {
        throw notFound('Task', taskId);
    }

    return task;
}

/** A task in the archive takes no new work: a run starts on it only after it is restored. */
export function requireNotArchived(task: Task): void {
    if (task.archivedAt !== undefined) {
        throw invalid(`Task ${task.key} is archived: restore it first`);
    }
}

/**
 * The task a chat is started for (`task.start`, or `chat.create` with a `taskId`): one that exists and is not archived, and that no agent works on unless `force`.
 * `projectId` is the space the chat is made in, which the task must belong to.
 */
export function requireStartableTask(
    store: Store,
    runs: { activeRunsOfTask(taskId: string): readonly { name: string }[] },
    taskId: string,
    { projectId, force }: { projectId?: string; force?: boolean } = {}
): Task {
    const task = requireTask(store, taskId);

    if (projectId !== undefined && task.projectId !== projectId) {
        throw invalid(`Task ${task.key} belongs to another space`);
    }

    requireNotArchived(task);

    const [active] = runs.activeRunsOfTask(task.id);

    if (active && !force) {
        throw new CommandError('already_running', `Task ${task.key} already has an active run (${active.name})`);
    }

    return task;
}

/** Accepts a task id or a key such as `CLW-12` within the project; the orchestrator sees keys. */
export function resolveTask(store: Store, projectId: string, reference: string): Task {
    const byId = getTask(store.db, reference);

    if (byId) {
        if (byId.projectId !== projectId) {
            throw invalid(`Task ${reference} belongs to another space`);
        }

        return byId;
    }

    const byKey = findTaskByKey(store, requireProject(store, projectId), reference);

    if (!byKey) {
        throw notFound('Task', reference);
    }

    return byKey;
}

/**
 * The task of `project` that `key` names: `<taskPrefix>-<number>`, the prefix in any case, the task archived or not. `undefined` for anything else (another
 * project's prefix, no number, a number nobody has), so a caller decides what that means.
 */
export function findTaskByKey(store: Store, project: Project, key: string): Task | undefined {
    const match = /^(.+)-(\d+)$/.exec(key);

    return match && match[1].toUpperCase() === project.taskPrefix
        ? getTaskByNumber(store.db, project.id, Number(match[2]))
        : undefined;
}

/** Whether `taskId` already depends on any of `dependencies`, directly or through other tasks. */
function createsCycle(store: Store, taskId: string, dependencies: string[]): boolean {
    const seen = new Set<string>();
    const stack = [...dependencies];

    while (stack.length > 0) {
        const current = stack.pop() as string;

        if (current === taskId) {
            return true;
        }

        if (!seen.has(current)) {
            seen.add(current);
            stack.push(...dependenciesOf(store.db, current));
        }
    }

    return false;
}

/** Validates a dependency list: tasks of the same project, no repeats, no cycle through `taskId`. */
function checkDependencies(store: Store, projectId: string, taskId: string, references: string[]): string[] {
    const ids = [...new Set(references)];

    for (const id of ids) {
        const dependency = requireTask(store, id);

        if (dependency.projectId !== projectId) {
            throw invalid(`Task ${dependency.key} belongs to another space`);
        }

        if (createsCycle(store, taskId, [id])) {
            throw invalid(
                `Circular dependency: the task would depend on ${dependency.key}, which already depends on it`
            );
        }
    }

    return ids;
}

/**
 * Validates the parent `parentId` for `task` (a task being made, or one being moved) and returns its id. The parent is a task of the same project, not
 * the task itself nor one of the tasks inside it (that would close a loop), and the tree stays within `MAX_TASK_DEPTH` levels counting the levels of the
 * task's own subtree, so moving an epic under a deep task is refused as one move. An archived task is no parent for a task that is not archived (restore it
 * first): the child would stay on the board under a parent that is off it.
 */
function checkParent(
    store: Store,
    task: Pick<Task, 'id' | 'key' | 'projectId' | 'archivedAt'>,
    parentId: string
): string {
    const parent = requireTask(store, parentId);

    if (parent.projectId !== task.projectId) {
        throw invalid(`Task ${parent.key} belongs to another space`);
    }

    if (parent.id === task.id) {
        throw invalid(`Task ${task.key} cannot be its own parent`);
    }

    if (parent.archivedAt !== undefined && task.archivedAt === undefined) {
        throw invalid(`Task ${parent.key} is archived: restore it before putting tasks inside it`);
    }

    // The archived tasks are part of the tree: a task in the archive keeps its place in it and its depth.
    const tree = new TaskTree(listAllTasks(store.db, task.projectId));

    if (tree.ancestorsOf(parent.id).some(ancestor => ancestor.id === task.id)) {
        throw invalid(`Task ${parent.key} is inside ${task.key}, so it cannot be its parent`);
    }

    const inside = tree.heightOf(task.id);
    const reach = tree.depthOf(parent.id) + 1 + inside;

    if (reach > MAX_TASK_DEPTH) {
        throw invalid(
            `Too deep: ${task.key} under ${parent.key} would reach level ${reach}${inside > 0 ? `, counting the ${inside} level${inside === 1 ? '' : 's'} of tasks inside it` : ''}, and a tree has at most ${MAX_TASK_DEPTH} levels`
        );
    }

    return parent.id;
}

/** A title is what a person reads on a card: whitespace around it is dropped, and nothing but whitespace is refused. */
function cleanTitle(title: string): string {
    const trimmed = title.trim();

    if (!trimmed) {
        throw invalid('The task title cannot be empty');
    }

    return trimmed;
}

export interface NewTask {
    priority?: Task['priority'];
    estimate?: Task['estimate'];
    projectId: string;
    title: string;
    description?: string;
    statusId?: string;
    dependsOn?: string[];
    /** The files and folders the task points at; checked by `checkReferences`. */
    references?: TaskReference[];
    /** The id of the task this one is part of. */
    parentId?: string;
    /** The ids of the labels it carries; each must be a label of the project (`checkLabelIds`). */
    labelIds?: string[];
    assigneeUserId?: string | null;
    createdBy: Actor;
    /** The chat to link the task to. */
    chatId?: string;
}

function localAssignee(project: Project, id: string | null): string | undefined {
    if (id === null) return undefined;
    if (!localTaskAssignees(project.settings).some(member => member.id === id && !member.archived))
        throw invalid('The assignee must be a member of this Space');
    return id;
}

export function createTask(store: Store, input: NewTask): Task {
    return store.tx(() => {
        const project = requireProject(store, input.projectId);
        const chat = input.chatId ? requireChat(store, input.chatId) : undefined;

        if (chat && chat.projectId !== project.id) {
            throw invalid('The chat belongs to another space');
        }

        const status = input.statusId
            ? requireStatus(store, project.id, input.statusId)
            : statusOfCategory(store, project.id, 'todo');
        const id = newId('tsk');
        const number = takeTaskNumber(store.db, project.id);
        const now = Date.now();
        const task: Task = {
            id,
            projectId: project.id,
            number,
            key: `${project.taskPrefix}-${number}`,
            title: cleanTitle(input.title),
            ...(input.priority && { priority: input.priority }),
            ...(input.estimate && { estimate: input.estimate }),
            description: input.description ?? '',
            statusId: status.id,
            dependsOn: [],
            createdBy: input.createdBy,
            createdAt: now,
            updatedAt: now,
            ...(isClosedCategory(status.category) && { closedAt: now }),
        };

        task.dependsOn = checkDependencies(store, project.id, id, input.dependsOn ?? []);

        const references = checkReferences(project, input.references ?? []);

        if (references.length > 0) {
            task.references = references;
        }

        if (input.parentId !== undefined) {
            task.parentId = checkParent(store, task, input.parentId);
        }

        const labelIds = checkLabelIds(store, project.id, input.labelIds ?? []);

        if (labelIds.length > 0) {
            task.labelIds = labelIds;
        }

        if (input.assigneeUserId != null) task.assigneeUserId = localAssignee(project, input.assigneeUserId);

        upsertTask(store.db, task);
        recordActivity(store.db, {
            kind: 'task.created',
            at: now,
            projectId: project.id,
            taskId: task.id,
            chatId: chat?.id,
            runId: input.createdBy.kind === 'run' ? input.createdBy.runId : undefined,
            status: status.category,
        });
        store.emit(project.id, { type: 'task.upserted', task });

        if (chat) {
            linkChatTask(store, project.id, { chatId: chat.id, taskId: id });
        }

        return task;
    });
}

export interface TaskPatch {
    priority?: Task['priority'] | null;
    estimate?: Task['estimate'] | null;
    title?: string;
    description?: string;
    statusId?: string;
    dependsOn?: string[];
    /** The whole new list of references, checked by `checkReferences`; `[]` takes them all off, absent leaves them. */
    references?: TaskReference[];
    /** The id of the new parent; `null` makes the task a root; absent leaves it where it is. */
    parentId?: string | null;
    /** The whole new list of label ids, in order (`checkLabelIds`); `[]` takes them all off, absent leaves them. */
    labelIds?: string[];
    assigneeUserId?: string | null;
}

export function updateTask(store: Store, taskId: string, patch: TaskPatch): Task {
    return store.tx(() => {
        const task = requireTask(store, taskId);
        const next: Task = {
            ...task,
            title: patch.title === undefined ? task.title : cleanTitle(patch.title),
            description: patch.description ?? task.description,
            statusId: patch.statusId ? requireStatus(store, task.projectId, patch.statusId).id : task.statusId,
            dependsOn: patch.dependsOn
                ? checkDependencies(store, task.projectId, task.id, patch.dependsOn)
                : task.dependsOn,
        };

        if (patch.references !== undefined) {
            const references = checkReferences(
                requireProject(store, task.projectId),
                patch.references,
                task.references
            );

            if (references.length > 0) {
                next.references = references;
            } else {
                delete next.references;
            }
        }

        if (patch.labelIds !== undefined) {
            const labelIds = checkLabelIds(store, task.projectId, patch.labelIds);

            if (labelIds.length > 0) {
                next.labelIds = labelIds;
            } else {
                delete next.labelIds;
            }
        }

        if (patch.priority === null) delete next.priority;
        else if (patch.priority !== undefined) next.priority = patch.priority;
        if (patch.estimate === null) delete next.estimate;
        else if (patch.estimate !== undefined) next.estimate = patch.estimate;

        if (patch.assigneeUserId === null) delete next.assigneeUserId;
        else if (patch.assigneeUserId !== undefined)
            next.assigneeUserId = localAssignee(requireProject(store, task.projectId), patch.assigneeUserId);

        // A parent that does not change is not checked again: an edit of something else must not be refused for a tree that was fine when it was made.
        if (patch.parentId === null) {
            delete next.parentId;
        } else if (patch.parentId !== undefined && patch.parentId !== task.parentId) {
            next.parentId = checkParent(store, task, patch.parentId);
        }

        if (
            next.priority === task.priority &&
            next.estimate === task.estimate &&
            next.title === task.title &&
            next.description === task.description &&
            next.statusId === task.statusId &&
            next.dependsOn.join() === task.dependsOn.join() &&
            sameReferences(next.references, task.references) &&
            next.parentId === task.parentId &&
            next.assigneeUserId === task.assigneeUserId &&
            (next.labelIds ?? []).join() === (task.labelIds ?? []).join()
        ) {
            return task;
        }

        const to = categoryOf(store, next);
        const from = task.statusId === next.statusId ? to : categoryOf(store, task);
        const closed = isClosedCategory(to);

        // An archived task is closed, and stays so until it is restored: reopening it would leave work hidden from the board.
        if (task.archivedAt !== undefined && !closed) {
            throw invalid(`Task ${task.key} is archived: restore it before reopening it`);
        }

        const now = Date.now();

        // The closing time is when the task entered a closed status; a move between two closed ones (Done to Canceled) keeps it.
        if (!closed) {
            delete next.closedAt;
        } else if (!isClosedCategory(from)) {
            next.closedAt = now;
        }

        next.updatedAt = now;
        upsertTask(store.db, next);
        if (from !== to) {
            recordActivity(store.db, {
                kind: 'task.transition',
                at: now,
                projectId: task.projectId,
                taskId: task.id,
                from,
                to,
            });
        }
        store.emit(task.projectId, { type: 'task.upserted', task: next });

        return next;
    });
}

/** Moves a task to the project's first status of `category` (logic moving a task, not a person choosing a column). */
export function moveTask(store: Store, taskId: string, category: TaskStatusCategory): Task {
    return store.tx(() =>
        updateTask(store, taskId, {
            statusId: statusOfCategory(store, requireTask(store, taskId).projectId, category).id,
        })
    );
}

export function categoryOf(store: Store, task: Task): TaskStatusCategory {
    const status = listStatuses(store.db, task.projectId).find(candidate => candidate.id === task.statusId);

    return status?.category ?? 'todo';
}

/**
 * Removes the task with its links; tasks that depended on it lose that dependency, and the tasks inside it move up to its own parent (a root's become
 * roots), so the structure stays and no tree gets deeper. Its comments go with the row (foreign key cascade) and are announced by `task.deleted`
 * alone: they are not in the snapshot, so a client holds them only as the task's, and drops them with it. An archived task goes like any other, and a task
 * inside it keeps its own `archivedAt` through the move (an archived child under a parent on the board is a state the archive allows). Its files
 * go too when `attachments` is given (`AttachmentsService.removeOfTask`), as the `task.delete` command does.
 */
export function deleteTask(store: Store, taskId: string, attachments?: Pick<AttachmentsService, 'removeOfTask'>): void {
    store.tx(() => {
        const task = requireTask(store, taskId);

        // The task's own files go with it (their folders once this commits); a chat's file it held stays with the chat.
        attachments?.removeOfTask(task.id);
        const chatLinks: ChatTaskLink[] = chatIdsOfTask(store.db, taskId).map(chatId => ({ chatId, taskId }));
        const runLinks = linksOfTask(store.db, taskId);
        const now = Date.now();
        const changed = new Map<string, Task>();

        for (const id of dependentsOf(store.db, taskId)) {
            const dependent = requireTask(store, id);

            changed.set(id, {
                ...dependent,
                dependsOn: dependent.dependsOn.filter(dependencyId => dependencyId !== taskId),
                updatedAt: now,
            });
        }

        for (const id of childIdsOf(store.db, taskId)) {
            const moved: Task = { ...(changed.get(id) ?? requireTask(store, id)), updatedAt: now };

            if (task.parentId === undefined) {
                delete moved.parentId;
            } else {
                moved.parentId = task.parentId;
            }

            changed.set(id, moved);
        }

        deleteTaskRow(store.db, taskId);

        for (const link of chatLinks) {
            store.emit(task.projectId, { type: 'link.chatTask', link, present: false });
        }

        for (const link of runLinks) {
            store.emit(task.projectId, { type: 'link.runTask', link, present: false });
        }

        for (const moved of changed.values()) {
            upsertTask(store.db, moved);
            store.emit(task.projectId, { type: 'task.upserted', task: moved });
        }

        store.emit(task.projectId, { type: 'task.deleted', taskId });
    });
}

export function linkChatTask(store: Store, projectId: string, link: ChatTaskLink): void {
    store.tx(() => {
        if (insertChatTaskLink(store.db, link)) {
            store.emit(projectId, { type: 'link.chatTask', link, present: true });
        }
    });
}

export function linkRunTask(store: Store, projectId: string, link: RunTaskLink): void {
    store.tx(() => {
        if (insertRunTaskLink(store.db, link)) {
            store.emit(projectId, { type: 'link.runTask', link, present: true });
        }
    });
}
