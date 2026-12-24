import { BackendMachines } from './machines';
import { listSpaceAssignees, readAiMembers, saveSpaceAiMember } from './tasks/aiMembers';
import {
    archiveTask,
    archiveTaskBatch,
    archiveTasksForRetention,
    listArchivedTasks,
    removeTasksForRetention,
    unarchiveTask,
} from './tasks/archive';
import {
    attachTaskAttachment,
    BackendTaskFileEffects,
    detachTaskAttachment,
    readTaskAttachment,
    uploadTaskAttachment,
} from './tasks/attachments';
import {
    findStartableTask,
    initializeSpaceFor,
    listTaskSpaces,
    prepareSpace,
    readSpaceRevision,
    readTaskBoard,
    readTaskDetail,
} from './tasks/board';
import {
    addTaskLocation,
    claimTask,
    insertTaskClaim,
    removeTaskLocation,
    settleTaskClaim,
    updateTaskLocation,
} from './tasks/claims';
import { addTaskComment, deleteTaskComment, editTaskComment } from './tasks/comments';
import { assertChatOwner, NeedsSpaceInitError } from './tasks/context';
import { createSpaceFolder, deleteSpaceFolder, listSpaceFolders, updateSpaceFolder } from './tasks/folders';
import { importSpaceTasks } from './tasks/import';
import { createTaskLabel, deleteTaskLabel, updateTaskLabel } from './tasks/labels';
import {
    findLinkableTask,
    readChatTasks,
    readLinkedTasks,
    readTaskActivity,
    readTaskChats,
    recordLocalTaskChat,
    registerMachineChat,
    requireOwnMachineChat,
    upsertMachineChats,
} from './tasks/machineChats';
import { createTask, removeTask, updateTask } from './tasks/mutations';

import type {
    AiMember,
    BackendActor,
    BackendChatActivityEntry,
    BackendFolder,
    BackendPrincipal,
    BackendSpace,
    BackendSpaceImport,
    BackendSpaceImportResult,
    BackendTask,
    BackendTaskAttachment,
    BackendTaskBoard,
    BackendTaskChatActivity,
    BackendTaskClaim,
    BackendTaskComment,
    BackendTaskDetail,
    BackendTaskInput,
    BackendTaskLabel,
    BackendTaskLocation,
    TaskAssignee,
} from '@clowdy/protocol';
import type { BackendTransaction } from './database';
import type { BackendStore } from './store';
import type { BackendExecution, HydrateTasksOptions, TaskContext, TaskReadOptions, TaskRow } from './tasks/context';

export {
    assertChatOwner,
    type BackendExecution,
    BackendTaskFileEffects,
    type HydrateTasksOptions,
    NeedsSpaceInitError,
    type TaskReadOptions,
    type TaskRow,
};

/**
 * The canonical task service of one backend: numbering, graph, statuses, labels, comments, references, assignment, claims and
 * machine-qualified locations. Every call uses its caller-owned transaction and checks the principal against the Space first.
 * Actor-backed reads lazily initialize statuses/numbering: call prepare in a write transaction before using read scopes.
 * Mutations require a write scope; nested helpers never open a second transaction.
 */
export class BackendTasks {
    private readonly ctx: TaskContext;

    constructor(store: BackendStore, machines: BackendMachines = new BackendMachines(store)) {
        this.ctx = { store, machines };
    }

    // --- Board, spaces & read views ---

    spaces(tx: BackendTransaction, principal: BackendPrincipal): Promise<BackendSpace[]> {
        return listTaskSpaces(this.ctx, tx, principal);
    }

    revision(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        options?: TaskReadOptions
    ): Promise<{ revision: number }> {
        return readSpaceRevision(this.ctx, tx, principal, spaceId, options);
    }

    board(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        options?: TaskReadOptions
    ): Promise<BackendTaskBoard> {
        return readTaskBoard(this.ctx, tx, principal, spaceId, options);
    }

    detail(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        options?: TaskReadOptions
    ): Promise<BackendTaskDetail> {
        return readTaskDetail(this.ctx, tx, principal, spaceId, reference, options);
    }

    startable(tx: BackendTransaction, spaceId: string, reference: string): Promise<TaskRow & { key: string }> {
        return findStartableTask(tx, spaceId, reference);
    }

    initializeSpaceFor(tx: BackendTransaction, principal: BackendPrincipal, spaceId: string): Promise<void> {
        return initializeSpaceFor(this.ctx, tx, principal, spaceId);
    }

    prepare(tx: BackendTransaction, principal: BackendPrincipal, spaceId: string): Promise<void> {
        return prepareSpace(this.ctx, tx, principal, spaceId);
    }

    // --- Task mutations ---

    create(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        input: BackendTaskInput & { title: string },
        execution?: BackendExecution
    ): Promise<BackendTask> {
        return createTask(this.ctx, tx, principal, spaceId, input, execution);
    }

