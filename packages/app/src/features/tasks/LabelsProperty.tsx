import * as m from '@clowdy/i18n/messages';
import { Tag } from '@clowdy/icons/14';
import { useRef, useState } from 'react';

import { LabelDot, useTaskLabels } from './LabelChips';
import { LabelPicker } from './LabelPicker';
import styles from './LabelsProperty.module.css';
import { PropertyPill } from './PropertyPill';

import type { Task, TaskLabel, TaskLabelId } from '@clowdy/protocol';

export interface LabelsPropertyProps {
    task: Pick<Task, 'labelIds'>;
    /** Puts the task's labels as this whole list (the order they are on). Without it the pill only shows the labels. */
    onChange?: (labelIds: TaskLabelId[]) => void;
    /** The picker may make and change labels. On when absent. */
    canAdminister?: boolean;
}

/** The labels' colors as dots that overlap, the first on top. */
function StackedDots({ labels }: { labels: readonly TaskLabel[] }) {
    return (
        <span className={styles.stack}>
            {labels.map(label => (
                <LabelDot key={label.id} color={label.color} />
            ))}
        </span>
    );
}

/** At most this many dots stand for the labels of a task with several. */
const MAX_DOTS = 3;

/**
 * The task's labels as one pill: "Labels" in the muted tone for none, the label with its color for one, the colors stacked and "N labels" for more. A press opens the picker of the
 * project's labels (`LabelPicker`): tick a label on or off, make one by typing a name that no label has, or change and delete one. A refusal of the daemon is the usual toast, and the
 * pill follows the store, which changes when the daemon's event arrives.
 */
export function LabelsProperty({ task, onChange, canAdminister = true }: LabelsPropertyProps) {
    const trigger = useRef<HTMLButtonElement>(null);
    const [anchor, setAnchor] = useState<Element | null>(null);
    const labels = useTaskLabels(task);
    // What the task carries that the project has a label for: a stale id is never sent back.
    const labelIds = labels.map(label => label.id);
    const [first] = labels;
    const text =
        labels.length === 0
            ? m.desktop_workspace_labels()
            : labels.length === 1
              ? first.name
              : m.desktop_workspace_label_count({ count: labels.length });

    return (
        <>
            <PropertyPill
                ref={trigger}
                name={m.desktop_workspace_labels()}
                text={text}
                spoken={labels.length === 0 ? m.desktop_workspace_none() : labels.map(label => label.name).join(', ')}
                icon={
                    labels.length === 0 ? (
                        <Tag />
                    ) : labels.length === 1 ? (
                        <LabelDot color={first.color} />
                    ) : (
                        <StackedDots labels={labels.slice(0, MAX_DOTS)} />
                    )
                }
                isEmpty={labels.length === 0}
                isStatic={!onChange}
                onPress={() => setAnchor(trigger.current)}
            />

            {anchor && onChange && (
                <LabelPicker
                    anchor={anchor}
                    labelIds={labelIds}
                    onChange={onChange}
                    onClose={() => setAnchor(null)}
                    canAdminister={canAdminister}
                />
            )}
        </>
    );
}
