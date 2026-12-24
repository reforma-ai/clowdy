import { Breadcrumb } from '@clowdy/components/Breadcrumb';
import * as m from '@clowdy/i18n/messages';
import { runInAction } from 'mobx';

import type { Task, TaskId } from '@clowdy/protocol';

export type TaskCrumb = Pick<Task, 'id' | 'key'>;

export interface TaskCrumbsProps {
    /** The place of a scope: the tasks above it, the root first, and the task itself. Without it the screen is at the project's roots. */
    path?: { ancestors: readonly TaskCrumb[]; task: TaskCrumb };
    /** The screen shows the project's archive in place of the scope. */
    isArchive: boolean;
    /** The key of the open task, the last crumb. Without it the scope or the archive is the last one. */
    taskKey?: string;
    /** The open task's parent chain, root first. When provided on an open non-archived task, breadcrumbs follow its real ancestors and open the clicked parent task. */
    taskAncestors?: readonly TaskCrumb[];
    /** Opens an ancestor task in the detail panel when clicking its crumb. */
    onOpenTask?: (taskId: TaskId) => void;
    /** A press on a crumb: show the insides of that task, or the project's roots with `null`. */
    onOpenScope: (taskId: TaskId | null) => void;
    onArchiveChange: (isArchive: boolean) => void;
    /** A press on the crumb of the place the open task was opened from: back to that place, with the task closed. Given with `taskKey`. */
    onCloseTask?: () => void;
}

/** Where the screen is: `Tasks`, the tasks above the scope (or the open task's ancestors), the scope or the archive, and the open task. Every crumb but the last goes back to its place. */
export function TaskCrumbs({
    path,
    isArchive,
    taskKey,
    taskAncestors,
    onOpenTask,
    onOpenScope,
    onArchiveChange,
    onCloseTask,
}: TaskCrumbsProps) {
    const hasTask = taskKey !== undefined;
    const useTaskAncestors = hasTask && !isArchive && taskAncestors !== undefined;

    return (
        <Breadcrumb aria-label={m.desktop_workspace_task_path()}>
            <Breadcrumb.Link
                key="tasks"
                onPress={() => {
                    // At the roots already, the crumb only closes the task: a scope change would add a step to Back that changes nothing else.
                    if (!isArchive && !path) onCloseTask?.();
                    else
                        runInAction(() => {
                            onArchiveChange(false);
                            onOpenScope(null);
                        });
                }}
            >
                {m.desktop_workspace_tasks()}
            </Breadcrumb.Link>
            {useTaskAncestors &&
                taskAncestors.map(crumb => (
                    <Breadcrumb.Link key={crumb.id} onPress={() => onOpenTask?.(crumb.id)}>
                        {crumb.key}
                    </Breadcrumb.Link>
                ))}
            {!isArchive &&
                !useTaskAncestors &&
                path?.ancestors.map(crumb => (
                    <Breadcrumb.Link key={crumb.id} onPress={() => onOpenScope(crumb.id)}>
                        {crumb.key}
                    </Breadcrumb.Link>
                ))}
            {!isArchive &&
                !useTaskAncestors &&
                path &&
                !(hasTask && path.task.key === taskKey) &&
                (hasTask ? (
                    <Breadcrumb.Link key={path.task.id} onPress={onCloseTask}>
                        {path.task.key}
                    </Breadcrumb.Link>
                ) : (
                    <Breadcrumb.Page key={path.task.id}>{path.task.key}</Breadcrumb.Page>
                ))}
            {isArchive &&
                (hasTask ? (
                    <Breadcrumb.Link key="archive" onPress={onCloseTask}>
                        {m.desktop_workspace_archive()}
                    </Breadcrumb.Link>
                ) : (
                    <Breadcrumb.Page key="archive">{m.desktop_workspace_archive()}</Breadcrumb.Page>
                ))}
            {hasTask && <Breadcrumb.Page key="task">{taskKey}</Breadcrumb.Page>}
        </Breadcrumb>
    );
}