    update(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        input: BackendTaskInput & { expectedRevision?: number },
        execution?: BackendExecution
    ): Promise<BackendTask> {
        return updateTask(this.ctx, tx, principal, spaceId, reference, input, execution);
    }

    remove(
        tx: BackendTransaction,
        files: BackendTaskFileEffects,
        principal: BackendPrincipal,
        spaceId: string,
        reference: string
    ): Promise<{ taskId: string }> {
        return removeTask(this.ctx, tx, files, principal, spaceId, reference);
    }

    // --- AI members & assignees ---

    aiMembers(tx: BackendTransaction, principal: BackendPrincipal, spaceId: string): Promise<AiMember[]> {
        return readAiMembers(this.ctx, tx, principal, spaceId);
    }

    saveAiMember(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        input: unknown
    ): Promise<AiMember> {
        return saveSpaceAiMember(this.ctx, tx, principal, spaceId, input);
    }

    assignees(tx: BackendTransaction, principal: BackendPrincipal, spaceId: string): Promise<TaskAssignee[]> {
        return listSpaceAssignees(this.ctx, tx, principal, spaceId);
    }

    // --- Claims & locations ---

    claim(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        execution: BackendExecution
    ): Promise<BackendTaskClaim> {
        return claimTask(this.ctx, tx, principal, spaceId, reference, execution);
    }

    insertClaim(
        tx: BackendTransaction,
        row: TaskRow,
        spaceId: string,
        machineId: string,
        chatId: string,
        runId: string | undefined,
        actor: BackendActor
    ): Promise<BackendTaskClaim> {
        return insertTaskClaim(this.ctx, tx, row, spaceId, machineId, chatId, runId, actor);
    }

    settleClaim(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        claimId: string,
        state: unknown,
        reason: unknown,
        execution?: BackendExecution
    ): Promise<BackendTaskClaim> {
        return settleTaskClaim(this.ctx, tx, principal, spaceId, claimId, state, reason, execution);
    }

    addLocation(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        input: { path?: unknown; prUrl?: unknown },
        execution: BackendExecution
    ): Promise<BackendTaskLocation> {
        return addTaskLocation(this.ctx, tx, principal, spaceId, reference, input, execution);
    }

    updateLocation(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        locationId: string,
        input: { path?: unknown; prUrl?: unknown },
        execution: BackendExecution
    ): Promise<BackendTaskLocation> {
        return updateTaskLocation(this.ctx, tx, principal, spaceId, reference, locationId, input, execution);
    }

    removeLocation(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        locationId: string
    ): Promise<void> {
        return removeTaskLocation(this.ctx, tx, principal, spaceId, reference, locationId);
    }

    // --- Archive & retention ---

    archive(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        cancel?: boolean,
        execution?: BackendExecution
    ): Promise<{ task: BackendTask; archived: string[]; canceled: string[] }> {
        return archiveTask(this.ctx, tx, principal, spaceId, reference, cancel, execution);
    }

    archiveBatch(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        input: { taskIds?: unknown; cancel?: unknown },
        execution?: BackendExecution
    ): Promise<{ archived: string[]; canceled: string[]; archivedAt: number }> {
        return archiveTaskBatch(this.ctx, tx, principal, spaceId, input, execution);
    }

    unarchive(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        execution?: BackendExecution
    ): Promise<{ task: BackendTask; restored: string[] }> {
        return unarchiveTask(this.ctx, tx, principal, spaceId, reference, execution);
    }

    archived(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        query: { limit?: string | null; after?: string | null },
        options?: TaskReadOptions
    ): Promise<{ tasks: BackendTask[]; nextCursor: string | null }> {
        return listArchivedTasks(this.ctx, tx, principal, spaceId, query, options);
    }

    archiveForRetention(
        tx: BackendTransaction,
        spaceId: string,
        rootIds: readonly string[],
        now: number
    ): Promise<void> {
        return archiveTasksForRetention(this.ctx, tx, spaceId, rootIds, now);
    }

    removeForRetention(
        tx: BackendTransaction,
        files: BackendTaskFileEffects,
        spaceId: string,
        taskIds: readonly string[]
    ): Promise<void> {
        return removeTasksForRetention(this.ctx, tx, files, spaceId, taskIds);
    }

    // --- Attachments ---

    uploadAttachment(
        tx: BackendTransaction,
        files: BackendTaskFileEffects,
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        input: {
            name?: string | null;
            mediaType?: string | null;
            bytes: Uint8Array;
            createdAt?: number;
            sourceAttachmentId?: string | null;
        },
        execution?: BackendExecution
    ): Promise<BackendTaskAttachment> {
        return uploadTaskAttachment(this.ctx, tx, files, principal, spaceId, reference, input, execution);
    }

    readAttachment(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        attachmentId: string,
        options?: TaskReadOptions
    ): Promise<{ record: BackendTaskAttachment; filePath: string }> {
        return readTaskAttachment(this.ctx, tx, principal, spaceId, reference, attachmentId, options);
    }

