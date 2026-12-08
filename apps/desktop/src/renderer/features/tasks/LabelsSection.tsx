import { Button } from '@clowdy/components/Button';
import { Close, Plus } from '@clowdy/icons/14';
import { useRef, useState } from 'react';

import { None, Section } from './DetailSections';
import { LabelChip, useTaskLabels } from './LabelChips';
import { LabelPicker } from './LabelPicker';
import styles from './LabelsSection.module.css';

import type { Task, TaskLabelId } from '@clowdy/protocol';

export interface LabelsSectionProps {
    task: Pick<Task, 'labelIds'>;
    /** Puts the task's labels as this whole list (the order they are on). Needed unless the section is read only. */
    onChange?: (labelIds: TaskLabelId[]) => void;
    /** The labels are only read: an archived task has no Add and no Remove. */
    isReadOnly?: boolean;
    /** The picker may make and change labels. On when absent. */
    canAdminister?: boolean;
}

/**
 * The task's labels as chips, each with a button that takes it off, and **Add label**, which opens a picker of the project's labels (`LabelPicker`): toggle one, make one by typing a
 * name that no label has, or change and delete one. A refusal of the daemon is the usual toast, and the chips follow the store, which changes when the daemon's event arrives.
 */
export function LabelsSection({ task, onChange, isReadOnly = false, canAdminister = true }: LabelsSectionProps) {
    const trigger = useRef<HTMLButtonElement>(null);
    const [anchor, setAnchor] = useState<Element | null>(null);
    const labels = useTaskLabels(task);
    // What the task carries that the project has a label for: a stale id is never sent back.
    const labelIds = labels.map(label => label.id);

    return (
        <Section title="Labels" count={labels.length}>
            {labels.length === 0 && <None>No labels</None>}

            {labels.length > 0 && (
                <div className={styles.list}>
                    {labels.map(label => (
                        <span key={label.id} className={styles.removable}>
                            <LabelChip label={label} />
                            {!isReadOnly && (
                                <Button
                                    iconOnly
                                    size="xs"
                                    variant="filling"
                                    aria-label={`Remove label ${label.name}`}
                                    onPress={() => onChange?.(labelIds.filter(id => id !== label.id))}
                                >
                                    <Close />
                                </Button>
                            )}
                        </span>
                    ))}
                </div>
            )}

            {!isReadOnly && (
                <div className={styles.action}>
                    <Button
                        ref={trigger}
                        variant="bordered"
                        size="sm"
                        aria-label="Add label"
                        onPress={() => setAnchor(trigger.current)}
                    >
                        <Plus />
                        Add label
                    </Button>
                </div>
            )}

            {anchor && onChange && (
                <LabelPicker
                    anchor={anchor}
                    labelIds={labelIds}
                    onChange={onChange}
                    onClose={() => setAnchor(null)}
                    canAdminister={canAdminister}
                />
            )}
        </Section>
    );
}
