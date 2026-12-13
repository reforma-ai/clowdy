import { Button } from '@clowdy/components/Button';
import { Checkbox } from '@clowdy/components/Checkbox';
import { GridList, GridListItem, RowActionButton, RowControls } from '@clowdy/components/List';
import * as m from '@clowdy/i18n/messages';
import { Close, Plus } from '@clowdy/icons/14';
import { useRef, useState } from 'react';

import { PickerPopover } from '../../shared/PickerPopover';
import styles from './DependencyList.module.css';
import { taskOptions } from './pickerOptions';
import { dependencyState } from './taskView';

import type { Task, TaskId, TaskStatus } from '@clowdy/protocol';
import type { TaskReading } from './useTaskReadings';

export interface DependencyListProps {
    ids: readonly TaskId[];
    tasks: ReadonlyMap<TaskId, Task>;
    statuses: readonly TaskStatus[];
    /** The tasks that may still be added; see `dependencyCandidates`. */
    candidates: readonly Task[];
    onAdd: (taskId: TaskId) => void;
    onRemove: (taskId: TaskId) => void;
    /** Opens a dependency. A dialog has nowhere to go and leaves it out. */
    onOpen?: (taskId: TaskId) => void;
    /**
     * What the project and the daemon say of the dependencies the board does not hold (`useTaskReadings`): an archived task is a dependency that is done, and shows with its
     * key and title. Without it such a dependency is a removed task, which is all a dialog for a task that is not made yet can say.
     */
    readings?: ReadonlyMap<TaskId, TaskReading>;
    /** The list is only read: a dependency of an archived task has no Remove and nothing is added. */
    isReadOnly?: boolean;
}

/** What stands in the place of a dependency that no task is known for. */
function goneText(reading: TaskReading | undefined): string {
    if (reading?.status === 'loading') return m.desktop_workspace_loading();

    return reading?.status === 'failed'
        ? m.desktop_workspace_couldn_t_read_the_task()
        : m.desktop_workspace_removed_task();
}

/** The tasks one depends on, each with a checkbox that is ticked once that task is closed, Done or Canceled (an archived one is), and a picker to add more. */
export function DependencyList({
    ids,
    tasks,
    statuses,
    candidates,
    onAdd,
    onRemove,
    onOpen,
    readings,
    isReadOnly = false,
}: DependencyListProps) {
    const trigger = useRef<HTMLButtonElement>(null);
    const [anchor, setAnchor] = useState<Element | null>(null);

    return (
        <div className={styles.list}>
            {ids.length > 0 && (
                <GridList aria-label={m.desktop_workspace_dependencies()}>
                    {ids.map(id => {
                        const reading = readings?.get(id);
                        const dependency = tasks.get(id) ?? (reading?.status === 'ready' ? reading.task : undefined);
                        const { resolved, label } = dependencyState(
                            statuses.find(status => status.id === dependency?.statusId)?.category
                        );

                        return (
                            <GridListItem
                                key={id}
                                id={id}
                                text={dependency ? `${dependency.key}  ${dependency.title}` : goneText(reading)}
                                description={
                                    dependency?.archivedAt !== undefined ? m.desktop_workspace_archived() : undefined
                                }
                                onAction={dependency && onOpen ? () => onOpen(id) : undefined}
                                icon={
                                    <Checkbox
                                        size="sm"
                                        isReadOnly
                                        excludeFromTabOrder
                                        isSelected={resolved}
                                        aria-label={label}
                                        className={styles.check}
                                    />
                                }
                                endAffix={
                                    !isReadOnly && (
                                        <RowControls>
                                            <RowActionButton
                                                icon={<Close />}
                                                label={m
                                                    .desktop_remove_dependency_named({ key: dependency?.key ?? '' })
                                                    .trim()}
                                                onPress={() => onRemove(id)}
                                            />
                                        </RowControls>
                                    )
                                }
                            />
                        );
                    })}
                </GridList>
            )}

            {!isReadOnly && (
                <Button
                    ref={trigger}
                    size="sm"
                    variant="transparent"
                    className={styles.add}
                    isDisabled={candidates.length === 0}
                    disabledReason={m.desktop_no_task_dependency()}
                    onPress={() => setAnchor(trigger.current)}
                >
                    <Plus />
                    {m.desktop_workspace_add_dependency()}
                </Button>
            )}

            {anchor && (
                <PickerPopover
                    anchor={anchor}
                    options={taskOptions(candidates, statuses)}
                    aria-label={m.desktop_workspace_add_dependency()}
                    placeholder={m.desktop_workspace_find_a_task()}
                    onPick={id => onAdd(id)}
                    onClose={() => setAnchor(null)}
                />
            )}
        </div>
    );
}
