import * as m from '@clowdy/i18n/messages';
import { Oclock } from '@clowdy/icons/14';
import { useId } from 'react';

import styles from './taskPriority.module.css';

import type { TaskEstimate, TaskPriority } from '@clowdy/protocol';
import type { PickerOption } from '../../shared/PickerPopover';

/** The id of the "No priority" and "No estimate" rows: no value of either, so it cannot be mistaken for one. */
export const NO_VALUE = '@none';

/** The priorities from the most urgent down, as the picker lists them after "No priority"; the key of each is its place, 1 to 4. */
export const PRIORITIES: readonly TaskPriority[] = ['urgent', 'high', 'medium', 'low'];

export const PRIORITY_NAMES: Record<TaskPriority, string> = {
    get urgent() {
        return m.desktop_workspace_urgent();
    },
    get high() {
        return m.desktop_workspace_high();
    },
    get medium() {
        return m.desktop_workspace_medium();
    },
    get low() {
        return m.desktop_workspace_low();
    },
};

/** The estimates from the smallest up, as the picker lists them after "No estimate". */
export const ESTIMATES: readonly TaskEstimate[] = ['xs', 's', 'm', 'l', 'xl'];

export const ESTIMATE_NAMES: Record<TaskEstimate, string> = { xs: 'XS', s: 'S', m: 'M', l: 'L', xl: 'XL' };

/** How many of the three bars a priority fills. */
const FILLED_BARS: Record<Exclude<TaskPriority, 'urgent'>, number> = { high: 3, medium: 2, low: 1 };

/**
 * A priority as a 14px mark in the text's color: three dashes for none, a square with an exclamation mark for Urgent (in the danger tone), and three rising bars for
 * the rest, as many filled as the priority is high.
 */
export function PriorityIcon({ priority, size = 14 }: { priority: TaskPriority | undefined; size?: number }) {
    const mask = useId();

    if (priority === undefined)
        return (
            <svg aria-hidden width={size} height={size} viewBox="0 0 14 14" fill="currentColor">
                <rect x="1.5" y="6.25" width="2.5" height="1.5" rx="0.75" />
                <rect x="5.75" y="6.25" width="2.5" height="1.5" rx="0.75" />
                <rect x="10" y="6.25" width="2.5" height="1.5" rx="0.75" />
            </svg>
        );

    if (priority === 'urgent')
        return (
            <svg aria-hidden width={size} height={size} viewBox="0 0 14 14" className={styles.urgent}>
                <mask id={mask}>
                    <rect width="14" height="14" fill="white" />
                    <rect x="6.25" y="3.5" width="1.5" height="4.5" rx="0.75" fill="black" />
                    <circle cx="7" cy="10" r="0.9" fill="black" />
                </mask>
                <rect x="1" y="1" width="12" height="12" rx="3" fill="currentColor" mask={`url(#${mask})`} />
            </svg>
        );

    const filled = FILLED_BARS[priority];

    return (
        <svg aria-hidden width={size} height={size} viewBox="0 0 14 14" fill="currentColor">
            {[0, 1, 2].map(bar => (
                <rect
                    key={bar}
                    x={1.5 + bar * 4}
                    y={8 - bar * 3}
                    width="3"
                    height={4 + bar * 3}
                    rx="1"
                    className={bar < filled ? undefined : styles.empty}
                />
            ))}
        </svg>
    );
}

/** The mark of an estimate: a clock, muted when there is none. */
export function EstimateIcon({ size = 14 }: { size?: number }) {
    return <Oclock aria-hidden width={size} height={size} />;
}

/** The priority picker's rows: m.desktop_workspace_no_priority() first, then Urgent to Low, each with its mark and its key, 0 to 4. */
export function priorityOptions(): PickerOption[] {
    return [
        {
            id: NO_VALUE,
            get label() {
                return m.desktop_workspace_no_priority();
            },
            icon: <PriorityIcon priority={undefined} />,
            shortcut: '0',
        },
        ...PRIORITIES.map((priority, index) => ({
            id: priority,
            label: PRIORITY_NAMES[priority],
            icon: <PriorityIcon priority={priority} />,
            shortcut: String(index + 1),
        })),
    ];
}

/** The estimate picker's rows: m.desktop_workspace_no_estimate() first, then XS to XL. */
export function estimateOptions(): PickerOption[] {
    return [
        {
            id: NO_VALUE,
            get label() {
                return m.desktop_workspace_no_estimate();
            },
            icon: <EstimateIcon />,
        },
        ...ESTIMATES.map(estimate => ({ id: estimate, label: ESTIMATE_NAMES[estimate], icon: <EstimateIcon /> })),
    ];
}

/** A task's priority as a small mark for a card or a row, named for a screen reader. Nothing is drawn for a task with no priority. */
export function PriorityMark({ priority }: { priority: TaskPriority | undefined }) {
    if (priority === undefined) return null;

    const name = PRIORITY_NAMES[priority];

    return (
        <span
            role="img"
            aria-label={m.desktop_priority_named({ name })}
            title={m.desktop_priority_named({ name })}
            className={styles.mark}
        >
            <PriorityIcon priority={priority} size={12} />
        </span>
    );
}
