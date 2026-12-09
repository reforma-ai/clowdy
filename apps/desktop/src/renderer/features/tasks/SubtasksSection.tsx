import { GridList, GridListItem } from '@clowdy/components/List';
import { Plus } from '@clowdy/icons/14';

import { Section } from './DetailSections';
import styles from './SubtasksSection.module.css';
import { StatusIcon } from './status';
import { RollUpChip } from './TaskChips';
import { DEPTH_LIMIT_HINT } from './taskTree';

import type { Task, TaskId, TaskStatus } from '@clowdy/protocol';
import type { Rollup } from './taskTree';

export interface SubtasksSectionProps {
    task: Pick<Task, 'key'>;
    /** The tasks directly inside the task, in workflow status order and then number (`TaskTree.childrenOf`). */
    subtasks: readonly Task[];
    /** The work inside the task over everything below it, at any depth (`TaskTree.rollUp`). */
    rollUp: Rollup | undefined;
    statuses: readonly TaskStatus[];
    /** The task can hold tasks: it is not at the last level the daemon allows. */
    canHaveChildren: boolean;
    /** Opens a sub-task in the panel. */
    onOpen: (taskId: TaskId) => void;
    /** Opens the "New task" dialog for a task inside this one. */
    onCreate: () => void;
}

/**
 * The tasks directly inside the task, each with its status, key and title, which opens it; the work done below them at any depth in the header, and a
 * button for a new one. Every task has the section, so the first sub-task is made from here: a task with nothing inside it says so, and one at the last level
 * has the button off with the reason.
 */
export function SubtasksSection({
    task,
    subtasks,
    rollUp,
    statuses,
    canHaveChildren,
    onOpen,
    onCreate,
}: SubtasksSectionProps) {
    return (
        <Section title="Sub-tasks" aside={rollUp && <RollUpChip rollUp={rollUp} taskKey={task.key} />}>
            <GridList aria-label="Sub-tasks" className={styles.list}>
                {subtasks.map(subtask => {
                    const status = statuses.find(candidate => candidate.id === subtask.statusId);
                    return (
                        <GridListItem
                            key={subtask.id}
                            id={subtask.id}
                            text={`${subtask.key}  ${subtask.title}`}
                            icon={status && <StatusIcon category={status.category} />}
                            onAction={() => onOpen(subtask.id)}
                        />
                    );
                })}
                <GridListItem
                    id="create-subtask"
                    text="New sub-task"
                    icon={<Plus />}
                    isDisabled={!canHaveChildren}
                    description={!canHaveChildren ? DEPTH_LIMIT_HINT : undefined}
                    onAction={onCreate}
                />
            </GridList>
        </Section>
    );
}
