import {
    BLOCKED_LABEL,
    BLOCKED_LABEL_COLOR,
    isBlockedLabel,
    labelKey,
    MAX_TASK_LABEL_NAME,
    TASK_LABEL_COLORS,
} from '@clowdy/protocol';

import { getProject } from '../db/projects';
import {
    deleteLabel as deleteLabelRow,
    getLabel,
    insertLabel,
    listLabels,
    taskIdsWithLabel,
    updateLabel as updateLabelRow,
} from '../db/taskLabels';
import { getTask, upsertTask } from '../db/tasks';
import { invalid, notFound } from '../errors';
import { newId } from '../ids';
import { recordTaskEdits } from './tasks';

import type { Actor, Task, TaskLabel } from '@clowdy/protocol';
import type { Store } from '../store';

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

export function requireLabel(store: Store, labelId: string): TaskLabel {
    const label = getLabel(store.db, labelId);

    if (!label) {
        throw notFound('Label', labelId);
    }

    return label;
}

/** The project's label that has this name, in any case: names are unique that way, so there is at most one. */
export function labelNamed(store: Store, projectId: string, name: string): TaskLabel | undefined {
    const wanted = labelKey(name);

    return listLabels(store.db, projectId).find(label => labelKey(label.name) === wanted);
}

/** A name as a label keeps it: the whitespace around it dropped, and nothing, or too long a text, refused. */
function cleanName(name: string): string {
    const trimmed = name.trim();

    if (!trimmed) {
        throw invalid('A label name cannot be empty');
    }

    if (trimmed.length > MAX_TASK_LABEL_NAME) {
        throw invalid(`A label name is at most ${MAX_TASK_LABEL_NAME} characters`);
    }

    return trimmed;
}

function cleanColor(color: string): string {
    if (!HEX_COLOR.test(color)) {
        throw invalid(`"${color}" is not a color: write it as #rrggbb`);
    }

    return color.toLowerCase();
}

/** The next color of the palette for a label nobody colored: each label of the project that is not `Blocked` moves it on by one. */
function nextColor(labels: readonly TaskLabel[]): string {
    return TASK_LABEL_COLORS[labels.filter(label => !isBlockedLabel(label)).length % TASK_LABEL_COLORS.length];
}

function requireFreeName(store: Store, projectId: string, name: string, except?: string): void {
    const taken = labelNamed(store, projectId, name);

    if (taken && taken.id !== except) {
        throw invalid(`The space already has a label named ${taken.name}`);
    }
}

export interface NewLabel {
    projectId: string;
    name: string;
    color?: string;
}

export function createLabel(store: Store, input: NewLabel): TaskLabel {
    return store.tx(() => {
        if (!getProject(store.db, input.projectId)) {
            throw notFound('Space', input.projectId);
        }

        const name = cleanName(input.name);
        const color = input.color === undefined ? undefined : cleanColor(input.color);

        requireFreeName(store, input.projectId, name);

        const label: TaskLabel = {
            id: newId('lbl'),
            projectId: input.projectId,
            name,
            color: color ?? nextColor(listLabels(store.db, input.projectId)),
        };

        insertLabel(store.db, label);
        store.emit(label.projectId, { type: 'task.label.upserted', label });

        return label;
    });
}

/**
 * Gives a project that is being made its `Blocked` label (`BLOCKED_LABEL`). No event: the project is announced by `project.upserted` in the same write, and a client
 * reads its labels with its snapshot, as it reads its statuses, which `insertProject` writes the same way.
 */
export function addBlockedLabel(store: Store, projectId: string): TaskLabel {
    const label: TaskLabel = { id: newId('lbl'), projectId, name: BLOCKED_LABEL, color: BLOCKED_LABEL_COLOR };

    insertLabel(store.db, label);

    return label;
}

export function updateLabel(store: Store, labelId: string, patch: { name?: string; color?: string }): TaskLabel {
    return store.tx(() => {
        const label = requireLabel(store, labelId);
        const name = patch.name === undefined ? label.name : cleanName(patch.name);
        const next: TaskLabel = {
            ...label,
            // The built-in is found by its name, so it keeps it: a name that only differs in case is the same name.
            name: isBlockedLabel(label) ? label.name : name,
            color: patch.color === undefined ? label.color : cleanColor(patch.color),
        };

        if (isBlockedLabel(label) && labelKey(name) !== labelKey(label.name)) {
            throw invalid(
                `The ${label.name} label cannot be renamed: it has a meaning of its own, the task waits for the person`
            );
        }

        requireFreeName(store, label.projectId, next.name, label.id);

        if (next.name === label.name && next.color === label.color) {
            return label;
        }

        updateLabelRow(store.db, next);
        store.emit(next.projectId, { type: 'task.label.upserted', label: next });

        return next;
    });
}

/** Deletes a label; every task that carried it loses it and is announced. The built-in `Blocked` stays. */
export function deleteLabel(store: Store, labelId: string, actor: Actor = { kind: 'user' }): void {
    store.tx(() => {
        const label = requireLabel(store, labelId);

        if (isBlockedLabel(label)) {
            throw invalid(
                `The ${label.name} label cannot be deleted: it has a meaning of its own, the task waits for the person`
            );
        }

        const now = Date.now();
        const changed: Task[] = [];

        for (const taskId of taskIdsWithLabel(store.db, label.id)) {
            const task = getTask(store.db, taskId) as Task;
            const labelIds = (task.labelIds ?? []).filter(id => id !== label.id);
            const next: Task = { ...task, updatedAt: now };

            if (labelIds.length > 0) {
                next.labelIds = labelIds;
            } else {
                delete next.labelIds;
            }

            recordTaskEdits(store, task, next, actor, now);
            changed.push(next);
        }

        deleteLabelRow(store.db, label.id);

        for (const task of changed) {
            upsertTask(store.db, task);
            store.emit(task.projectId, { type: 'task.upserted', task });
        }

        store.emit(label.projectId, { type: 'task.label.deleted', labelId: label.id });
    });
}

/** Checks a list of label ids put on a task of `projectId`: each is a label of the project, and each counts once, in the order given. */
export function checkLabelIds(store: Store, projectId: string, ids: readonly string[]): string[] {
    const known = new Set(listLabels(store.db, projectId).map(label => label.id));
    const checked = [...new Set(ids)];

    for (const id of checked) {
        if (!known.has(id)) {
            throw invalid(`Label ${id} does not belong to space ${projectId}`);
        }
    }

    return checked;
}

/** The labels these names stand for, in the order given and each once: a name that no label has yet makes one with the next color of the palette. */
export function labelsNamed(store: Store, projectId: string, names: readonly string[]): TaskLabel[] {
    return store.tx(() => {
        const labels = new Map<string, TaskLabel>();

        for (const name of names) {
            const label = labelNamed(store, projectId, name) ?? createLabel(store, { projectId, name });

            labels.set(label.id, label);
        }

        return [...labels.values()];
    });
}

/** Whether the task waits for the person: it carries the `Blocked` label of its project. */
export function isTaskBlocked(store: Store, task: Pick<Task, 'projectId' | 'labelIds'>): boolean {
    const blocked = labelNamed(store, task.projectId, BLOCKED_LABEL);

    return blocked !== undefined && (task.labelIds ?? []).includes(blocked.id);
}
