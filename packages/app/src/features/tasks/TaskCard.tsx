import * as m from '@clowdy/i18n/messages';
import { Box } from '@clowdy/icons/14';
import { memo } from 'react';

import { AgentChip } from '../../shared';
import { TaskAssigneeChip } from './AssigneeProperty';
import { LabelChips, useTaskLabels } from './LabelChips';
import styles from './TaskCard.module.css';
import { ChecklistChip, RollUpChip } from './TaskChips';
import { PriorityMark } from './taskPriority';

import type { Run, Task, TaskId } from '@clowdy/protocol';
import type { DragEvent } from 'react';
import type { TaskNotes } from './scopeView';

export interface TaskCardProps {
    task: Task;
    /** The runs executing the task now. */
    executors: Run[];
    /** The work inside the task, its checklist, and the task it is inside when the board draws it away from it. */
    notes: TaskNotes;
    /** Opens the task's own scope: what a press on its roll-up chip does. */
    onOpenScope: (taskId: TaskId) => void;
    /** The task is in the selection (`X`, Shift+arrows, Cmd/Ctrl-click). */
    isSelected: boolean;
    /** The detail panel shows this task. */
    isOpen: boolean;
    isDragging: boolean;
    onDragStart: (event: DragEvent<HTMLElement>, taskId: TaskId) => void;
    onDragEnd: () => void;
}

/** The same agents, in the same order: the runs are rebuilt with every change of the project's runs, and a card that shows the same ones needs no new draw. */
const sameRuns = (a: readonly Run[], b: readonly Run[]) =>
    a.length === b.length && a.every((run, index) => run.id === b[index].id && run.status === b[index].status);

/**
 * A task on the board: key (and the task it is inside, when the board shows it away from its parent), title, the chips for its checklist, the work inside it and
 * its labels, and a chip for each agent working on it. Drag it to another column to change its status.
 * Clicks and keys are read by the screen from `data-task-id`, not here, so a card has no handler of its own.
 * A card draws again only when what it shows changes, so a board of hundreds stays quick while the person types in the search or moves the cursor.
 */
export const TaskCard = memo(function TaskCard({
    task,
    executors,
    notes,
    onOpenScope,
    isSelected,
    isOpen,
    isDragging,
    onDragStart,
    onDragEnd,
}: TaskCardProps) {
    const { rollUp, checklist, parentKey } = notes;
    const labels = useTaskLabels(task);

    return (
        <article
            className={styles.card}
            data-task-id={task.id}
            data-selected={isSelected || undefined}
            data-open={isOpen || undefined}
            data-dragging={isDragging || undefined}
            draggable
            onDragStart={event => onDragStart(event, task.id)}
            onDragEnd={onDragEnd}
        >
            <span className={styles.key}>
                <Box aria-hidden width={12} height={12} />
                {task.key}
                <PriorityMark priority={task.priority} />
                {parentKey && (
                    <span className={styles.parent} title={m.desktop_task_child_of({ key: parentKey })}>
                        {m.desktop_task_in_parent({ key: parentKey })}
                    </span>
                )}
            </span>
            <button type="button" className={styles.title} aria-pressed={isSelected} aria-current={isOpen || undefined}>
                {task.title}
            </button>
            {(checklist || rollUp || labels.length > 0 || task.assignees?.length) && (
                <div className={styles.chips}>
                    {checklist && <ChecklistChip checklist={checklist} />}
                    {rollUp && <RollUpChip rollUp={rollUp} taskKey={task.key} onPress={() => onOpenScope(task.id)} />}
                    <LabelChips labels={labels} />
                    <TaskAssigneeChip task={task} />
                </div>
            )}
            {executors.length > 0 && (
                <div className={styles.agents} data-task-control>
                    {executors.map(run => (
                        <AgentChip key={run.id} run={run} />
                    ))}
                </div>
            )}
        </article>
    );
}, sameCard);

function sameCard(previous: TaskCardProps, next: TaskCardProps): boolean {
    for (const key of Object.keys(next) as (keyof TaskCardProps)[])
        if (key !== 'executors' && previous[key] !== next[key]) return false;

    return sameRuns(previous.executors, next.executors);
}
