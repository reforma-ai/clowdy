import * as m from '@clowdy/i18n/messages';
import { assigneesOf } from '@clowdy/protocol';

import type {
    Actor,
    BackendActor,
    BackendTask,
    BackendTaskAttachment,
    BackendTaskBoard,
    BackendTaskClaim,
    BackendTaskComment,
    BackendTaskEvent,
    Run,
    Task,
    TaskAttachment,
    TaskComment,
    TaskEvent,
    TaskLabel,
    TaskStatus,
} from '@clowdy/protocol';

/** What a backend task has that the local `Task` has not: it rides next to the task, replaced with it. */
export interface BackendTaskExtras {
    revision: number;
    claim: BackendTaskClaim | null;
    /** The changes of this window that show on the task and the backend has not answered yet; absent without one. */
    pending?: string;
    createdBy?: BackendActor;
}

export interface MappedBoard {
    revision: number;
    statuses: TaskStatus[];
    labels: TaskLabel[];
    tasks: Task[];
    extras: Map<string, BackendTaskExtras>;
}

/** A person is a user; an agent run on a machine is shown as an agent of the backend (its run does not exist on this computer). */
export function mapActor(actor: BackendActor): Actor {
    return actor.kind === 'user' ? { kind: 'user' } : { kind: 'provider', provider: 'agent' };
}

/** `uiProjectId` is the id the Space is shown under: the local project's, or any id the window gives a backend-only Space. */
export function mapTask(task: BackendTask, uiProjectId: string): Task {
    const assignees = assigneesOf(task);

    return {
        id: task.id,
        projectId: uiProjectId,
        number: task.number,
        key: task.key,
        title: task.title,
        description: task.description,
        statusId: task.statusId,
        dependsOn: task.dependsOn,
        ...(task.parentId !== null && { parentId: task.parentId }),
        ...(task.references.length > 0 && {
            references: task.references.map(reference =>
                reference.kind === 'url'
                    ? { kind: 'url', url: reference.url, ...(reference.title && { title: reference.title }) }
                    : { folderId: reference.folderId, path: reference.path }
            ),
        }),
        ...(task.labelIds.length > 0 && { labelIds: task.labelIds }),
        ...(task.priority && { priority: task.priority }),
        ...(task.estimate && { estimate: task.estimate }),
        ...(assignees.length > 0 && { assignees: [...assignees] }),
        createdBy: mapActor(task.createdBy),
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
        ...(task.closedAt !== null && { closedAt: task.closedAt }),
        ...(task.archivedAt != null && { archivedAt: task.archivedAt }),
    };
}

export const extrasOf = (task: BackendTask): BackendTaskExtras => ({
    revision: task.revision,
    claim: task.claim,
    createdBy: task.createdBy,
});

export function mapBoard(board: BackendTaskBoard, uiProjectId: string): MappedBoard {
    return {
        revision: board.revision,
        statuses: board.statuses.map(({ id, name, category }) => ({ id, name, category })),
        labels: board.labels.map(label => ({ ...label, projectId: uiProjectId })),
        tasks: board.tasks.map(task => mapTask(task, uiProjectId)),
        extras: new Map(board.tasks.map(task => [task.id, extrasOf(task)])),
    };
}

export function mapComment(comment: BackendTaskComment): TaskComment {
    return {
        id: comment.id,
        taskId: comment.taskId,
        author: mapActor(comment.author),
        body: comment.body,
        createdAt: comment.createdAt,
        ...(comment.editedAt !== undefined && { editedAt: comment.editedAt }),
    };
}

export function mapEvent(event: BackendTaskEvent): TaskEvent {
    return {
        id: event.id,
        taskId: event.taskId,
        actor: mapActor(event.actor),
        kind: event.kind,
        ...(event.field !== undefined && { field: event.field }),
        ...(event.from !== undefined && { from: event.from }),
        ...(event.to !== undefined && { to: event.to }),
        createdAt: event.createdAt,
    };
}

export function mapAttachment(attachment: BackendTaskAttachment): TaskAttachment {
    return {
        id: attachment.id,
        taskId: attachment.taskId,
        name: attachment.name,
        mediaType: attachment.mediaType,
        size: attachment.size,
        createdAt: attachment.createdAt,
        createdBy: mapActor(attachment.createdBy),
    };
}

/** The prefix of the ids the board's "agents working" chips have: a claim, not a run of this computer. */
export const CLAIM_RUN_PREFIX = 'claim:';

export const isClaimRun = (run: Pick<Run, 'id'>): boolean => run.id.startsWith(CLAIM_RUN_PREFIX);

/** A live claim as the run the board's chip draws: pending waits for a machine, accepted works. */
export function claimRun(uiProjectId: string, claim: BackendTaskClaim): Run {
    const chatId = claim.chatId;

    return {
        id: `${CLAIM_RUN_PREFIX}${claim.id}`,
        projectId: uiProjectId,
        rootRunId: `${CLAIM_RUN_PREFIX}${claim.id}`,
        ...(chatId && { chatId }),
        role: 'executor',
        name:
            claim.state === 'pending'
                ? m.desktop_connections_waiting_for_a_machine()
                : m.desktop_connections_working_on_a_machine(),
        summary: '',
        status: claim.state === 'pending' ? 'queued' : 'running',
        // The agent runs on another machine: it has no engine here, and the chip draws its neutral mark.
        engine: undefined as unknown as Run['engine'],
        createdAt: claim.createdAt,
    };
}
