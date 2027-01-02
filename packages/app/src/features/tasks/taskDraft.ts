import { assigneeKey } from '@clowdy/protocol';

import type { TaskAssignee, TaskEstimate, TaskId, TaskLabelId, TaskPriority, TaskStatus } from '@clowdy/protocol';
import type { CommandInput } from '../../daemon/transport';

/** A task being written and not made yet: what the composer's fields and pills hold. */
export interface TaskDraft {
    title: string;
    /** Markdown. */
    description: string;
    statusId: string | undefined;
    priority: TaskPriority | undefined;
    estimate: TaskEstimate | undefined;
    assignees: TaskAssignee[];
    labelIds: TaskLabelId[];
    /** The task it goes inside; `null` for a task of the roots. A sub-task drafted under a task not made yet has none until that one is. */
    parentId: TaskId | null;
    dependsOn: TaskId[];
}

/** The status a new task starts in: the workflow's first To do, else its first status. */
export function firstOpenStatus(statuses: readonly TaskStatus[]): string | undefined {
    return (statuses.find(status => status.category === 'todo') ?? statuses[0])?.id;
}

/** An empty draft in the workflow's first To do status. */
export function emptyDraft(statuses: readonly TaskStatus[], parentId: TaskId | null = null): TaskDraft {
    return {
        title: '',
        description: '',
        statusId: firstOpenStatus(statuses),
        priority: undefined,
        estimate: undefined,
        assignees: [],
        labelIds: [],
        parentId,
        dependsOn: [],
    };
}

/** The draft emptied for the next task, as "Create more" and the sub-task card leave it: the words go, the properties stay. */
export function nextDraft(draft: TaskDraft): TaskDraft {
    return { ...draft, title: '', description: '' };
}

/** Whether two drafts hold the same task: the words, trimmed, and every property. */
export function sameDraft(a: TaskDraft, b: TaskDraft): boolean {
    return (
        a.title.trim() === b.title.trim() &&
        a.description.trim() === b.description.trim() &&
        a.statusId === b.statusId &&
        a.priority === b.priority &&
        a.estimate === b.estimate &&
        a.assignees.map(assigneeKey).join() === b.assignees.map(assigneeKey).join() &&
        a.parentId === b.parentId &&
        a.labelIds.join() === b.labelIds.join() &&
        a.dependsOn.join() === b.dependsOn.join()
    );
}

/** A draft can be made once it has a title. */
export const canCreate = (draft: TaskDraft): boolean => draft.title.trim() !== '';

/** The `task.create` command of a draft, with only the fields it sets. */
export function createCommand(
    projectId: string,
    draft: TaskDraft,
    parentId: TaskId | null = draft.parentId
): Extract<CommandInput, { type: 'task.create' }> {
    const description = draft.description.trim();

    return {
        type: 'task.create',
        projectId,
        title: draft.title.trim(),
        ...(description !== '' && { description }),
        ...(draft.statusId !== undefined && { statusId: draft.statusId }),
        ...(draft.priority !== undefined && { priority: draft.priority }),
        ...(draft.estimate !== undefined && { estimate: draft.estimate }),
        ...(draft.assignees.length > 0 && { assignees: draft.assignees }),
        ...(draft.labelIds.length > 0 && { labelIds: draft.labelIds }),
        ...(parentId !== null && { parentId }),
        ...(draft.dependsOn.length > 0 && { dependsOn: draft.dependsOn }),
    };
}
