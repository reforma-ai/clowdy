import { Chip } from '@clowdy/components/Chip';

import { startTask } from '../features/tasks/commands';
import { StatusIcon, statusTone } from '../features/tasks/status';
import { runsByTask, startBlockedReason } from '../features/tasks/taskView';
import { useProjectState, useProjectUi } from '../stores';
import { TaskPreview } from './TaskPreview';
import { useRunLabel } from './useRunLabel';

import type { Task, TaskStatus } from '@clowdy/protocol';
import type { PressEvent } from 'react-aria-components';

export interface TaskChipProps {
    task: Pick<Task, 'id' | 'key' | 'title'> & Partial<Pick<Task, 'statusId'>>;
    /** What a press does. By default it opens the task in the Tasks tab of the side panel. */
    onPress?: (event: PressEvent) => void;
    onPressStart?: (event: PressEvent) => void;
    className?: string;
}

/** The icon of a task chip: the status's own icon in its tone, or nothing for a status the workflow no longer has. */
export function taskChipIcon(status: TaskStatus | undefined) {
    return status && <StatusIcon category={status.category} size={12} />;
}

/** A task key with the current status's icon and tone, opening the task when pressed. Its name carries the status, which the icon shows. */
export function TaskChipButton({ task, onPress, onPressStart, className }: TaskChipProps) {
    const project = useProjectState();
    const current = project.taskById(task.id);
    const ui = useProjectUi();
    const labelOf = useRunLabel();
    const blocked =
        project.source?.whyNot('start') ??
        startBlockedReason(runsByTask(project.runTaskLinks.values(), project.runs).get(task.id), labelOf);
    const statusId = current?.statusId ?? task.statusId;
    const status = project.statuses.find(candidate => candidate.id === statusId);

    return (
        <TaskPreview
            title={current?.title ?? task.title}
            description={current?.description}
            start={
                project.tasks.has(task.id)
                    ? {
                          blocked,
                          prominent: status?.category === 'todo',
                          onPress: () => startTask(project, ui, task.id),
                      }
                    : undefined
            }
        >
            {previewId => (
                <Chip
                    className={className}
                    tone={statusTone(status?.category)}
                    icon={taskChipIcon(status)}
                    aria-describedby={previewId}
                    aria-label={status ? `${task.key}, ${status.name}` : undefined}
                    onPress={onPress}
                    onPressStart={onPressStart}
                >
                    {task.key}
                </Chip>
            )}
        </TaskPreview>
    );
}

export function TaskChip({ task, onPress, className }: TaskChipProps) {
    const ui = useProjectUi();

    return <TaskChipButton task={task} className={className} onPress={onPress ?? (() => ui.openTask(task.id))} />;
}
