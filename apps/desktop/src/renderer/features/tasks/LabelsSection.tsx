import { Button } from '@clowdy/components/Button';
import { Tag, TagGroup } from '@clowdy/components/Tag';
import { Plus } from '@clowdy/icons/14';
import { useRef, useState } from 'react';

import { Section } from './DetailSections';
import { LabelChip, LabelDot, useTaskLabels } from './LabelChips';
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
            <div className={styles.list}>
                {isReadOnly ? (
                    labels.map(label => <LabelChip key={label.id} label={label} />)
                ) : (
                    <TagGroup
                        aria-label="Task labels"
                        size="xs"
                        onRemove={keys => onChange?.(labelIds.filter(id => !keys.has(id)))}
                    >
                        {labels.map(label => (
                            <Tag
                                key={label.id}
                                data-label-id={label.id}
                                value={label.id}
                                textValue={label.name}
                                icon={<LabelDot color={label.color} />}
                            >
                                {label.name}
                            </Tag>
                        ))}
                    </TagGroup>
                )}
                {!isReadOnly && (
                    <Button
                        ref={trigger}
                        iconOnly
                        variant="filling"
                        size="xs"
                        aria-label="Add label"
                        tooltip="Add label"
                        onPress={() => setAnchor(trigger.current)}
                    >
                        <Plus />
                    </Button>
                )}
            </div>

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
