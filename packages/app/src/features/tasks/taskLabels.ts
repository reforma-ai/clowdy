import * as m from '@clowdy/i18n/messages';
import { BLOCKED_LABEL_COLOR, labelKey, TASK_LABEL_COLORS } from '@clowdy/protocol';

import type { Task, TaskLabel, TaskLabelId } from '@clowdy/protocol';

/** How many label chips a card or a row draws; the rest are one `+N` chip, and the task's details list them all. */
export const MAX_SHOWN_LABELS = 3;

/** The id of the "Create label" row of the picker. It is no label's id (those are made by the daemon), so it cannot be mistaken for one. */
export const CREATE_LABEL = '@create-label';

/** The task's labels, in the order they were put on. An id the project has no label for (one deleted a moment ago, before the task's own event) is left out. */
export function labelsOf(task: Pick<Task, 'labelIds'>, byId: ReadonlyMap<TaskLabelId, TaskLabel>): TaskLabel[] {
    return (task.labelIds ?? []).flatMap(id => byId.get(id) ?? []);
}

/** The labels a card or a row draws, and the ones it leaves to a `+N` chip. */
export function splitLabels(
    labels: readonly TaskLabel[],
    max: number = MAX_SHOWN_LABELS
): { shown: TaskLabel[]; hidden: TaskLabel[] } {
    return { shown: labels.slice(0, max), hidden: labels.slice(max) };
}

/** The label ids with `labelId` put on at the end, or taken off when the task carries it: what a press on a label's row of the picker asks for. */
export function toggledLabelIds(labelIds: readonly TaskLabelId[], labelId: TaskLabelId): TaskLabelId[] {
    return labelIds.includes(labelId) ? labelIds.filter(id => id !== labelId) : [...labelIds, labelId];
}

/** The project's label that has the name typed, ignoring case and the whitespace around it: the daemon allows no second one, so a name that has one is not made again. */
export function labelNamed(labels: readonly TaskLabel[], name: string): TaskLabel | undefined {
    const wanted = labelKey(name);

    return labels.find(label => labelKey(label.name) === wanted);
}

/** The colors the form offers: the red of `Blocked` (which the palette keeps for it), then the palette. A color a label has that is none of them is added by `swatchesFor`. */
export const SWATCH_COLORS: readonly string[] = [BLOCKED_LABEL_COLOR, ...TASK_LABEL_COLORS];

const COLOR_NAMES: Record<string, string> = {
    get [BLOCKED_LABEL_COLOR]() {
        return m.desktop_workspace_red();
    },
    get '#5e6ad2'() {
        return m.desktop_workspace_indigo();
    },
    get '#26b5ce'() {
        return m.desktop_workspace_cyan();
    },
    get '#4cb782'() {
        return m.desktop_workspace_green();
    },
    get '#f2c94c'() {
        return m.desktop_workspace_yellow();
    },
    get '#f2994a'() {
        return m.desktop_workspace_orange();
    },
    get '#bb87fc'() {
        return m.desktop_workspace_purple();
    },
    get '#bec2c8'() {
        return m.desktop_workspace_gray();
    },
};

/** What a swatch is called to a screen reader: a color of the palette by its name, any other by its code. */
export const colorName = (color: string): string => COLOR_NAMES[color] ?? color;

/** The swatches of a label's form: the colors above, and the label's own color after them when it is none of them (a color the CLI or an older app gave it), so it is always shown and marked. */
export function swatchesFor(color: string): string[] {
    return SWATCH_COLORS.includes(color) ? [...SWATCH_COLORS] : [...SWATCH_COLORS, color];
}

/** The id of the label a `task.label.create` answered with: the daemon and the fixture daemon answer `{ label }`. */
export function createdLabelId(data: unknown): TaskLabelId | undefined {
    const label = data && typeof data === 'object' && 'label' in data ? data.label : undefined;

    return label && typeof label === 'object' && 'id' in label && typeof label.id === 'string' ? label.id : undefined;
}

/** How many of the tasks carry the label: what deleting it takes it off. Only the tasks the window holds are counted (the board's and the archived ones it has read). */
export function countCarrying(tasks: Iterable<Pick<Task, 'labelIds'>>, labelId: TaskLabelId): number {
    let count = 0;

    for (const task of tasks) if (task.labelIds?.includes(labelId)) count++;

    return count;
}
