import { Chip } from '@clowdy/components/Chip';
import * as m from '@clowdy/i18n/messages';
import { cn } from '@clowdy/lib';

import { useProjectState } from '../../stores';
import styles from './LabelChips.module.css';
import { labelsOf, MAX_SHOWN_LABELS, splitLabels } from './taskLabels';

import type { Task, TaskLabel } from '@clowdy/protocol';

/** The color of a label, as a dot. The color is data, so it is the one inline style. */
export function LabelDot({ color }: { color: string }) {
    return <span aria-hidden className={styles.dot} style={{ backgroundColor: color }} />;
}

/** A label as one chip, the same on a card, a row and the details: its color as a dot, then its name, cut with an ellipsis when it is long. `Blocked` is a label like any other. */
export function LabelChip({ label }: { label: TaskLabel }) {
    return (
        <Chip
            className={styles.chip}
            icon={<LabelDot color={label.color} />}
            role="img"
            aria-label={m.desktop_label_named({ name: label.name })}
            title={label.name}
            data-label-id={label.id}
        >
            {label.name}
        </Chip>
    );
}

/** The task's labels in the project's words: what its `labelIds` name. */
export function useTaskLabels(task: Pick<Task, 'labelIds'>): TaskLabel[] {
    return labelsOf(task, useProjectState().labelById);
}

/**
 * The first labels of a task as chips, then one `+N` chip for the rest (its tip names them), as a fragment for the chip row of a card or a row to put in its own flow. Nothing for
 * no labels. A card and a row only say what is there: the details have the whole list, and the way to change it.
 */
export function LabelChips({ labels, max = MAX_SHOWN_LABELS }: { labels: readonly TaskLabel[]; max?: number }) {
    const { shown, hidden } = splitLabels(labels, max);
    const names = hidden.map(label => label.name).join(', ');

    return (
        <>
            {shown.map(label => (
                <LabelChip key={label.id} label={label} />
            ))}
            {hidden.length > 0 && (
                <Chip
                    role="img"
                    aria-label={m.desktop_settings_task_hidden_label_count({ count: hidden.length, names })}
                    title={names}
                    data-label-more=""
                >
                    {`+${hidden.length}`}
                </Chip>
            )}
        </>
    );
}

/**
 * The labels of one task for a row of a table or a list, which cannot call `useTaskLabels` where it draws: the chips in a group that takes at most half the row, so a long name
 * or many labels never push the title out. Nothing at all for a task with no labels.
 */
export function TaskLabelChips({ task, className }: { task: Pick<Task, 'labelIds'>; className?: string }) {
    const labels = useTaskLabels(task);

    return labels.length === 0 ? null : (
        <span className={cn(styles.group, className)}>
            <LabelChips labels={labels} />
        </span>
    );
}
