import { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef } from 'react';

import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { scopeContent, taskNotes, tasksMode } from './scopeView';
import { taskNav } from './taskNav';
import { keepAmong, TaskTree } from './taskTree';
import { filterTasks, isFiltering } from './taskView';

import type { Task, TaskId } from '@clowdy/protocol';
import type { ListCursor } from '../../hotkeys/listCursor';
import type { TasksView } from '../../stores';
import type { TaskNotes } from './scopeView';
import type { TaskCommandDeps } from './taskCommands';
import type { TaskFilter } from './taskView';

export interface UseTasksScopeOptions {
    cursor: ListCursor;
    filter: TaskFilter;
}

/**
 * What the Tasks screen shows and how it moves: the scope (a task, or the project's roots), the view it is drawn in, the content of that view with the filter in it,
 * and the cursor's grid, which follows the content. The view is the project's own at the roots and the task page's inside a task, and the sub-tasks toggle is one for both.
 * While the archive is shown the scope is still the same (it comes back when the archive is left), but the cursor walks nothing.
 */
export function useTasksScope({ cursor, filter }: UseTasksScopeOptions) {
    const root = useRootStore();
    const project = useProjectState();
    const ui = useProjectUi();
    const tasks = project.taskList;
    const tree = useMemo(() => new TaskTree(tasks, project.statuses), [tasks, project.statuses]);
    const scopeId = ui.resolveTasksScope(project.tasks);
    const scope = scopeId === null ? undefined : project.tasks.get(scopeId);
    const view: TasksView = scopeId === null ? ui.tasksView : ui.taskPageView;
    const isArchive = ui.tasksArchive && project.source?.supports('archive') !== false;
    const mode = tasksMode(view, ui.tasksSubtasks);
    // Each piece is made again only when what it reads changes: a key typed in the search remakes the filter's matches and the rows, never the tree.
    // The search field shows a key at once, and the view follows in a render of its own, which a next key can cut short.
    const shownFilter = useDeferredValue(filter);
    const keep = useMemo(
        () => (isFiltering(shownFilter) ? keepAmong(filterTasks(tasks, shownFilter)) : undefined),
        [tasks, shownFilter]
    );
    const collapsed = ui.tasksCollapsed;
    const content = useMemo(
        () => scopeContent(tree, project.statuses, scopeId, mode, { collapsed, keep }),
        [tree, project.statuses, scopeId, mode, collapsed, keep]
    );
    // A task's notes describe it and not the filter, so they are kept for as long as the tree and the scope are the same, and a card or row that draws again reads them back.
    const withParent = mode !== 'tree';
    const notesOf = useMemo(() => {
        const notes = new WeakMap<Task, TaskNotes>();

        return (task: Task) => {
            let note = notes.get(task);

            if (!note) {
                note = taskNotes(tree, task, { scope: scopeId, withParent });
                notes.set(task, note);
            }

            return note;
        };
    }, [tree, scopeId, withParent]);
    // The tasks of the first level that have tasks inside them: the list's "Show sub-tasks" folds them, and is on while any of them is open.
    const foldable = useMemo(
        () => (mode === 'tree' ? tree.childrenOf(scopeId).filter(task => tree.childrenOf(task.id).length > 0) : []),
        [tree, scopeId, mode]
    );
    const showSubtasks =
        mode === 'tree'
            ? foldable.length === 0 || foldable.some(task => !collapsed.includes(task.id))
            : ui.tasksSubtasks;
    const setShowSubtasks = (show: boolean) => {
        if (mode !== 'tree') ui.setTasksSubtasks(show);
        else if (show) ui.expandTasks(tree.descendantsOf(scopeId).map(task => task.id));
        else ui.collapseTasks(foldable.map(task => task.id));
    };
    // The task whose insides the person just went out of, so the way up puts the cursor on it, as a file manager selects the folder you came out of.
    const left = useRef<TaskId | null>(null);

    // The cursor walks what the view draws. It follows the open task when that changes from elsewhere (a dependency link, a chip in Chats).
    useLayoutEffect(() => {
        // The archive is drawn in place of the scope, and the keys that act on the cursor's tasks must not reach tasks that are not on show.
        cursor.setGrid(isArchive ? [] : content.grid, ui.taskId);

        // Only once the screen shows another scope: a render that comes before the change is not the one.
        if (left.current !== null && left.current !== scopeId) {
            if (cursor.has(left.current)) cursor.setCursor(left.current);

            left.current = null;
        }
    });

    // Folds of tasks that are gone (deleted, archived) are let go, so what is kept stays as small as the folds that matter.
    useEffect(() => ui.forgetCollapsedTasks(project.tasks), [ui, project, tasks]);

    const open = (taskId: TaskId | null) => {
        if (taskId !== scopeId) left.current = scopeId;

        ui.setTasksScope(taskId);
    };

    const setView = (next: TasksView) => (scopeId === null ? ui.setTasksView(next) : ui.setTaskPageView(next));
    const up = () => {
        if (scope) open(tree.parentOf(scope)?.id ?? null);
    };

    // What the Tasks commands ask of the scope: the view, the tree's folds, going into a task and up.
    const commandDeps: Pick<
        TaskCommandDeps,
        | 'view'
        | 'setView'
        | 'scope'
        | 'isArchive'
        | 'leaveArchive'
        | 'rows'
        | 'setFolded'
        | 'openScope'
        | 'goUp'
        | 'canHaveChildren'
    > = {
        view: () => view,
        setView,
        scope: () => scopeId,
        isArchive: () => isArchive,
        leaveArchive: () => ui.setTasksArchive(false),
        rows: () => content.rows,
        setFolded: (taskId, folded) => {
            if (ui.tasksCollapsed.includes(taskId) !== folded) ui.toggleTaskCollapsed(taskId);
        },
        openScope: open,
        goUp: up,
        canHaveChildren: taskId => {
            const task = project.tasks.get(taskId);

            return task !== undefined && tree.canHaveChildren(task);
        },
    };

    return {
        /** The archive is shown in place of the scope. */
        isArchive,
        /** The filter narrows what `content` holds: the filter as the view follows it, a render after a key in the search. */
        isFiltering: isFiltering(shownFilter),
        scope,
        /** The tasks above the scope, the root first. */
        ancestors: scope ? tree.ancestorsOf(scope) : [],
        tree,
        view,
        content,
        /** What a card or a row says besides its name. */
        notesOf,
        /** The board draws the tasks below the first level; the list shows the insides of the first level's tasks. */
        showSubtasks,
        setShowSubtasks,
        /** The list has no task with insides to fold, so its "Show sub-tasks" has nothing to do. */
        hasNoSubtasks: mode === 'tree' && foldable.length === 0,
        /** Shows the insides of a task, or the roots with `null`. */
        open,
        setView,
        commandDeps,
        /** The store as the screen's own clicks and keys navigate with it: the tasks they open are drawn already, so nothing moves to show them. */
        nav: taskNav(root, project, ui, { reveal: false }),
    };
}
