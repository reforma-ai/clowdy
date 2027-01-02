import * as m from '@clowdy/i18n/messages';
import { assigneeKey } from '@clowdy/protocol';
import { useEffect } from 'react';

import { mapBoard } from '../backends/taskMapping';
import { AssigneeMark } from '../tasks/AssigneeMarks';
import { LabelDot } from '../tasks/LabelChips';
import { statusOptions } from '../tasks/pickerOptions';
import { assigneeName } from '../tasks/taskAssignees';
import { priorityOptions } from '../tasks/taskPriority';

import type { AutomationTaskConditions, BackendTaskBoard, Task, TaskAssignee, TaskStatus } from '@clowdy/protocol';
import type { PickerOption } from '../../shared/PickerPopover';
import type { AutomationsStore } from './AutomationsStore';
import type { NameOf } from './text';

export type ConditionName = keyof AutomationTaskConditions;

/** A value a condition can have. `name` is how the document writes it. */
export interface ConditionOption extends PickerOption {
    name: string;
}

/** What the conditions can name today, and the tasks a run can be about. */
export interface TaskChoices {
    options: Record<ConditionName, ConditionOption[]>;
    statuses: readonly TaskStatus[];
    tasks: readonly Task[];
}

export function taskChoicesOf(board: BackendTaskBoard, assignees: readonly TaskAssignee[]): TaskChoices {
    const { statuses, labels, tasks } = mapBoard(board, '');
    const hasRoles = assignees.some(({ kind }) => kind === 'role');
    return {
        statuses,
        tasks: tasks.filter(({ archivedAt }) => archivedAt === undefined),
        options: {
            status: statusOptions(statuses).map(option => ({ ...option, name: option.label })),
            labels: labels.map(({ id, name, color }) => ({ id, name, label: name, icon: <LabelDot color={color} /> })),
            priority: priorityChoices(),
            assignees: assignees.map(item => ({
                id: assigneeKey(item),
                name: item.name,
                label: assigneeName(item),
                icon: <AssigneeMark assignee={item} />,
                ...(hasRoles && {
                    group: item.kind,
                    groupLabel: item.kind === 'user' ? m.desktop_task_assignee_people : m.org_roles_title,
                }),
            })),
        },
    };
}

/** "No priority" is no value of a condition. */
export const priorityChoices = (): ConditionOption[] =>
    priorityOptions()
        .slice(1)
        .map(option => ({ ...option, name: option.id }));

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** The option a value of the document stands for: an ID first, then a name. */
export const optionOf = (options: readonly ConditionOption[], value: string): ConditionOption | undefined =>
    options.find(({ id }) => id === value) ?? options.find(({ name }) => same(name, value));

/** How Cloud writes the option: by its name, or by its ID when something else has the name too. */
export const valueOf = (options: readonly ConditionOption[], option: ConditionOption): string =>
    options.some(other => other !== option && (same(other.name, option.name) || other.id === option.name))
        ? option.id
        : option.name;

export const nameOfChoice =
    (choices: TaskChoices | undefined): NameOf =>
    (field, value) =>
        (choices && optionOf(choices.options[field], value)?.label) ?? value;

/** The board of the Space, read while something on the page names a part of it. */
export function useTaskChoices(store: AutomationsStore | undefined, isNeeded: boolean) {
    useEffect(() => {
        if (isNeeded) void store?.readTaskChoices();
    }, [store, isNeeded]);
    return store?.taskChoices;
}