    attachAttachment(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        attachmentId: string,
        execution?: BackendExecution
    ): Promise<BackendTaskAttachment> {
        return attachTaskAttachment(this.ctx, tx, principal, spaceId, reference, attachmentId, execution);
    }

    detachAttachment(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        attachmentId: string,
        execution?: BackendExecution
    ): Promise<{ attachmentId: string }> {
        return detachTaskAttachment(this.ctx, tx, principal, spaceId, reference, attachmentId, execution);
    }

    // --- Comments ---

    comment(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        body: unknown,
        execution?: BackendExecution
    ): Promise<BackendTaskComment> {
        return addTaskComment(this.ctx, tx, principal, spaceId, reference, body, execution);
    }

    editComment(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        commentId: string,
        body: unknown,
        execution?: BackendExecution
    ): Promise<BackendTaskComment> {
        return editTaskComment(this.ctx, tx, principal, spaceId, reference, commentId, body, execution);
    }

    deleteComment(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        commentId: string,
        execution?: BackendExecution
    ): Promise<{ commentId: string }> {
        return deleteTaskComment(this.ctx, tx, principal, spaceId, reference, commentId, execution);
    }

    // --- Labels ---

    createLabel(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        input: { name?: unknown; color?: unknown }
    ): Promise<BackendTaskLabel> {
        return createTaskLabel(this.ctx, tx, principal, spaceId, input);
    }

    updateLabel(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        labelId: string,
        input: { name?: unknown; color?: unknown }
    ): Promise<BackendTaskLabel> {
        return updateTaskLabel(this.ctx, tx, principal, spaceId, labelId, input);
    }

    deleteLabel(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        labelId: string
    ): Promise<{ labelId: string }> {
        return deleteTaskLabel(this.ctx, tx, principal, spaceId, labelId);
    }

    // --- Machine chats & activity ---

    linkable(tx: BackendTransaction, spaceId: string, reference: string): Promise<TaskRow> {
        return findLinkableTask(tx, spaceId, reference);
    }

    requireOwnChat(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        chatId: string,
        options?: TaskReadOptions
    ): Promise<void> {
        return requireOwnMachineChat(this.ctx, tx, principal, spaceId, chatId, options);
    }

    registerMachineChat(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        rawChatId: string,
        body: Record<string, unknown>,
        execution: BackendExecution
    ): Promise<{ id: string; spaceId: string; machineId: string; ownerUserId: string }> {
        return registerMachineChat(this.ctx, tx, principal, spaceId, rawChatId, body, execution);
    }

    upsertMachineChats(
        tx: BackendTransaction,
        machineId: string,
        entries: readonly BackendChatActivityEntry[]
    ): Promise<void> {
        return upsertMachineChats(this.ctx, tx, machineId, entries);
    }

    taskChats(
        tx: BackendTransaction,
        spaceId: string,
        reference: string
    ): Promise<{ chatIds: string[]; claimChatId: string | null }> {
        return readTaskChats(tx, spaceId, reference);
    }

    recordLocalChat(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        execution: BackendExecution,
        body: Record<string, unknown>
    ): Promise<{ taskId: string; localChatId: string; runStatus: string | null }> {
        return recordLocalTaskChat(this.ctx, tx, principal, spaceId, reference, execution, body);
    }

    chatTasks(tx: BackendTransaction, spaceId: string, chatId: string): Promise<BackendTask[]> {
        return readChatTasks(this.ctx, tx, spaceId, chatId);
    }

    linkedTasks(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        spaceId: string,
        chatId: string,
        options?: TaskReadOptions
    ): Promise<BackendTask[]> {
        return readLinkedTasks(this.ctx, tx, actor, spaceId, chatId, options);
    }

    taskActivity(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        spaceId: string,
        taskRef: string,
        options?: TaskReadOptions
    ): Promise<BackendTaskChatActivity[]> {
        return readTaskActivity(this.ctx, tx, actor, spaceId, taskRef, options);
    }

    // --- Space folders ---

    folders(tx: BackendTransaction, actor: BackendPrincipal, spaceId: string): Promise<BackendFolder[]> {
        return listSpaceFolders(this.ctx, tx, actor, spaceId);
    }

    createFolder(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        spaceId: string,
        body: Record<string, unknown>
    ): Promise<BackendFolder> {
        return createSpaceFolder(this.ctx, tx, actor, spaceId, body);
    }

    updateFolder(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        spaceId: string,
        folderId: string,
        body: Record<string, unknown>
    ): Promise<BackendFolder> {
        return updateSpaceFolder(this.ctx, tx, actor, spaceId, folderId, body);
    }

    deleteFolder(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        spaceId: string,
        folderId: string
    ): Promise<{ folderId: string }> {
        return deleteSpaceFolder(this.ctx, tx, actor, spaceId, folderId);
    }

    // --- Space import ---

    importSpace(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        payload: BackendSpaceImport
    ): Promise<BackendSpaceImportResult> {
        return importSpaceTasks(this.ctx, tx, principal, spaceId, payload);
    }
}
