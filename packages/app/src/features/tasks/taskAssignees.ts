import * as m from '@clowdy/i18n/messages';
import { assigneeKey, delegationRoleMessages, LOCAL_TASK_ASSIGNEE_ID, localTaskAssignees } from '@clowdy/protocol';

import { i18nDaemon } from '../../shared/i18nDaemon';

import type { Task, TaskAssignee } from '@clowdy/protocol';
import type { BackendTaskSource } from '../backends/taskSource';

/** Stands for "nobody" where assignees are chosen by `assigneeKey`. */
export const UNASSIGNED_ID = '__unassigned';

/** Who a task can be assigned to now: the person here first, the other people, then the AI roles. */
export function assignableTo(source?: BackendTaskSource): TaskAssignee[] {
    const all = source ? source.assignees : localTaskAssignees();
    const rank = (item: TaskAssignee) => (item.kind === 'role' ? 2 : isMe(item, source) ? 0 : 1);

    return all.toSorted((a, b) => rank(a) - rank(b));
}

export const isMe = ({ kind, id }: TaskAssignee, source?: BackendTaskSource): boolean =>
    kind === 'user' && id === (source ? source.connection?.user?.id : LOCAL_TASK_ASSIGNEE_ID);

/** The name of now, or the last known one of a person who left and a role that was removed. */
export function assigneeName(assignee: TaskAssignee, source?: BackendTaskSource): string {
    if (isMe(assignee, source)) return m.desktop_workspace_me_text();

    const key = assigneeKey(assignee);
    const name = source?.assignees.find(item => assigneeKey(item) === key)?.name || assignee.name;

    if (!name) return m.desktop_workspace_unknown_member_text();
    if (assignee.kind === 'user') return name;

    return i18nDaemon(name, delegationRoleMessages({ id: assignee.id, label: name, description: '' }).labelMessage);
}

/** The assignees of the tasks who cannot be added any more: they stay on the tasks, so they can be found and taken off. */
export function goneAssignees(tasks: Iterable<Pick<Task, 'assignees'>>, source?: BackendTaskSource): TaskAssignee[] {
    const known = new Set(assignableTo(source).map(assigneeKey));
    const gone = new Map<string, TaskAssignee>();

    for (const { assignees = [] } of tasks)
        for (const item of assignees) if (!known.has(assigneeKey(item))) gone.set(assigneeKey(item), item);

    return [...gone.values()];
}

/** People before roles, each group as it was: gone ones come last in theirs. */
export const byKind = (assignees: readonly TaskAssignee[]): TaskAssignee[] => [
    ...assignees.filter(({ kind }) => kind === 'user'),
    ...assignees.filter(({ kind }) => kind === 'role'),
];
