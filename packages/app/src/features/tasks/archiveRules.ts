import * as m from '@clowdy/i18n/messages';
import { isClosedCategory } from '@clowdy/protocol';

import { TaskTree } from './taskTree';

import type { Task, TaskId, TaskStatus } from '@clowdy/protocol';

/*
 * What the archive asks of a task, as pure functions over the tasks the board holds: which open work an archive has to cancel, how the actions are worded, and what the
 * daemon's answers to `task.archive` and `task.unarchive` say. The daemon decides what it accepts (a task with an active run, or one below it, is refused whatever the
 * call says); nothing here guesses at that, and its reason reaches the person as the toast it gave.
 */

/**
 * The task and every task inside it that is not closed (a status the workflow no longer has counts as open, as the daemon reads it): what `task.archive` with `cancel`
 * moves to Canceled before it archives them. Empty for a task that can be archived as it is. Read from the tree of the board, so it is what the person sees now.
 */
export function openWork(task: Task, tree: TaskTree, statuses: readonly TaskStatus[]): Task[] {
    const closed = new Set(statuses.filter(status => isClosedCategory(status.category)).map(status => status.id));

    return [task, ...tree.descendantsOf(task.id)].filter(candidate => !closed.has(candidate.statusId));
}

export interface ArchivableCompletedTasks {
    /** Top-level eligible closed tasks to archive (each takes its closed subtree with it). */
    roots: Task[];
    /** Every on-board task that will move to the archive (the roots and all of their closed descendants). */
    tasks: Task[];
    /** Total number of tasks moving to the archive (`tasks.length`). */
    totalCount: number;
}

/**
 * Selects completed (`done` or `canceled`) task subtrees that are safe to archive together without breaking any open parent's
 * progress roll-up or interrupting an active run or live claim. Only on-board root subtrees whose every task (root and all
 * descendants) is closed and has no active run are eligible; closed sub-tasks inside an open parent stay on the board.
 */
export function archivableCompletedTasks(
    tasks: readonly Task[],
    statuses: readonly TaskStatus[],
    activeRunTaskIds?: ReadonlySet<TaskId>
): ArchivableCompletedTasks {
    const closed = new Set(statuses.filter(status => isClosedCategory(status.category)).map(status => status.id));
    const tree = new TaskTree(tasks, statuses);
    const roots: Task[] = [];
    const all: Task[] = [];

    for (const root of tree.childrenOf(null)) {
        if (!closed.has(root.statusId) || activeRunTaskIds?.has(root.id)) continue;

        const descendants = tree.descendantsOf(root.id);
        const eligible = descendants.every(task => closed.has(task.statusId) && !activeRunTaskIds?.has(task.id));

        if (!eligible) continue;

        roots.push(root);
        all.push(root, ...descendants);
    }

    return { roots, tasks: all, totalCount: all.length };
}

/** What a task is called in a sentence: its key for one task, a count for several. */
const subject = (tasks: readonly Pick<Task, 'key'>[]) =>
    tasks.length === 1 ? tasks[0].key : m.desktop_workspace_task_count({ count: tasks.length });

/** The wording of the archive action over some tasks: a menu item, a button, the offer to undo. `isOpen` is whether any of them has open work, which the archive cancels. */
export function archiveWording(tasks: readonly Pick<Task, 'key'>[], isOpen: boolean) {
    return {
        /** The menu item and the panel's button: m.desktop_conversation_archive(), with the count for several tasks. */
        action:
            tasks.length > 1
                ? isOpen
                    ? m.desktop_workspace_archive_cancel_subject({ subject: subject(tasks) })
                    : m.desktop_workspace_archive_subject({ subject: subject(tasks) })
                : isOpen
                  ? m.desktop_workspace_cancel_and_archive_text()
                  : m.desktop_workspace_archive_action(),
        /** The offer to undo, after the archive. */
        done: isOpen
            ? m.desktop_workspace_archive_canceled_subject({ subject: subject(tasks) })
            : m.desktop_workspace_archive_done_subject({ subject: subject(tasks) }),
    };
}

/** The question before work that is open is canceled: what goes to the archive and how many open tasks are canceled, as the daemon will do it. */
export function cancelDialog(
    tasks: readonly Pick<Task, 'key' | 'title'>[],
    openCount: number
): { title: string; message: string; confirmLabel: string } {
    const what =
        tasks.length === 1
            ? m.desktop_workspace_archive_single_scope({ title: tasks[0].title })
            : m.desktop_workspace_archive_multiple_scope({ count: tasks.length });

    return {
        title: m.desktop_workspace_archive_cancel_question({ subject: subject(tasks) }),
        message: m.desktop_workspace_archive_cancel_open_count({ what, count: openCount }),
        get confirmLabel() {
            return m.desktop_workspace_cancel_and_archive_text();
        },
    };
}

/** What the daemon answers to `task.archive` and `task.unarchive`: the task asked for, and the ids of the tasks the call archived, canceled or restored. */
export interface ArchiveReply {
    archived: TaskId[];
    canceled: TaskId[];
    restored: TaskId[];
}

const idsOf = (value: unknown): TaskId[] =>
    Array.isArray(value) ? value.filter((id): id is TaskId => typeof id === 'string') : [];

/** The lists of an answer; nothing for what is not there. The daemon and the fixture daemon answer `{ task, archived, canceled }` and `{ task, restored }`. */
export function archiveReply(data: unknown): ArchiveReply {
    const reply = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;

    return { archived: idsOf(reply.archived), canceled: idsOf(reply.canceled), restored: idsOf(reply.restored) };
}
