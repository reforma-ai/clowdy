import { startTask } from '../features/tasks/commands';
import { runsByTask, startBlockedReason } from '../features/tasks/taskView';
import { useOptionalRootStore, useProjectState, useProjectUi } from '../stores';
import { useRunLabel } from './useRunLabel';

import type { TaskId } from '@clowdy/protocol';

/** The same start action for a task chip and a task-list preview. */
export function useTaskPreviewStart() {
    const root = useOptionalRootStore();
    const project = useProjectState();
    const ui = useProjectUi();
    const labelOf = useRunLabel();
    const taskRuns = runsByTask(project.runTaskLinks.values(), project.runs);

    return (taskId: TaskId, onStarted?: () => void) => {
        const task = project.tasks.get(taskId);
        if (!task) return undefined;

        return {
            blocked: project.source?.whyNot('start') ?? startBlockedReason(taskRuns.get(taskId), labelOf),
            prominent: project.statuses.find(status => status.id === task.statusId)?.category === 'todo',
            onPress: () => {
                if (!startTask(project, ui, taskId, root ?? undefined)) return false;
                onStarted?.();
                return true;
            },
        };
    };
}
