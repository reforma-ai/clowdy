import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
    aiMemberSchema,
    isClosedCategory,
    MAX_ATTACHMENT_BYTES,
    MAX_TASK_ATTACHMENTS,
    MAX_TASK_DEPTH,
    TASK_LABEL_COLORS,
    taskEstimate,
    taskPriority,
} from '@clowdy/protocol';

import { mediaTypeOf, safeFileName } from '../attachments/names';
import { isRemoteGitUrl } from '../workspace-provisioning/gitRemote';
import { digest } from './crypto';
import { databaseNumber } from './database';
import { BackendError } from './errors';
import { BackendMachines } from './machines';
import { nameOf } from './names';
import { clearTaskRetentionRestores, rememberTaskRetentionRestores } from './taskRetention';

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
    BackendTaskReference,
    BackendTaskStatus,
    BackendTaskStatusCategory,
    TaskAssignee,
} from '@clowdy/protocol';
import type { BackendTransaction, DatabaseBinding } from './database';
import type { BackendStore } from './store';
/** Internal sentinel thrown when a read-only task query hits a Space whose `task_spaces` row has not been initialized yet. */
export class NeedsSpaceInitError extends Error {
    constructor(readonly spaceId: string) {
        super(`Space ${spaceId} task metadata is not initialized`);
        this.name = 'NeedsSpaceInitError';
    }
}
const HYDRATE_CHUNK_SIZE = 500;
export interface TaskReadOptions {
    readOnly?: boolean;
}
export interface HydrateTasksOptions {
    nonArchived?: boolean;
    scopeWide?: boolean;
    prefix?: string;
}
/** The run a worker acts for, from its request headers. */
export interface BackendExecution {
    chatId?: string;
    runId?: string;
    ownerUserId?: string;
}
const DEFAULT_STATUSES: Omit<BackendTaskStatus, 'id'>[] = [
    { name: 'To do', category: 'todo' },
    { name: 'In progress', category: 'active' },
    { name: 'Review', category: 'review' },
    { name: 'Done', category: 'done' },
    { name: 'Canceled', category: 'canceled' },
];
const MAX_TITLE = 500;
const MAX_TEXT = 100000;
const MAX_LIST = 100;
const MAX_ARCHIVE_BATCH = 1000;
const ARCHIVE_INSERT_CHUNK_SIZE = 200;
const newId = (prefix: string) => `${prefix}_${crypto.randomUUID()}`;
const invalid = (detail: string) => new BackendError('invalid', detail);
export interface TaskRow {
    priority: BackendTask['priority'] | null;
    estimate: BackendTask['estimate'] | null;
    id: string;
    spaceId: string;
    number: number;
    title: string;
    description: string;
    statusId: string;
    parentId: string | null;
    assigneeUserId: string | null;
    createdBy: string;
    createdAt: number;
    updatedAt: number;
    closedAt: number | null;
    revision: number;
}
interface ClaimRow extends Omit<BackendTaskClaim, 'actor' | 'backendId' | 'spaceId' | 'reason' | 'runId'> {
    actor: string;
    reason: string | null;
    runId: string | null;
}
function text(value: unknown, field: string, max: number): string {
    if (typeof value !== 'string' || value.length > max || value.includes('\0'))
        throw invalid(`${field} must be text up to ${max} characters`);
    return value;
}
function list(value: unknown, field: string): unknown[] {
    if (!Array.isArray(value) || value.length > MAX_LIST) throw invalid(`${field} must be a list of up to ${MAX_LIST}`);
    return value;
}
function relativePath(value: unknown): string {
    const path = text(value, 'A reference path', 4096).replaceAll('\\', '/');
    if (path.startsWith('/') || /^[a-z]:/i.test(path) || path.split('/').includes('..'))
        throw invalid('A reference path is relative to its folder and stays inside it');
    return path.replace(/^\.\/+/, '') || '.';
}
const LOCAL_RUN_STATUSES = new Set([
    'queued',
    'running',
    'waiting_background',
    'waiting_user',
    'blocked',
    'succeeded',
    'failed',
    'cancelled',
    'interrupted',
]);
/** The ID a machine gives its own local chat: printable, short, no separators that could make it look like another kind of ID. */
function localChatRef(value: unknown): string {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(value))
        throw invalid('The local chat ID is not valid');
    return value;
}
function localRunStatus(value: unknown): string {
    if (typeof value !== 'string' || !LOCAL_RUN_STATUSES.has(value)) throw invalid('Unknown run status');
    return value;
}
/**
 * A worker may act for another user of its machine (`x-clowdy-chat-owner`) only when that user has workspace access to the machine
 * and, for Space work, reaches the Space.
 */
export async function assertChatOwner(
    store: BackendStore,
    machines: BackendMachines,
    tx: BackendTransaction,
    machineId: string,
    ownerUserId: string,
    spaceId?: string
): Promise<void> {
    const clientActor: BackendPrincipal = { backendId: store.backendId, kind: 'client', userId: ownerUserId };
    if (spaceId !== undefined) await store.spaceFor(tx, clientActor, spaceId);
    try {
        await machines.authorizeWorkspace(tx, clientActor, machineId);
    } catch (error) {
        if (error instanceof BackendError && error.code === 'not_found') {
            throw new BackendError('forbidden', 'The named chat owner has no workspace access to this machine');
        }
        throw error;
    }
}
/** File effects belong to one caller-owned write transaction, never to a database adapter.
 * Call commit only after db.write resolves. Call rollback only when its callback rejects:
 * a commit/transport failure after the callback returned can have committed metadata.
 * Cleanup failures are returned separately and never replace the operation's result/error.
 */
export class BackendTaskFileEffects {
    private state: 'pending' | 'committed' | 'rolled-back' = 'pending';
    private readonly created = new Set<string>();
    private readonly removed = new Set<string>();
    private readonly errors: unknown[] = [];
    private assertPending(): void {
        if (this.state !== 'pending') throw new Error('Task file effects have already settled');
    }
    retainOnCommit(directory: string): void {
        this.assertPending();
        this.created.add(directory);
    }
    removeOnCommit(attachmentId: string): void {
        this.assertPending();
        this.removed.add(attachmentId);
    }
    discardFailedUpload(directory: string): void {
        this.assertPending();
        if (this.cleanup(directory)) this.created.delete(directory);
    }
    private cleanup(directory: string): boolean {
        try {
            rmSync(directory, { recursive: true, force: true });
            return true;
        } catch (error) {
            this.errors.push(error);
            return false;
        }
    }
    commit(): { failures: readonly unknown[]; queuedIds: string[] } {
        if (this.state !== 'pending')
            return { failures: [new Error('Task file effects have already settled')], queuedIds: [] };
        this.state = 'committed';
        return { failures: [...this.errors], queuedIds: [...this.removed] };
    }
    rollback(): readonly unknown[] {
        if (this.state !== 'pending') return [new Error('Task file effects have already settled')];
        this.state = 'rolled-back';
        for (const directory of this.created) this.cleanup(directory);
        return [...this.errors];
    }
}
/**
 * The canonical task service of one backend: numbering, graph, statuses, labels, comments, references, assignment, claims and
 * machine-qualified locations. Every call uses its caller-owned transaction and checks the principal against the Space first.
 * Actor-backed reads lazily initialize statuses/numbering: call prepare in a write transaction before using read scopes.
 * Mutations require a write scope; nested helpers never open a second transaction.
 */
export class BackendTasks {
    constructor(
        private readonly store: BackendStore,
        private readonly machines: BackendMachines = new BackendMachines(store)
    ) {}
    private get attachmentsDir() {
        return join(this.store.directory, 'task-attachments');
    }
    private attachmentFilePath(attachmentId: string, name: string): string {
        return join(this.attachmentsDir, attachmentId, safeFileName(name));
    }
    private async taskAttachments(tx: BackendTransaction, taskId: string): Promise<BackendTaskAttachment[]> {
        return (
            (await appAll(
                tx,
                tx.dialect === 'postgres'
                    ? 'SELECT id, "taskId", name, "mediaType", size, "createdAt", "createdBy" FROM task_attachments WHERE "taskId"=$1 AND "detachedAt" IS NULL ORDER BY "createdAt", "insertionOrder"'
                    : 'SELECT id, "taskId", name, "mediaType", size, "createdAt", "createdBy" FROM task_attachments WHERE "taskId"=$1 AND "detachedAt" IS NULL ORDER BY "createdAt", rowid',
                [taskId]
            )) as (Omit<BackendTaskAttachment, 'createdBy'> & {
                createdBy: string;
            })[]
        ).map(row => ({
            ...row,
            createdBy: JSON.parse(row.createdBy) as BackendActor,
        }));
    }
    private async assertMachineOwnerAccess(
        tx: BackendTransaction,
        machineId: string,
        spaceId: string,
        ownerUserId: string
    ): Promise<void> {
        await assertChatOwner(this.store, this.machines, tx, machineId, ownerUserId, spaceId);
    }
    private async authenticateActor(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        execution: BackendExecution = {}
    ) {
        const { space, machine } = await this.store.spaceFor(tx, principal, spaceId);
        let workerOwnerId = machine?.ownerUserId;
        if (principal.kind === 'worker' && execution.ownerUserId !== undefined) {
            // Only an active Space member with workspace access on this machine can be named as the chat owner.
            await this.assertMachineOwnerAccess(tx, machine!.id, spaceId, execution.ownerUserId);
            workerOwnerId = execution.ownerUserId;
        }
        const actor: BackendActor =
            principal.kind === 'client'
                ? { kind: 'user', userId: principal.userId }
                : {
                      kind: 'agent',
                      machineId: (machine as NonNullable<typeof machine>).id,
                      ownerUserId: workerOwnerId!,
                      ...(execution.chatId && { chatId: execution.chatId }),
                      ...(execution.runId && { runId: execution.runId }),
                  };
        return { space, actor, machine };
    }
    private async actorOf(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        execution: BackendExecution = {},
        options: TaskReadOptions = {}
    ) {
        const access = await this.authenticateActor(tx, principal, spaceId, execution);
        if (options.readOnly) {
            if (!(await appOne(tx, 'SELECT 1 FROM task_spaces WHERE "spaceId"=$1', [access.space.id])))
                throw new NeedsSpaceInitError(access.space.id);
        } else {
            await this.ensureSpace(tx, access.space);
        }
        return access;
    }
    /** Statuses and numbering are made with the first task access of a Space, in the same write. */
    private async ensureSpace(tx: BackendTransaction, space: BackendSpace): Promise<void> {
        if (await appOne(tx, 'SELECT 1 FROM task_spaces WHERE "spaceId"=$1', [space.id])) return;
        const letters = space.name.toUpperCase().replace(/[^A-Z]/g, '');
        await tx.execute('INSERT INTO task_spaces ("spaceId",prefix,"nextNumber",revision) VALUES ($1,$2,1,0)', [
            space.id,
            letters.slice(0, 3) || 'TSK',
        ]);
        await eachAsync(
            DEFAULT_STATUSES,
            async (status, position) =>
                await tx.execute(
                    'INSERT INTO task_statuses (id,"spaceId",name,category,position) VALUES ($1,$2,$3,$4,$5)',
                    [newId('sts'), space.id, status.name, status.category, position]
                )
        );
    }
    private async write<T>(
        tx: BackendTransaction,
        spaceId: string,
        work: () => Promise<T> | T,
        completion = false
    ): Promise<T> {
        if (!completion) await this.store.assertSpaceWritable(tx, spaceId);
        const result = await work();
        await tx.execute('UPDATE task_spaces SET revision=revision+1 WHERE "spaceId"=$1', [spaceId]);
        return result;
    }
    private async prefix(tx: BackendTransaction, spaceId: string): Promise<string> {
        return (
            (await appOne(tx, 'SELECT prefix FROM task_spaces WHERE "spaceId"=$1', [spaceId])) as {
                prefix: string;
            }
        ).prefix;
    }
    private async statuses(tx: BackendTransaction, spaceId: string): Promise<BackendTaskStatus[]> {
        return (await appAll(tx, 'SELECT id, name, category FROM task_statuses WHERE "spaceId"=$1 ORDER BY position', [
            spaceId,
        ])) as BackendTaskStatus[];
    }
    private async labels(tx: BackendTransaction, spaceId: string): Promise<BackendTaskLabel[]> {
        return (await appAll(tx, 'SELECT id, name, color FROM task_labels WHERE "spaceId"=$1 ORDER BY name', [
            spaceId,
        ])) as BackendTaskLabel[];
    }
    private async status(tx: BackendTransaction, spaceId: string, value: unknown): Promise<BackendTaskStatus> {
        const wanted = text(value, 'A status', 200).trim().toLowerCase();
        const statuses = await this.statuses(tx, spaceId);
        const found =
            statuses.find(status => status.id === value) ??
            statuses.find(status => status.name.toLowerCase() === wanted) ??
            statuses.find(status => status.category === wanted);
        if (!found) throw invalid(`Unknown status. Statuses: ${statuses.map(status => status.name).join(', ')}`);
        return found;
    }
    private async row(tx: BackendTransaction, spaceId: string, reference: unknown): Promise<TaskRow> {
        const ref = text(reference, 'A task', 200).trim();
        const match = /^(.+)-(\d+)$/.exec(ref);
        const row = ((await appOne(tx, 'SELECT * FROM tasks WHERE "spaceId"=$1 AND id=$2', [spaceId, ref])) ??
            (match && match[1].toUpperCase() === (await this.prefix(tx, spaceId))
                ? await appOne(tx, 'SELECT * FROM tasks WHERE "spaceId"=$1 AND number=$2', [spaceId, Number(match[2])])
                : null)) as TaskRow | null;
        // A task of another Space reads as missing: its existence is not disclosed.
        if (!row) throw new BackendError('not_found', `Task ${ref} not found`);
        return row;
    }
    private claimOf(row: ClaimRow, spaceId: string): BackendTaskClaim {
        return {
            id: row.id,
            taskId: row.taskId,
            backendId: this.store.backendId,
            spaceId,
            machineId: row.machineId,
            chatId: row.chatId,
            ...(row.runId && { runId: row.runId }),
            state: row.state,
            ...(row.reason && { reason: row.reason }),
            actor: JSON.parse(row.actor),
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
        };
    }
    private async hydrateTasks(
        tx: BackendTransaction,
        spaceId: string,
        rows: readonly TaskRow[],
        options: HydrateTasksOptions = {}
    ): Promise<BackendTask[]> {
        if (rows.length === 0) return [];
        const prefix = options.prefix ?? (await this.prefix(tx, spaceId));
        const taskIds = rows.map(row => row.id);
        const orderCol = tx.dialect === 'postgres' ? '"insertionOrder"' : 'rowid';
        const archiveFilter = options.nonArchived
            ? ' AND NOT EXISTS (SELECT 1 FROM task_archive a WHERE a."taskId" = t.id)'
            : '';

        let claimRows: ClaimRow[];
        let depRows: { taskId: string; dependsOnId: string }[];
        let labelRows: { taskId: string; labelId: string }[];
        let refRows: { taskId: string; folderId: string; path: string }[];
        let aiAssigneeRows: { taskId: string; memberId: string }[];
        let locationRows: (Omit<BackendTaskLocation, 'backendId' | 'spaceId'> & {
            runId: string | null;
            prUrl: string | null;
        })[];
        let archiveRows: { taskId: string; archivedAt: number }[];

        if (options.scopeWide) {
            claimRows = await appAll<ClaimRow>(
                tx,
                `SELECT c.id, c."taskId", c."machineId", c."chatId", c."runId", c.actor, c.state, c.reason, c."createdAt", c."updatedAt"
                    FROM task_claims c JOIN tasks t ON t.id = c."taskId"
                    WHERE t."spaceId"=$1 AND c.state IN ('pending','accepted')${archiveFilter}`,
                [spaceId]
            );
            depRows = await appAll<{ taskId: string; dependsOnId: string }>(
                tx,
                `SELECT d."taskId", d."dependsOnId"
                    FROM task_deps d JOIN tasks t ON t.id = d."taskId"
                    WHERE t."spaceId"=$1${archiveFilter}
                    ORDER BY d.${orderCol}`,
                [spaceId]
            );
            labelRows = await appAll<{ taskId: string; labelId: string }>(
                tx,
                `SELECT l."taskId", l."labelId"
                    FROM task_label_links l JOIN tasks t ON t.id = l."taskId"
                    WHERE t."spaceId"=$1${archiveFilter}
                    ORDER BY l.position`,
                [spaceId]
            );
            refRows = await appAll<{ taskId: string; folderId: string; path: string }>(
                tx,
                `SELECT r."taskId", r."folderId", r.path
                    FROM task_references r JOIN tasks t ON t.id = r."taskId"
                    WHERE t."spaceId"=$1${archiveFilter}
                    ORDER BY r.position`,
                [spaceId]
            );
            aiAssigneeRows = await appAll<{ taskId: string; memberId: string }>(
                tx,
                `SELECT a."taskId", a."memberId"
                    FROM task_ai_assignees a JOIN tasks t ON t.id = a."taskId"
                    WHERE t."spaceId"=$1${archiveFilter}`,
                [spaceId]
            );
            locationRows = await appAll<
                Omit<BackendTaskLocation, 'backendId' | 'spaceId'> & { runId: string | null; prUrl: string | null }
            >(
                tx,
                `SELECT loc.id, loc."taskId", loc."machineId", loc."chatId", loc."runId", loc.path, loc."prUrl"
                    FROM task_locations loc JOIN tasks t ON t.id = loc."taskId"
                    WHERE t."spaceId"=$1${archiveFilter}
                    ORDER BY loc.${orderCol}`,
                [spaceId]
            );
            archiveRows = options.nonArchived
                ? []
                : await appAll<{ taskId: string; archivedAt: number }>(
                      tx,
                      'SELECT a."taskId", a."archivedAt" FROM task_archive a JOIN tasks t ON t.id = a."taskId" WHERE t."spaceId"=$1',
                      [spaceId]
                  );
        } else {
            claimRows = await queryByTaskIds<ClaimRow>(
                tx,
                taskIds,
                placeholders =>
                    `SELECT id, "taskId", "machineId", "chatId", "runId", actor, state, reason, "createdAt", "updatedAt" FROM task_claims WHERE "taskId" IN (${placeholders}) AND state IN ('pending','accepted')`
            );
            depRows = await queryByTaskIds<{ taskId: string; dependsOnId: string }>(
                tx,
                taskIds,
                placeholders =>
                    `SELECT "taskId", "dependsOnId" FROM task_deps WHERE "taskId" IN (${placeholders}) ORDER BY ${orderCol}`
            );
            labelRows = await queryByTaskIds<{ taskId: string; labelId: string }>(
                tx,
                taskIds,
                placeholders =>
                    `SELECT "taskId", "labelId" FROM task_label_links WHERE "taskId" IN (${placeholders}) ORDER BY position`
            );
            refRows = await queryByTaskIds<{ taskId: string; folderId: string; path: string }>(
                tx,
                taskIds,
                placeholders =>
                    `SELECT "taskId", "folderId", path FROM task_references WHERE "taskId" IN (${placeholders}) ORDER BY position`
            );
            aiAssigneeRows = await queryByTaskIds<{ taskId: string; memberId: string }>(
                tx,
                taskIds,
                placeholders => `SELECT "taskId", "memberId" FROM task_ai_assignees WHERE "taskId" IN (${placeholders})`
            );
            locationRows = await queryByTaskIds<
                Omit<BackendTaskLocation, 'backendId' | 'spaceId'> & { runId: string | null; prUrl: string | null }
            >(
                tx,
                taskIds,
                placeholders =>
                    `SELECT id, "taskId", "machineId", "chatId", "runId", path, "prUrl" FROM task_locations WHERE "taskId" IN (${placeholders}) ORDER BY ${orderCol}`
            );
            archiveRows = options.nonArchived
                ? []
                : await queryByTaskIds<{ taskId: string; archivedAt: number }>(
                      tx,
                      taskIds,
                      placeholders =>
                          `SELECT "taskId", "archivedAt" FROM task_archive WHERE "taskId" IN (${placeholders})`
                  );
        }

        const claimByTask = new Map<string, ClaimRow>();
        for (const claim of claimRows) claimByTask.set(claim.taskId, claim);

        const depsByTask = new Map<string, string[]>();
        for (const dep of depRows) {
            let list = depsByTask.get(dep.taskId);
            if (!list) {
                list = [];
                depsByTask.set(dep.taskId, list);
            }
            list.push(dep.dependsOnId);
        }

        const labelsByTask = new Map<string, string[]>();
        for (const link of labelRows) {
            let list = labelsByTask.get(link.taskId);
            if (!list) {
                list = [];
                labelsByTask.set(link.taskId, list);
            }
            list.push(link.labelId);
        }

        const refsByTask = new Map<string, BackendTaskReference[]>();
        for (const ref of refRows) {
            let list = refsByTask.get(ref.taskId);
            if (!list) {
                list = [];
                refsByTask.set(ref.taskId, list);
            }
            list.push({ folderId: ref.folderId, path: ref.path });
        }

        const aiAssigneeByTask = new Map<string, string>();
        for (const assignee of aiAssigneeRows) aiAssigneeByTask.set(assignee.taskId, assignee.memberId);

        const locationsByTask = new Map<string, BackendTaskLocation[]>();
        for (const location of locationRows) {
            let list = locationsByTask.get(location.taskId);
            if (!list) {
                list = [];
                locationsByTask.set(location.taskId, list);
            }
            list.push({
                id: location.id,
                taskId: location.taskId,
                backendId: this.store.backendId,
                spaceId,
                machineId: location.machineId,
                chatId: location.chatId,
                ...(location.runId && { runId: location.runId }),
                path: location.path,
                ...(location.prUrl && { prUrl: location.prUrl }),
            });
        }

        const archivedAtByTask = new Map<string, number>();
        for (const entry of archiveRows) archivedAtByTask.set(entry.taskId, entry.archivedAt);

        return rows.map(row => {
            const claim = claimByTask.get(row.id);
            return {
                id: row.id,
                backendId: this.store.backendId,
                spaceId: row.spaceId,
                number: row.number,
                key: `${prefix}-${row.number}`,
                title: row.title,
                description: row.description,
                statusId: row.statusId,
                parentId: row.parentId,
                dependsOn: depsByTask.get(row.id) ?? [],
                labelIds: labelsByTask.get(row.id) ?? [],
                references: refsByTask.get(row.id) ?? [],
                priority: row.priority ?? undefined,
                estimate: row.estimate ?? undefined,
                assigneeUserId: aiAssigneeByTask.get(row.id) ?? row.assigneeUserId,
                createdBy: JSON.parse(row.createdBy),
                createdAt: row.createdAt,
                updatedAt: row.updatedAt,
                closedAt: row.closedAt,
                archivedAt: options.nonArchived ? null : (archivedAtByTask.get(row.id) ?? null),
                revision: row.revision,
                claim: claim ? this.claimOf(claim, row.spaceId) : null,
                locations: locationsByTask.get(row.id) ?? [],
            };
        });
    }
    private async task(tx: BackendTransaction, row: TaskRow): Promise<BackendTask> {
        return (await this.hydrateTasks(tx, row.spaceId, [row]))[0]!;
    }
    private async archivedAt(tx: BackendTransaction, taskId: string): Promise<number | null> {
        return (
            (
                (await appOne(tx, 'SELECT "archivedAt" FROM task_archive WHERE "taskId"=$1', [taskId])) as {
                    archivedAt: number;
                } | null
            )?.archivedAt ?? null
        );
    }
    private async currentAssignee(tx: BackendTransaction, row: TaskRow): Promise<string | null> {
        return (
            (
                (await appOne(tx, 'SELECT "memberId" FROM task_ai_assignees WHERE "taskId"=$1', [row.id])) as {
                    memberId: string;
                } | null
            )?.memberId ?? row.assigneeUserId
        );
    }
    private async assignee(tx: BackendTransaction, space: BackendSpace, userId: unknown): Promise<string | null> {
        if (userId === null) return null;
        if (
            typeof userId !== 'string' ||
            (!(await this.store.access.canUseSpace(tx, space.id, userId)) &&
                !(await appOne(tx, 'SELECT 1 FROM space_ai_members WHERE "spaceId"=$1 AND id=$2 AND archived=0', [
                    space.id,
                    userId,
                ])))
        )
            throw invalid('The assignee must be an active member of this Space');
        return userId;
    }
    private async dependencies(
        tx: BackendTransaction,
        spaceId: string,
        taskId: string,
        references: unknown
    ): Promise<string[]> {
        const ids = [
            ...new Set(
                await mapAsync(
                    list(references, 'dependsOn'),
                    async reference => (await this.row(tx, spaceId, reference)).id
                )
            ),
        ];
        for (const dependencyId of ids) {
            const seen = new Set<string>();
            const stack = [dependencyId];
            while (stack.length > 0) {
                const current = stack.pop() as string;
                if (current === taskId) throw invalid('Circular dependency');
                if (seen.has(current)) continue;
                seen.add(current);
                stack.push(
                    ...(
                        (await appAll(tx, 'SELECT "dependsOnId" FROM task_deps WHERE "taskId"=$1', [current])) as {
                            dependsOnId: string;
                        }[]
                    ).map(item => item.dependsOnId)
                );
            }
        }
        return ids;
    }
    private async parent(
        tx: BackendTransaction,
        spaceId: string,
        taskId: string,
        reference: unknown
    ): Promise<string | null> {
        if (reference === null) return null;
        const parent = await this.row(tx, spaceId, reference);
        const parentOf = async (id: string) =>
            (
                (await appOne(tx, 'SELECT "parentId" FROM tasks WHERE id=$1', [id])) as {
                    parentId: string | null;
                } | null
            )?.parentId ?? null;
        let depth = 1;
        for (let current: string | null = parent.id; current; current = await parentOf(current), depth++)
            if (current === taskId) throw invalid('A task cannot be inside itself');
        const height = async (id: string): Promise<number> =>
            Math.max(
                0,
                ...(await mapAsync(
                    (await appAll(tx, 'SELECT id FROM tasks WHERE "parentId"=$1', [id])) as {
                        id: string;
                    }[],
                    async child => 1 + (await height(child.id))
                ))
            );
        if (depth + (await height(taskId)) > MAX_TASK_DEPTH)
            throw invalid(`A tree has at most ${MAX_TASK_DEPTH} levels`);
        if ((await this.archivedAt(tx, parent.id)) !== null && (await this.archivedAt(tx, taskId)) === null)
            throw invalid('The parent is archived: restore it before putting tasks inside it');
        return parent.id;
    }
    private async labelIds(tx: BackendTransaction, spaceId: string, names: unknown): Promise<string[]> {
        return [
            ...new Set(
                await mapAsync(list(names, 'labels'), async value => {
                    const name = text(value, 'A label', 60).trim();
                    if (!name) throw invalid('A label needs a name');
                    const existing = (await appOne(tx, 'SELECT id FROM task_labels WHERE "spaceId"=$1 AND name=$2', [
                        spaceId,
                        name,
                    ])) as {
                        id: string;
                    } | null;
                    if (existing) return existing.id;
                    const id = newId('lbl');
                    await tx.execute('INSERT INTO task_labels (id,"spaceId",name,color) VALUES ($1,$2,$3,$4)', [
                        id,
                        spaceId,
                        name,
                        TASK_LABEL_COLORS[0],
                    ]);
                    return id;
                })
            ),
        ];
    }
    private references(value: unknown): BackendTaskReference[] {
        return list(value, 'references').map(reference => {
            if (!reference || typeof reference !== 'object') throw invalid('A reference is { folderId, path }');
            const { folderId, path } = reference as Record<string, unknown>;
            if (!text(folderId, 'A reference folder', 200).trim()) throw invalid('A reference needs its folder');
            return { folderId: (folderId as string).trim(), path: relativePath(path) };
        });
    }
    /** Applies the given fields inside a write: graph, labels, references and assignee are validated against the Space. */
    private async apply(
        tx: BackendTransaction,
        space: BackendSpace,
        row: TaskRow,
        input: BackendTaskInput,
        now: number
    ): Promise<void> {
        if (input.title !== undefined) {
            row.title = text(input.title, 'The title', MAX_TITLE).trim();
            if (!row.title) throw invalid('The task title cannot be empty');
        }
        if (input.description !== undefined) row.description = text(input.description, 'The description', MAX_TEXT);
        if (input.status !== undefined) {
            const status = await this.status(tx, space.id, input.status);
            if (status.id !== row.statusId) {
                row.statusId = status.id;
                row.closedAt = isClosedCategory(status.category) ? now : null;
            }
        }
        if (input.parent !== undefined) row.parentId = await this.parent(tx, space.id, row.id, input.parent);
        if (input.priority !== undefined) {
            const parsed = taskPriority.nullable().safeParse(input.priority);
            if (!parsed.success) throw invalid('Invalid task priority');
            row.priority = parsed.data;
        }
        if (input.estimate !== undefined) {
            const parsed = taskEstimate.nullable().safeParse(input.estimate);
            if (!parsed.success) throw invalid('Invalid task estimate');
            row.estimate = parsed.data;
        }
        let aiAssignee: string | null = null;
        // Re-sending the current assignee keeps it as it is, even when that person has since lost access: attribution stays historical.
        const assigneeChanged =
            input.assigneeUserId !== undefined && input.assigneeUserId !== (await this.currentAssignee(tx, row));
        if (assigneeChanged) {
            const id = await this.assignee(tx, space, input.assigneeUserId);
            aiAssignee =
                id && (await appOne(tx, 'SELECT 1 FROM space_ai_members WHERE "spaceId"=$1 AND id=$2', [space.id, id]))
                    ? id
                    : null;
            row.assigneeUserId = aiAssignee ? null : id;
        }
        await tx.execute(
            `INSERT INTO tasks (id, "spaceId", number, title, description, "statusId", "parentId", "assigneeUserId", "createdBy", "createdAt", "updatedAt", "closedAt", revision, priority, estimate) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) ON CONFLICT(id) DO UPDATE SET title=excluded.title,
            description=excluded.description, "statusId"=excluded."statusId", "parentId"=excluded."parentId",
            priority=excluded.priority, estimate=excluded.estimate, "assigneeUserId"=excluded."assigneeUserId", "updatedAt"=excluded."updatedAt", "closedAt"=excluded."closedAt", revision=excluded.revision`,
            [
                row.id,
                row.spaceId,
                row.number,
                row.title,
                row.description,
                row.statusId,
                row.parentId,
                row.assigneeUserId,
                row.createdBy,
                row.createdAt,
                now,
                row.closedAt,
                row.revision,
                row.priority ?? null,
                row.estimate ?? null,
            ]
        );
        if (assigneeChanged) {
            await tx.execute('DELETE FROM task_ai_assignees WHERE "taskId"=$1', [row.id]);
            if (aiAssignee)
                await tx.execute('INSERT INTO task_ai_assignees ("taskId","spaceId","memberId") VALUES ($1,$2,$3)', [
                    row.id,
                    space.id,
                    aiAssignee,
                ]);
        }
        if (input.dependsOn !== undefined) {
            const ids = await this.dependencies(tx, space.id, row.id, input.dependsOn);
            await tx.execute('DELETE FROM task_deps WHERE "taskId"=$1', [row.id]);
            for (const id of ids)
                await tx.execute('INSERT INTO task_deps ("taskId","dependsOnId") VALUES ($1,$2)', [row.id, id]);
        }
        if (input.labels !== undefined) {
            const ids = await this.labelIds(tx, space.id, input.labels);
            await tx.execute('DELETE FROM task_label_links WHERE "taskId"=$1', [row.id]);
            await eachAsync(
                ids,
                async (id, position) =>
                    await tx.execute('INSERT INTO task_label_links ("taskId","labelId",position) VALUES ($1,$2,$3)', [
                        row.id,
                        id,
                        position,
                    ])
            );
        }
        if (input.references !== undefined) {
            const references = this.references(input.references);
            await tx.execute('DELETE FROM task_references WHERE "taskId"=$1', [row.id]);
            await eachAsync(
                references,
                async (reference, position) =>
                    await tx.execute(
                        'INSERT INTO task_references ("taskId",position,"folderId",path) VALUES ($1,$2,$3,$4)',
                        [row.id, position, reference.folderId, reference.path]
                    )
            );
        }
    }
    async spaces(tx: BackendTransaction, principal: BackendPrincipal): Promise<BackendSpace[]> {
        return await this.store.spaces(tx, principal);
    }
    private async listAiMembers(tx: BackendTransaction, spaceId: string): Promise<AiMember[]> {
        return (
            (await appAll(
                tx,
                'SELECT id,name,role,instructions,archived FROM space_ai_members WHERE "spaceId"=$1 ORDER BY name,id',
                [spaceId]
            )) as (Omit<AiMember, 'archived'> & {
                archived: number;
            })[]
        ).map(({ archived, ...member }) => ({ ...member, ...(archived !== 0 && { archived: true }) }));
    }
    async aiMembers(tx: BackendTransaction, principal: BackendPrincipal, spaceId: string): Promise<AiMember[]> {
        await this.authenticateActor(tx, principal, spaceId);
        return await this.listAiMembers(tx, spaceId);
    }
    /** Shared AI profiles are managed by the Organization's administrators; members read and assign them. */
    async saveAiMember(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        input: unknown
    ): Promise<AiMember> {
        const { space } = await this.actorOf(tx, principal, spaceId);
        if (principal.kind !== 'client' || !(await this.store.access.isAdmin(tx, space.teamId, principal.userId)))
            throw new BackendError('forbidden', 'Only an Organization administrator manages AI members');
        const parsed = aiMemberSchema.safeParse(input);
        if (!parsed.success) throw invalid('Invalid AI member profile');
        const member = parsed.data;
        return await this.write(tx, spaceId, async () => {
            await tx.execute(
                'INSERT INTO space_ai_members ("spaceId",id,name,role,instructions,archived) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT("spaceId",id) DO UPDATE SET name=excluded.name,role=excluded.role,instructions=excluded.instructions,archived=excluded.archived',
                [spaceId, member.id, member.name, member.role, member.instructions, member.archived ? 1 : 0]
            );
            return member;
        });
    }
    async assignees(tx: BackendTransaction, principal: BackendPrincipal, spaceId: string): Promise<TaskAssignee[]> {
        const { space } = await this.authenticateActor(tx, principal, spaceId);
        // Only people who reach this very Space are listed and eligible.
        const humans: TaskAssignee[] = await this.store.access.usersOf(tx, space);
        return [
            ...humans,
            ...(await this.listAiMembers(tx, spaceId)).map(({ id, name, archived }) => ({
                id,
                name,
                kind: 'ai' as const,
                ...(archived && { archived }),
            })),
        ];
    }
    async revision(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        options: TaskReadOptions = {}
    ): Promise<{
        revision: number;
    }> {
        await this.actorOf(tx, principal, spaceId, {}, options);
        return (await appOne(tx, 'SELECT revision FROM task_spaces WHERE "spaceId"=$1', [spaceId])) as {
            revision: number;
        };
    }
    async board(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        options: TaskReadOptions = {}
    ): Promise<BackendTaskBoard> {
        const { space } = await this.actorOf(tx, principal, spaceId, {}, options);
        const spaceMeta = (await appOne(tx, 'SELECT prefix, revision FROM task_spaces WHERE "spaceId"=$1', [
            spaceId,
        ])) as {
            prefix: string;
            revision: number;
        };
        const statuses = await this.statuses(tx, spaceId);
        const labels = await this.labels(tx, spaceId);
        const rows = (await appAll(
            tx,
            'SELECT * FROM tasks WHERE "spaceId"=$1 AND NOT EXISTS (SELECT 1 FROM task_archive a WHERE a."taskId" = tasks.id) ORDER BY number',
            [spaceId]
        )) as TaskRow[];
        return {
            space,
            prefix: spaceMeta.prefix,
            revision: spaceMeta.revision,
            statuses,
            labels,
            tasks: await this.hydrateTasks(tx, spaceId, rows, {
                nonArchived: true,
                scopeWide: true,
                prefix: spaceMeta.prefix,
            }),
        };
    }
    async create(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        input: BackendTaskInput & {
            title: string;
        },
        execution?: BackendExecution
    ): Promise<BackendTask> {
        const { space, actor } = await this.actorOf(tx, principal, spaceId, execution);
        if (input?.title === undefined) throw invalid('A task needs a title');
        return await this.write(tx, spaceId, async () => {
            const { nextNumber } = (await appOne(
                tx,
                'UPDATE task_spaces SET "nextNumber"="nextNumber"+1 WHERE "spaceId"=$1 RETURNING "nextNumber"-1 AS "nextNumber"',
                [spaceId]
            )) as {
                nextNumber: number;
            };
            const now = Date.now();
            const row: TaskRow = {
                id: newId('tsk'),
                spaceId,
                number: nextNumber,
                title: '',
                description: '',
                statusId: (await this.status(tx, spaceId, 'todo')).id,
                parentId: null,
                assigneeUserId: null,
                priority: null,
                estimate: null,
                createdBy: JSON.stringify(actor),
                createdAt: now,
                updatedAt: now,
                closedAt: null,
                revision: 1,
            };
            await this.apply(tx, space, row, input, now);
            if (this.store.journalActivity && tx.dialect === 'sqlite')
                await this.recordActivity(tx, row, now, { status: await this.category(tx, row.statusId) });
            return await this.task(tx, await this.row(tx, spaceId, row.id));
        });
    }
    async detail(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        options: TaskReadOptions = {}
    ): Promise<BackendTaskDetail> {
        await this.actorOf(tx, principal, spaceId, {}, options);
        const row = await this.row(tx, spaceId, reference);
        const ids = async (sql: string) =>
            (
                (await appAll(tx, sql, [row.id])) as {
                    id: string;
                }[]
            ).map(item => item.id);
        return {
            task: await this.task(tx, row),
            statusCategory: await this.category(tx, row.statusId),
            comments: (
                (await appAll(
                    tx,
                    tx.dialect === 'postgres'
                        ? 'SELECT task_comments.id, task_comments."taskId", task_comments.author, task_comments.body, task_comments."createdAt", task_comment_edits."editedAt" FROM task_comments LEFT JOIN task_comment_edits ON task_comment_edits."commentId"=task_comments.id WHERE "taskId"=$1 ORDER BY "createdAt", task_comments."insertionOrder"'
                        : 'SELECT task_comments.id, task_comments."taskId", task_comments.author, task_comments.body, task_comments."createdAt", task_comment_edits."editedAt" FROM task_comments LEFT JOIN task_comment_edits ON task_comment_edits."commentId"=task_comments.id WHERE "taskId"=$1 ORDER BY "createdAt", task_comments.rowid',
                    [row.id]
                )) as (Omit<BackendTaskComment, 'author' | 'editedAt'> & {
                    author: string;
                    editedAt: number | null;
                })[]
            ).map(({ editedAt, ...comment }) => ({
                ...comment,
                author: JSON.parse(comment.author),
                ...(editedAt !== null && { editedAt }),
            })),
            attachments: await this.taskAttachments(tx, row.id),
            children: await ids('SELECT id FROM tasks WHERE "parentId"=$1 ORDER BY number'),
            dependents: await ids(
                tx.dialect === 'postgres'
                    ? 'SELECT "taskId" AS id FROM task_deps WHERE "dependsOnId"=$1 ORDER BY "insertionOrder"'
                    : 'SELECT "taskId" AS id FROM task_deps WHERE "dependsOnId"=$1 ORDER BY rowid'
            ),
        };
    }
    /** With `expectedRevision`, the update is a compare-and-set: a concurrent change makes it fail with `conflict`. */
    async update(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        input: BackendTaskInput & {
            expectedRevision?: number;
        },
        execution?: BackendExecution
    ): Promise<BackendTask> {
        const { space } = await this.actorOf(tx, principal, spaceId, execution);
        if (!input || typeof input !== 'object') throw invalid('Expected task fields');
        return await this.write(tx, spaceId, async () => {
            const row = await this.row(tx, spaceId, reference);
            if (input.expectedRevision !== undefined && input.expectedRevision !== row.revision)
                throw new BackendError('conflict', `Task changed since revision ${input.expectedRevision}`);
            const previousStatusId = row.statusId;
            const now = Date.now();
            row.revision += 1;
            await this.apply(tx, space, row, input, now);
            if (this.store.journalActivity && tx.dialect === 'sqlite' && previousStatusId !== row.statusId) {
                const from = await this.category(tx, previousStatusId);
                const to = await this.category(tx, row.statusId);
                if (from !== to) await this.recordActivity(tx, row, now, { from, to });
            }
            return await this.task(tx, await this.row(tx, spaceId, row.id));
        });
    }
    async comment(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        body: unknown,
        execution?: BackendExecution
    ): Promise<BackendTaskComment> {
        const { actor } = await this.actorOf(tx, principal, spaceId, execution);
        const value = text(body, 'The comment', MAX_TEXT);
        if (!value.trim()) throw invalid('The comment is empty');
        return await this.write(tx, spaceId, async () => {
            const row = await this.row(tx, spaceId, reference);
            const comment = { id: newId('tcm'), taskId: row.id, author: actor, body: value, createdAt: Date.now() };
            await tx.execute(
                'INSERT INTO task_comments (id,"taskId",author,body,"createdAt") VALUES ($1,$2,$3,$4,$5)',
                [comment.id, row.id, JSON.stringify(actor), value, comment.createdAt]
            );
            return comment;
        });
    }
    private async requireWorker(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        execution: BackendExecution = {},
        options: TaskReadOptions = {}
    ) {
        const access = await this.actorOf(tx, principal, spaceId, execution, options);
        if (!access.machine) throw new BackendError('forbidden', 'Only a worker machine acts for an execution');
        if (!execution.chatId) throw invalid('The worker names its chat in x-clowdy-chat');
        return { ...access, machine: access.machine, chatId: execution.chatId };
    }
    /**
     * Records durable intent to execute the task on this machine and chat. One live claim per task: the partial unique index makes a
     * concurrent second claim fail even across processes. The same execution claiming again gets its claim back.
     */
    async claim(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        execution: BackendExecution
    ): Promise<BackendTaskClaim> {
        const { machine, chatId, actor } = await this.requireWorker(tx, principal, spaceId, execution);
        // A claim names an execution that exists: a chat of this Space registered in `machine_chats`.
        const known = await appOne(tx, 'SELECT 1 FROM machine_chats WHERE id=$1 AND "spaceId"=$2 AND "machineId"=$3', [
            chatId,
            spaceId,
            machine.id,
        ]);
        if (!known)
            throw new BackendError('forbidden', 'The claim must name a chat of this Space that runs on this machine');
        return await this.write(
            tx,
            spaceId,
            async () =>
                await this.insertClaim(
                    tx,
                    await this.startable(tx, spaceId, reference),
                    spaceId,
                    machine.id,
                    chatId,
                    execution.runId,
                    actor
                )
        );
    }
    /** A task that work may start on: an open one. A done or canceled task is a `conflict`. */
    async startable(
        tx: BackendTransaction,
        spaceId: string,
        reference: string
    ): Promise<
        TaskRow & {
            key: string;
        }
    > {
        const row = await this.row(tx, spaceId, reference);
        const category = (
            (await appOne(tx, 'SELECT category FROM task_statuses WHERE id=$1', [row.statusId])) as {
                category: string;
            }
        ).category;
        if (category === 'done' || category === 'canceled')
            throw new BackendError('conflict', 'The task is closed; reopen it before starting work');
        if ((await this.archivedAt(tx, row.id)) !== null)
            throw new BackendError('conflict', 'The task is archived; restore it before starting work');
        return { ...row, key: `${await this.prefix(tx, spaceId)}-${row.number}` };
    }
    /** Initializes `task_spaces` and default `task_statuses` for a Space inside a write transaction after authorizing the principal. */
    async initializeSpaceFor(tx: BackendTransaction, principal: BackendPrincipal, spaceId: string): Promise<void> {
        await this.actorOf(tx, principal, spaceId);
    }
    /** Initializes statuses/numbering in a write scope before read-only task access or a task start. */
    async prepare(tx: BackendTransaction, principal: BackendPrincipal, spaceId: string): Promise<void> {
        await this.initializeSpaceFor(tx, principal, spaceId);
    }
    /** Inside a write: a pending claim of exactly this execution, or `conflict` while another execution holds the task. */
    async insertClaim(
        tx: BackendTransaction,
        row: TaskRow,
        spaceId: string,
        machineId: string,
        chatId: string,
        runId: string | undefined,
        actor: BackendActor
    ): Promise<BackendTaskClaim> {
        const live = (await appOne(
            tx,
            "SELECT * FROM task_claims WHERE \"taskId\"=$1 AND state IN ('pending','accepted')",
            [row.id]
        )) as ClaimRow | null;
        if (live) {
            // A claim made with the chat (no run yet) is the chat's own: its agent claiming again gets it back.
            if (
                live.machineId === machineId &&
                live.chatId === chatId &&
                (live.runId === null || live.runId === (runId ?? null))
            )
                return this.claimOf(live, spaceId);
            throw new BackendError('conflict', `Task is already claimed by chat ${live.chatId}`);
        }
        const now = Date.now();
        const claim: ClaimRow = {
            id: newId('clm'),
            taskId: row.id,
            machineId,
            chatId,
            runId: runId ?? null,
            actor: JSON.stringify(actor),
            state: 'pending',
            reason: null,
            createdAt: now,
            updatedAt: now,
        };
        await tx.execute(
            'INSERT INTO task_claims (id,"taskId","machineId","chatId","runId",actor,state,reason,"createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
            [
                claim.id,
                claim.taskId,
                claim.machineId,
                claim.chatId,
                claim.runId,
                claim.actor,
                claim.state,
                claim.reason,
                claim.createdAt,
                claim.updatedAt,
            ]
        );
        return this.claimOf(claim, spaceId);
    }
    async settleClaim(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        claimId: string,
        state: unknown,
        reason: unknown,
        execution?: BackendExecution
    ): Promise<BackendTaskClaim> {
        const { machine } = await this.requireWorker(tx, principal, spaceId, execution);
        if (state !== 'accepted' && state !== 'failed' && state !== 'released')
            throw invalid('A claim becomes accepted, failed or released');
        const why = reason === undefined ? null : text(reason, 'The reason', 2000).trim() || null;
        if (state === 'failed' && !why) throw invalid('A failed claim needs its reason');
        return await this.write(
            tx,
            spaceId,
            async () => {
                const claim = (await appOne(
                    tx,
                    'SELECT task_claims.* FROM task_claims JOIN tasks ON tasks.id=task_claims."taskId" WHERE task_claims.id=$1 AND tasks."spaceId"=$2',
                    [claimId, spaceId]
                )) as ClaimRow | null;
                if (!claim || claim.machineId !== machine.id) throw new BackendError('not_found', 'Claim not found');
                if (claim.state === state) return this.claimOf(claim, spaceId);
                if (claim.state === 'failed' || claim.state === 'released')
                    throw new BackendError('conflict', `The claim is already ${claim.state}`);
                if (state === 'accepted') await this.startable(tx, spaceId, claim.taskId);
                const now = Date.now();
                await tx.execute('UPDATE task_claims SET state=$1, reason=$2, "updatedAt"=$3 WHERE id=$4', [
                    state,
                    why,
                    now,
                    claim.id,
                ]);
                return this.claimOf({ ...claim, state, reason: why, updatedAt: now }, spaceId);
            },
            state !== 'accepted'
        );
    }
    async addLocation(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        input: {
            path?: unknown;
            prUrl?: unknown;
        },
        execution: BackendExecution
    ): Promise<BackendTaskLocation> {
        const { machine, chatId } = await this.requireWorker(tx, principal, spaceId, execution);
        const path = this.checkoutPath(input?.path);
        const prUrl = input.prUrl === undefined ? undefined : this.pullRequest(input.prUrl);
        return await this.write(tx, spaceId, async () => {
            const row = await this.row(tx, spaceId, reference);
            const location: BackendTaskLocation = {
                id: newId('loc'),
                taskId: row.id,
                backendId: this.store.backendId,
                spaceId,
                machineId: machine.id,
                chatId,
                ...(execution.runId && { runId: execution.runId }),
                path,
                ...(prUrl && { prUrl }),
            };
            await tx.execute(
                'INSERT INTO task_locations (id,"taskId","machineId","chatId","runId",path,"prUrl") VALUES ($1,$2,$3,$4,$5,$6,$7)',
                [location.id, row.id, machine.id, chatId, execution.runId ?? null, path, prUrl ?? null]
            );
            return location;
        });
    }
    /** A member removes any place of the Space's task; a worker only the places on its own machine. */
    async removeLocation(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        locationId: string
    ): Promise<void> {
        const { machine } = await this.actorOf(tx, principal, spaceId);
        await this.write(tx, spaceId, async () => {
            const row = await this.row(tx, spaceId, reference);
            const removed = await tx.execute(
                `DELETE FROM task_locations WHERE id=$1 AND "taskId"=$2${machine ? ' AND "machineId"=$3' : ''}`,
                machine ? [locationId, row.id, machine.id] : [locationId, row.id]
            );
            if (removed === 0) throw new BackendError('not_found', 'Location not found');
        });
    }
    /** A member's client; workers do not archive, delete or curate labels. */
    private async requireMember(tx: BackendTransaction, principal: BackendPrincipal, spaceId: string) {
        const access = await this.actorOf(tx, principal, spaceId);
        if (access.machine || principal.kind !== 'client')
            throw new BackendError('forbidden', 'Only a member can do this');
        return { ...access, userId: principal.userId };
    }
    private async children(tx: BackendTransaction, taskId: string): Promise<TaskRow[]> {
        return (await appAll(tx, 'SELECT * FROM tasks WHERE "parentId"=$1 ORDER BY number', [taskId])) as TaskRow[];
    }
    private async live(tx: BackendTransaction, taskId: string): Promise<boolean> {
        return !!(await appOne(
            tx,
            "SELECT 1 FROM task_claims WHERE \"taskId\"=$1 AND state IN ('pending','accepted')",
            [taskId]
        ));
    }
    private async category(tx: BackendTransaction, statusId: string): Promise<BackendTaskStatusCategory> {
        return (await appOne<{
            category: BackendTaskStatusCategory;
        }>(tx, 'SELECT category FROM task_statuses WHERE id=$1', [statusId]))!.category;
    }
    private async recordActivity(
        tx: BackendTransaction,
        task: TaskRow,
        at: number,
        data:
            | {
                  status: BackendTaskStatusCategory;
              }
            | {
                  from: BackendTaskStatusCategory;
                  to: BackendTaskStatusCategory;
              }
    ): Promise<void> {
        // These are Space-level facts. A task can reference several folders, machines and chats.
        await tx.execute('INSERT INTO activity_events (at, kind, project_id, task_id, data) VALUES ($1,$2,$3,$4,$5)', [
            at,
            'status' in data ? 'task.created' : 'task.transition',
            task.spaceId,
            task.id,
            JSON.stringify(data),
        ]);
    }
    /** Resolves a list of task IDs or Space keys in bulk, preserving input order and failing with `not_found` if any is missing. */
    private async resolveRows(
        tx: BackendTransaction,
        spaceId: string,
        references: readonly unknown[]
    ): Promise<TaskRow[]> {
        const refs = [...new Set(references.map(reference => text(reference, 'A task', 200).trim()))];
        const prefix = await this.prefix(tx, spaceId);
        const keyNumbers = new Map<string, number>();
        const numbers: number[] = [];
        for (const ref of refs) {
            const match = /^(.+)-(\d+)$/.exec(ref);
            if (match && match[1].toUpperCase() === prefix) {
                const num = Number(match[2]);
                keyNumbers.set(ref, num);
                numbers.push(num);
            }
        }
        const byId = new Map<string, TaskRow>();
        for (let offset = 0; offset < refs.length; offset += HYDRATE_CHUNK_SIZE) {
            const chunk = refs.slice(offset, offset + HYDRATE_CHUNK_SIZE);
            const placeholders = chunk.map((_, index) => `$${index + 2}`).join(',');
            const rows = await appAll<TaskRow>(
                tx,
                `SELECT * FROM tasks WHERE "spaceId"=$1 AND id IN (${placeholders})`,
                [spaceId, ...chunk]
            );
            for (const row of rows) byId.set(row.id, row);
        }
        const byNumber = new Map<number, TaskRow>();
        if (numbers.length > 0) {
            const uniqueNumbers = [...new Set(numbers)];
            for (let offset = 0; offset < uniqueNumbers.length; offset += HYDRATE_CHUNK_SIZE) {
                const chunk = uniqueNumbers.slice(offset, offset + HYDRATE_CHUNK_SIZE);
                const placeholders = chunk.map((_, index) => `$${index + 2}`).join(',');
                const rows = await appAll<TaskRow>(
                    tx,
                    `SELECT * FROM tasks WHERE "spaceId"=$1 AND number IN (${placeholders})`,
                    [spaceId, ...chunk]
                );
                for (const row of rows) byNumber.set(row.number, row);
            }
        }
        const resolved: TaskRow[] = [];
        const seen = new Set<string>();
        for (const ref of refs) {
            const num = keyNumbers.get(ref);
            const row = byId.get(ref) ?? (num !== undefined ? byNumber.get(num) : undefined);
            // A task of another Space reads as missing: its existence is not disclosed.
            if (!row) throw new BackendError('not_found', `Task ${ref} not found`);
            if (seen.has(row.id)) continue;
            seen.add(row.id);
            resolved.push(row);
        }
        return resolved;
    }
    /**
     * Shared atomic archive engine used by both `archive()` and `archiveBatch()`. Expands unarchived descendants in bulk, validates live
     * claims and open statuses, assigns one shared `archivedAt`, cancels open tasks when requested, and releases own claims.
     */
    private async archiveTargets(
        tx: BackendTransaction,
        spaceId: string,
        machine: { id: string } | undefined,
        execution: BackendExecution,
        roots: readonly TaskRow[],
        cancel: boolean,
        now = Date.now()
    ): Promise<{
        archived: string[];
        canceled: string[];
        archivedAt: number;
    }> {
        if (roots.length === 0) return { archived: [], canceled: [], archivedAt: 0 };
        const archivedRootRows = await queryByTaskIds<{ taskId: string }>(
            tx,
            roots.map(root => root.id),
            placeholders => `SELECT "taskId" FROM task_archive WHERE "taskId" IN (${placeholders})`
        );
        const archivedRootIds = new Set(archivedRootRows.map(entry => entry.taskId));
        const batch: TaskRow[] = [];
        const seen = new Set<string>();
        for (const root of roots) {
            if (archivedRootIds.has(root.id) || seen.has(root.id)) continue;
            seen.add(root.id);
            batch.push(root);
        }
        if (batch.length === 0) return { archived: [], canceled: [], archivedAt: 0 };
        let frontier: TaskRow[] = [...batch];
        while (frontier.length > 0) {
            const childRows = await queryByTaskIds<TaskRow>(
                tx,
                frontier.map(member => member.id),
                placeholders =>
                    `SELECT t.* FROM tasks t WHERE t."parentId" IN (${placeholders}) AND NOT EXISTS (SELECT 1 FROM task_archive a WHERE a."taskId" = t.id) ORDER BY t.number`
            );
            const childrenByParent = new Map<string, TaskRow[]>();
            for (const child of childRows) {
                if (child.parentId === null) continue;
                let children = childrenByParent.get(child.parentId);
                if (!children) {
                    children = [];
                    childrenByParent.set(child.parentId, children);
                }
                children.push(child);
            }
            const nextFrontier: TaskRow[] = [];
            for (const member of frontier) {
                for (const child of childrenByParent.get(member.id) ?? []) {
                    if (seen.has(child.id)) continue;
                    seen.add(child.id);
                    batch.push(child);
                    nextFrontier.push(child);
                }
            }
            frontier = nextFrontier;
        }
        const batchIds = batch.map(member => member.id);
        const liveClaims = await queryByTaskIds<{ taskId: string; machineId: string; chatId: string }>(
            tx,
            batchIds,
            placeholders =>
                `SELECT "taskId", "machineId", "chatId" FROM task_claims WHERE "taskId" IN (${placeholders}) AND state IN ('pending','accepted')`
        );
        const claimsByTask = new Map<string, { machineId: string; chatId: string }>();
        for (const claim of liveClaims) claimsByTask.set(claim.taskId, claim);
        const prefix = await this.prefix(tx, spaceId);
        const key = (row: TaskRow) => `${prefix}-${row.number}`;
        // The worker's own chat may archive the task it works on: its claim is released with the archive.
        const claimed = batch.find(member => {
            const claim = claimsByTask.get(member.id);
            if (!claim) return false;
            return !(
                machine &&
                execution.chatId &&
                claim.machineId === machine.id &&
                claim.chatId === execution.chatId
            );
        });
        if (claimed) throw new BackendError('conflict', `Task ${key(claimed)} is claimed by a chat: release it first`);
        const spaceStatuses = await this.statuses(tx, spaceId);
        const categories = new Map(spaceStatuses.map(status => [status.id, status.category]));
        const open = batch
            .map(member => ({ member, category: categories.get(member.statusId) }))
            .filter(entry => entry.category === undefined || !isClosedCategory(entry.category));
        if (open.length > 0 && !cancel) {
            const keys = open.slice(0, 5).map(({ member }) => key(member));
            throw invalid(`${keys.join(', ')} not closed: close them first, or archive with cancel`);
        }
        const latest = (
            (await appOne(
                tx,
                'SELECT COALESCE(MAX("archivedAt"), 0) AS latest FROM task_archive JOIN tasks ON tasks.id=task_archive."taskId" WHERE tasks."spaceId"=$1',
                [spaceId]
            )) as {
                latest: number;
            }
        ).latest;
        const archivedAt = Math.max(now, latest + 1);
        if (open.length > 0) {
            const canceled = await this.status(tx, spaceId, 'canceled');
            const openIds = open.map(({ member }) => member.id);
            for (let offset = 0; offset < openIds.length; offset += HYDRATE_CHUNK_SIZE) {
                const chunk = openIds.slice(offset, offset + HYDRATE_CHUNK_SIZE);
                const placeholders = chunk.map((_, index) => `$${index + 3}`).join(',');
                await tx.execute(`UPDATE tasks SET "statusId"=$1, "closedAt"=$2 WHERE id IN (${placeholders})`, [
                    canceled.id,
                    now,
                    ...chunk,
                ]);
            }
            if (this.store.journalActivity && tx.dialect === 'sqlite') {
                for (const { member, category } of open) {
                    if (category && category !== canceled.category)
                        await this.recordActivity(tx, member, now, { from: category, to: canceled.category });
                }
            }
        }
        for (let offset = 0; offset < batchIds.length; offset += HYDRATE_CHUNK_SIZE) {
            const chunk = batchIds.slice(offset, offset + HYDRATE_CHUNK_SIZE);
            const placeholders = chunk.map((_, index) => `$${index + 2}`).join(',');
            await tx.execute(`UPDATE tasks SET "updatedAt"=$1, revision=revision+1 WHERE id IN (${placeholders})`, [
                now,
                ...chunk,
            ]);
            await tx.execute(
                `UPDATE task_claims SET state='released', reason='Archived', "updatedAt"=$1 WHERE "taskId" IN (${placeholders}) AND state IN ('pending','accepted')`,
                [now, ...chunk]
            );
        }
        for (let offset = 0; offset < batchIds.length; offset += ARCHIVE_INSERT_CHUNK_SIZE) {
            const chunk = batchIds.slice(offset, offset + ARCHIVE_INSERT_CHUNK_SIZE);
            const values = chunk.map((_, index) => `($${index * 2 + 1},$${index * 2 + 2})`).join(',');
            const bindings: DatabaseBinding[] = [];
            for (const id of chunk) bindings.push(id, archivedAt);
            await tx.execute(`INSERT INTO task_archive ("taskId","archivedAt") VALUES ${values}`, bindings);
        }
        await clearTaskRetentionRestores(tx, batchIds);
        return {
            archived: batchIds,
            canceled: open.map(({ member }) => member.id),
            archivedAt,
        };
    }
    /**
     * Archives the task with every task inside it that is not archived yet, all with one `archivedAt`, so a restore brings back exactly
     * this batch. A live claim on any of them refuses it (`conflict`), except one held by the calling worker's own chat, which is
     * released; an open task refuses it (`invalid`) unless `cancel` moves it to Canceled in the same write. Members and granted workers
     * archive; archiving an archived task changes nothing.
     */
    async archive(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        cancel = false,
        execution: BackendExecution = {}
    ): Promise<{
        task: BackendTask;
        archived: string[];
        canceled: string[];
    }> {
        const { machine } = await this.actorOf(tx, principal, spaceId, execution);
        return await this.write(tx, spaceId, async () => {
            const root = await this.row(tx, spaceId, reference);
            const { archived, canceled } = await this.archiveTargets(tx, spaceId, machine, execution, [root], cancel);
            return {
                task: await this.task(tx, archived.length > 0 ? await this.row(tx, spaceId, root.id) : root),
                archived,
                canceled,
            };
        });
    }
    /**
     * Archives a list of tasks and any unarchived tasks inside them atomically in one write, sharing one `archivedAt`. Live claims,
     * open tasks, and already-archived tasks follow the exact rules of `archive()`.
     */
    async archiveBatch(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        input: { taskIds?: unknown; cancel?: unknown },
        execution: BackendExecution = {}
    ): Promise<{
        archived: string[];
        canceled: string[];
        archivedAt: number;
    }> {
        const { machine } = await this.actorOf(tx, principal, spaceId, execution);
        if (!input || typeof input !== 'object') throw invalid('Expected archive batch input');
        if (!Array.isArray(input.taskIds) || input.taskIds.length === 0 || input.taskIds.length > MAX_ARCHIVE_BATCH)
            throw invalid(`taskIds must be a non-empty list of up to ${MAX_ARCHIVE_BATCH}`);
        if (input.cancel !== undefined && typeof input.cancel !== 'boolean') throw invalid('cancel must be a boolean');
        const taskIds = input.taskIds;
        const cancel = input.cancel === true;
        return await this.write(tx, spaceId, async () => {
            const roots = await this.resolveRows(tx, spaceId, taskIds);
            return await this.archiveTargets(tx, spaceId, machine, execution, roots, cancel);
        });
    }
    /**
     * Restores the task with the tasks below it archived in the same batch. Refused while its parent is archived: the parent comes back
     * first. Restoring a task on the board changes nothing.
     */
    async unarchive(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        reference: string
    ): Promise<{
        task: BackendTask;
        restored: string[];
    }> {
        await this.actorOf(tx, principal, spaceId);
        return await this.write(tx, spaceId, async () => {
            const root = await this.row(tx, spaceId, reference);
            const archivedAt = await this.archivedAt(tx, root.id);
            if (archivedAt === null) return { task: await this.task(tx, root), restored: [] };
            if (root.parentId && (await this.archivedAt(tx, root.parentId)) !== null)
                throw invalid('The task is inside an archived task: restore that one first');
            const batch = [root];
            for (const member of batch)
                batch.push(
                    ...(await filterAsync(
                        await this.children(tx, member.id),
                        async child => (await this.archivedAt(tx, child.id)) === archivedAt
                    ))
                );
            const now = Date.now();
            for (const member of batch) {
                await tx.execute('DELETE FROM task_archive WHERE "taskId"=$1', [member.id]);
                await tx.execute('UPDATE tasks SET "updatedAt"=$1, revision=revision+1 WHERE id=$2', [now, member.id]);
            }
            await rememberTaskRetentionRestores(
                tx,
                batch.map(member => member.id),
                now
            );
            return {
                task: await this.task(tx, await this.row(tx, spaceId, root.id)),
                restored: batch.map(member => member.id),
            };
        });
    }
    /** Archived tasks of the Space, the latest batch first and by number within one, `limit` at a time after the cursor `<archivedAt>.<number>`. */
    async archived(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        query: {
            limit?: string | null;
            after?: string | null;
        },
        options: TaskReadOptions = {}
    ): Promise<{
        tasks: BackendTask[];
        nextCursor: string | null;
    }> {
        await this.actorOf(tx, principal, spaceId, {}, options);
        const limit = query.limit ? Number(query.limit) : 25;
        if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST) throw invalid(`limit is 1 to ${MAX_LIST}`);
        const after = query.after ? /^(\d+)\.(\d+)$/.exec(query.after) : null;
        if (query.after && !after) throw invalid('Pass the nextCursor of the previous page unchanged');
        const rows = (await appAll(
            tx,
            `SELECT tasks.*, task_archive."archivedAt" AS "archivedAtSort" FROM tasks JOIN task_archive ON task_archive."taskId"=tasks.id
                WHERE tasks."spaceId"=$1 ${after ? 'AND (task_archive."archivedAt" < $2 OR (task_archive."archivedAt" = $3 AND tasks.number > $4))' : ''}
                ORDER BY "archivedAtSort" DESC, tasks.number ASC LIMIT ${after ? '$5' : '$2'}`,
            [
                ...(after
                    ? [spaceId, Number(after[1]), Number(after[1]), Number(after[2]), limit + 1]
                    : [spaceId, limit + 1]),
            ]
        )) as (TaskRow & {
            archivedAtSort: number;
        })[];
        const page = rows.slice(0, limit);
        const last = page.at(-1);
        return {
            tasks: await this.hydrateTasks(
                tx,
                spaceId,
                page.map(({ archivedAtSort: _, ...row }) => row)
            ),
            nextCursor: rows.length > limit && last ? `${last.archivedAtSort}.${last.number}` : null,
        };
    }
    /**
     * Deletes the task for good: tasks that depended on it lose that dependency, the tasks inside it move to its parent, and its
     * comments, labels, references, locations, claims and chat links go with it. A live claim refuses it (`conflict`).
     */
    async remove(
        tx: BackendTransaction,
        files: BackendTaskFileEffects,
        principal: BackendPrincipal,
        spaceId: string,
        reference: string
    ): Promise<{
        taskId: string;
    }> {
        await this.requireMember(tx, principal, spaceId);
        return this.removeTask(tx, files, spaceId, await this.row(tx, spaceId, reference));
    }
    async archiveForRetention(
        tx: BackendTransaction,
        spaceId: string,
        rootIds: readonly string[],
        now: number
    ): Promise<void> {
        if (rootIds.length === 0) return;
        await this.write(tx, spaceId, async () => {
            const roots = await this.resolveRows(tx, spaceId, rootIds);
            await this.archiveTargets(tx, spaceId, undefined, {}, roots, false, now);
        });
    }
    async removeForRetention(
        tx: BackendTransaction,
        files: BackendTaskFileEffects,
        spaceId: string,
        taskIds: readonly string[]
    ): Promise<void> {
        for (const id of taskIds) await this.removeTask(tx, files, spaceId, await this.row(tx, spaceId, id));
    }
    private async removeTask(
        tx: BackendTransaction,
        files: BackendTaskFileEffects,
        spaceId: string,
        row: TaskRow
    ): Promise<{ taskId: string }> {
        let attachmentIds: string[] = [];
        const removed = await this.write(tx, spaceId, async () => {
            if (await this.live(tx, row.id))
                throw new BackendError('conflict', 'The task is claimed by a chat: release it first');
            attachmentIds = (
                (await appAll(tx, 'SELECT id FROM task_attachments WHERE "taskId"=$1', [row.id])) as {
                    id: string;
                }[]
            ).map(item => item.id);
            await this.store.attachmentQuota.enqueueTaskDeletion(tx, spaceId, row.id);
            const now = Date.now();
            await tx.execute(
                'UPDATE tasks SET "updatedAt"=$1, revision=revision+1 WHERE id IN (SELECT "taskId" FROM task_deps WHERE "dependsOnId"=$2)',
                [now, row.id]
            );
            await tx.execute(
                'UPDATE tasks SET "parentId"=$1, "updatedAt"=$2, revision=revision+1 WHERE "parentId"=$3',
                [row.parentId, now, row.id]
            );
            await tx.execute('DELETE FROM task_deps WHERE "taskId"=$1 OR "dependsOnId"=$2', [row.id, row.id]);
            await tx.execute(
                'DELETE FROM task_comment_edits WHERE "commentId" IN (SELECT id FROM task_comments WHERE "taskId"=$1)',
                [row.id]
            );
            for (const table of [
                'task_attachments',
                'task_comments',
                'task_label_links',
                'task_references',
                'task_locations',
                'task_claims',
                'task_archive',
                'machine_chat_tasks',
                'task_local_chats',
            ])
                await tx.execute(`DELETE FROM ${table} WHERE "taskId"=$1`, [row.id]);
            await clearTaskRetentionRestores(tx, [row.id]);
            await tx.execute('DELETE FROM tasks WHERE id=$1', [row.id]);
            return { taskId: row.id };
        });
        for (const attachmentId of attachmentIds) {
            files.removeOnCommit(attachmentId);
        }
        return removed;
    }
    async uploadAttachment(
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
        const { actor, space } = await this.actorOf(tx, principal, spaceId, execution);
        if (input.bytes.byteLength > MAX_ATTACHMENT_BYTES) {
            throw new BackendError('too_large', 'The file exceeds the attachment size limit');
        }
        const taskRow = await this.row(tx, spaceId, reference);
        await this.store.assertSpaceWritable(tx, spaceId);
        const name = safeFileName(input.name || 'file');
        const mediaType = mediaTypeOf(input.mediaType ?? null, name);
        let id = newId('att');
        if (input.sourceAttachmentId != null) {
            await this.store.assertTeamAdmin(tx, principal, space.teamId);
            if (!/^[a-zA-Z0-9_-]{1,200}$/.test(input.sourceAttachmentId)) throw invalid('Invalid source attachment ID');
            id = `att_migrated_${digest(JSON.stringify([taskRow.id, input.sourceAttachmentId]))}`;
            const existing = await appOne<
                Omit<BackendTaskAttachment, 'createdBy'> & { createdBy: string; detachedAt: number | null }
            >(
                tx,
                `SELECT id, "taskId", name, "mediaType", size, "createdAt", "createdBy", "detachedAt"
                   FROM task_attachments WHERE id=$1`,
                [id]
            );
            if (existing) {
                if (existing.detachedAt !== null)
                    throw new BackendError('conflict', 'Reattach the previously imported file before trying again');
                const path = this.attachmentFilePath(id, existing.name);
                if (
                    existing.taskId !== taskRow.id ||
                    existing.name !== name ||
                    existing.mediaType !== mediaType ||
                    existing.size !== input.bytes.byteLength ||
                    !existsSync(path) ||
                    !readFileSync(path).equals(input.bytes)
                )
                    throw new BackendError('conflict', 'The imported attachment differs from the existing file');
                const { detachedAt: _, ...attachment } = existing;
                return { ...attachment, createdBy: JSON.parse(attachment.createdBy) as BackendActor };
            }
            if (await tx.one('SELECT id FROM task_attachment_deletions WHERE id=$1', [id]))
                throw new BackendError('conflict', 'The previous copy of this attachment is still being removed');
        }
        const existingCount = (
            (await appOne(tx, 'SELECT COUNT(*) AS n FROM task_attachments WHERE "taskId"=$1 AND "detachedAt" IS NULL', [
                taskRow.id,
            ])) as {
                n: number;
            }
        ).n;
        if (existingCount >= MAX_TASK_ATTACHMENTS) {
            throw invalid(`A task may hold at most ${MAX_TASK_ATTACHMENTS} files`);
        }
        await this.store.attachmentQuota.checkUpload(tx, spaceId, input.bytes.byteLength);
        const dir = join(this.attachmentsDir, id);
        const filePath = join(dir, name);
        files.retainOnCommit(dir);
        try {
            mkdirSync(dir, { recursive: true, mode: 0o700 });
            writeFileSync(filePath, input.bytes, { mode: 0o600 });
            return await this.write(tx, spaceId, async () => {
                const current = await this.row(tx, spaceId, taskRow.id);
                const count = (
                    (await appOne(
                        tx,
                        'SELECT COUNT(*) AS n FROM task_attachments WHERE "taskId"=$1 AND "detachedAt" IS NULL',
                        [current.id]
                    )) as {
                        n: number;
                    }
                ).n;
                if (count >= MAX_TASK_ATTACHMENTS) {
                    throw invalid(`A task may hold at most ${MAX_TASK_ATTACHMENTS} files`);
                }
                const now = input.createdAt ?? Date.now();
                const attachment: BackendTaskAttachment = {
                    id,
                    taskId: current.id,
                    name,
                    mediaType,
                    size: input.bytes.byteLength,
                    createdAt: now,
                    createdBy: actor,
                };
                await tx.execute(
                    'INSERT INTO task_attachments (id,"taskId",name,"mediaType",size,"createdAt","createdBy","detachedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,NULL)',
                    [
                        attachment.id,
                        attachment.taskId,
                        attachment.name,
                        attachment.mediaType,
                        attachment.size,
                        attachment.createdAt,
                        JSON.stringify(actor),
                    ]
                );
                await tx.execute('UPDATE tasks SET "updatedAt"=$1, revision=revision+1 WHERE id=$2', [
                    Date.now(),
                    current.id,
                ]);
                return attachment;
            });
        } catch (error) {
            files.discardFailedUpload(dir);
            throw error;
        }
    }
    async readAttachment(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        attachmentId: string,
        options: TaskReadOptions = {}
    ): Promise<{
        record: BackendTaskAttachment;
        filePath: string;
    }> {
        await this.actorOf(tx, principal, spaceId, {}, options);
        const taskRow = await this.row(tx, spaceId, reference);
        const row = (await appOne(
            tx,
            'SELECT id, "taskId", name, "mediaType", size, "createdAt", "createdBy" FROM task_attachments WHERE id=$1 AND "taskId"=$2 AND "detachedAt" IS NULL',
            [attachmentId, taskRow.id]
        )) as
            | (Omit<BackendTaskAttachment, 'createdBy'> & {
                  createdBy: string;
              })
            | null;
        if (!row) throw new BackendError('not_found', 'Attachment not found');
        const filePath = this.attachmentFilePath(row.id, row.name);
        if (!existsSync(filePath)) throw new BackendError('not_found', 'Attachment file is missing');
        return {
            record: { ...row, createdBy: JSON.parse(row.createdBy) as BackendActor },
            filePath,
        };
    }
    async attachAttachment(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        attachmentId: string,
        execution?: BackendExecution
    ): Promise<BackendTaskAttachment> {
        await this.actorOf(tx, principal, spaceId, execution);
        return await this.write(tx, spaceId, async () => {
            const taskRow = await this.row(tx, spaceId, reference);
            const row = (await appOne(
                tx,
                'SELECT id, "taskId", name, "mediaType", size, "createdAt", "createdBy", "detachedAt" FROM task_attachments WHERE id=$1 AND "taskId"=$2',
                [attachmentId, taskRow.id]
            )) as
                | (Omit<BackendTaskAttachment, 'createdBy'> & {
                      createdBy: string;
                      detachedAt: number | null;
                  })
                | null;
            if (!row || !existsSync(this.attachmentFilePath(row.id, row.name)))
                throw new BackendError('not_found', 'Attachment not found');
            if (row.detachedAt !== null) {
                const count = (
                    (await appOne(
                        tx,
                        'SELECT COUNT(*) AS n FROM task_attachments WHERE "taskId"=$1 AND "detachedAt" IS NULL',
                        [taskRow.id]
                    )) as {
                        n: number;
                    }
                ).n;
                if (count >= MAX_TASK_ATTACHMENTS) {
                    throw invalid(`A task may hold at most ${MAX_TASK_ATTACHMENTS} files`);
                }
                await tx.execute('UPDATE task_attachments SET "detachedAt"=NULL WHERE id=$1', [row.id]);
                await tx.execute('UPDATE tasks SET "updatedAt"=$1, revision=revision+1 WHERE id=$2', [
                    Date.now(),
                    taskRow.id,
                ]);
            }
            const { detachedAt: _, ...record } = row;
            return { ...record, createdBy: JSON.parse(record.createdBy) as BackendActor };
        });
    }
    async detachAttachment(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        attachmentId: string,
        execution?: BackendExecution
    ): Promise<{
        attachmentId: string;
    }> {
        await this.actorOf(tx, principal, spaceId, execution);
        return await this.write(tx, spaceId, async () => {
            const taskRow = await this.row(tx, spaceId, reference);
            const changed = await tx.execute(
                'UPDATE task_attachments SET "detachedAt"=$1 WHERE id=$2 AND "taskId"=$3 AND "detachedAt" IS NULL',
                [Date.now(), attachmentId, taskRow.id]
            );
            if (changed === 0) throw new BackendError('not_found', 'Attachment not found');
            await tx.execute('UPDATE tasks SET "updatedAt"=$1, revision=revision+1 WHERE id=$2', [
                Date.now(),
                taskRow.id,
            ]);
            return { attachmentId };
        });
    }
    /** Whether `actor` wrote what `author` names: the same member, or an agent on the same machine. */
    private authored(author: BackendActor, actor: BackendActor): boolean {
        return author.kind === 'user'
            ? actor.kind === 'user' && actor.userId === author.userId
            : actor.kind === 'agent' && actor.machineId === author.machineId;
    }
    private async commentRow(tx: BackendTransaction, spaceId: string, reference: string, commentId: string) {
        const task = await this.row(tx, spaceId, reference);
        const { editedAt, ...row } = ((await appOne(
            tx,
            'SELECT task_comments.id, task_comments."taskId", task_comments.author, task_comments.body, task_comments."createdAt", task_comment_edits."editedAt" FROM task_comments LEFT JOIN task_comment_edits ON task_comment_edits."commentId"=task_comments.id WHERE task_comments.id=$1 AND "taskId"=$2',
            [commentId, task.id]
        )) ?? {}) as Partial<
            Omit<BackendTaskComment, 'author'> & {
                author: string;
            }
        > & {
            editedAt?: number | null;
        };
        if (!row.id) throw new BackendError('not_found', 'Comment not found');
        return {
            ...(row as Omit<BackendTaskComment, 'author'>),
            author: JSON.parse(row.author as string) as BackendActor,
            ...(editedAt != null && { editedAt }),
        };
    }
    /** Only the author edits a comment: the same member, or an agent on the same machine. The same body is no edit. */
    async editComment(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        commentId: string,
        body: unknown,
        execution?: BackendExecution
    ): Promise<BackendTaskComment> {
        const { actor } = await this.actorOf(tx, principal, spaceId, execution);
        const value = text(body, 'The comment', MAX_TEXT);
        if (!value.trim()) throw invalid('The comment is empty');
        return await this.write(tx, spaceId, async () => {
            const comment = await this.commentRow(tx, spaceId, reference, commentId);
            if (!this.authored(comment.author, actor))
                throw new BackendError('forbidden', 'Only the author edits a comment');
            if (comment.body === value) return comment;
            const editedAt = Date.now();
            await tx.execute('UPDATE task_comments SET body=$1 WHERE id=$2', [value, comment.id]);
            await tx.execute(
                'INSERT INTO task_comment_edits ("commentId","editedAt") VALUES ($1,$2) ON CONFLICT("commentId") DO UPDATE SET "editedAt"=excluded."editedAt"',
                [comment.id, editedAt]
            );
            return { ...comment, body: value, editedAt };
        });
    }
    /** The author deletes a comment; a team admin deletes any. */
    async deleteComment(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        commentId: string,
        execution?: BackendExecution
    ): Promise<{
        commentId: string;
    }> {
        const { actor, space } = await this.actorOf(tx, principal, spaceId, execution);
        return await this.write(tx, spaceId, async () => {
            const comment = await this.commentRow(tx, spaceId, reference, commentId);
            const admin =
                principal.kind === 'client' && (await this.store.access.isAdmin(tx, space.teamId, principal.userId));
            if (!admin && !this.authored(comment.author, actor))
                throw new BackendError('forbidden', 'Only the author or a team admin deletes a comment');
            await tx.execute('DELETE FROM task_comment_edits WHERE "commentId"=$1', [comment.id]);
            await tx.execute('DELETE FROM task_comments WHERE id=$1', [comment.id]);
            return { commentId: comment.id };
        });
    }
    private async labelFields(
        tx: BackendTransaction,
        spaceId: string,
        input: {
            name?: unknown;
            color?: unknown;
        },
        labelId?: string
    ) {
        const fields: {
            name?: string;
            color?: string;
        } = {};
        if (input.name !== undefined) {
            fields.name = text(input.name, 'A label', 60).trim();
            if (!fields.name) throw invalid('A label needs a name');
            const clash = await appOne(
                tx,
                'SELECT id FROM task_labels WHERE "spaceId"=$1 AND name=$2 AND id IS DISTINCT FROM $3',
                [spaceId, fields.name, labelId ?? null]
            );
            if (clash) throw invalid(`The Space already has a label named ${fields.name}`);
        }
        if (input.color !== undefined) {
            if (typeof input.color !== 'string' || !TASK_LABEL_COLORS.includes(input.color))
                throw invalid(`A label color is one of ${TASK_LABEL_COLORS.join(', ')}`);
            fields.color = input.color;
        }
        return fields;
    }
    async createLabel(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        input: {
            name?: unknown;
            color?: unknown;
        }
    ): Promise<BackendTaskLabel> {
        await this.requireMember(tx, principal, spaceId);
        return await this.write(tx, spaceId, async () => {
            const fields = await this.labelFields(tx, spaceId, input);
            if (!fields.name) throw invalid('A label needs a name');
            const count = (
                (await appOne(tx, 'SELECT COUNT(*) AS n FROM task_labels WHERE "spaceId"=$1', [spaceId])) as {
                    n: number;
                }
            ).n;
            const label = {
                id: newId('lbl'),
                name: fields.name,
                color: fields.color ?? TASK_LABEL_COLORS[count % TASK_LABEL_COLORS.length],
            };
            await tx.execute('INSERT INTO task_labels (id,"spaceId",name,color) VALUES ($1,$2,$3,$4)', [
                label.id,
                spaceId,
                label.name,
                label.color,
            ]);
            return label;
        });
    }
    async updateLabel(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        labelId: string,
        input: {
            name?: unknown;
            color?: unknown;
        }
    ): Promise<BackendTaskLabel> {
        await this.requireMember(tx, principal, spaceId);
        return await this.write(tx, spaceId, async () => {
            const label = (await appOne(tx, 'SELECT id, name, color FROM task_labels WHERE id=$1 AND "spaceId"=$2', [
                labelId,
                spaceId,
            ])) as BackendTaskLabel | null;
            if (!label) throw new BackendError('not_found', 'Label not found');
            const next = { ...label, ...(await this.labelFields(tx, spaceId, input, label.id)) };
            await tx.execute('UPDATE task_labels SET name=$1, color=$2 WHERE id=$3', [next.name, next.color, label.id]);
            return next;
        });
    }
    /** Deletes the label and takes it off every task that carries it. */
    async deleteLabel(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        labelId: string
    ): Promise<{
        labelId: string;
    }> {
        await this.requireMember(tx, principal, spaceId);
        return await this.write(tx, spaceId, async () => {
            if (!(await appOne(tx, 'SELECT 1 FROM task_labels WHERE id=$1 AND "spaceId"=$2', [labelId, spaceId])))
                throw new BackendError('not_found', 'Label not found');
            await tx.execute(
                'UPDATE tasks SET revision=revision+1, "updatedAt"=$1 WHERE id IN (SELECT "taskId" FROM task_label_links WHERE "labelId"=$2)',
                [Date.now(), labelId]
            );
            await tx.execute('DELETE FROM task_label_links WHERE "labelId"=$1', [labelId]);
            await tx.execute('DELETE FROM task_labels WHERE id=$1', [labelId]);
            return { labelId };
        });
    }
    /** A worker changes the path or pull request of a place on its own machine; `prUrl: null` clears it. */
    async updateLocation(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        locationId: string,
        input: {
            path?: unknown;
            prUrl?: unknown;
        },
        execution: BackendExecution
    ): Promise<BackendTaskLocation> {
        const { machine } = await this.requireWorker(tx, principal, spaceId, execution);
        return await this.write(tx, spaceId, async () => {
            const task = await this.row(tx, spaceId, reference);
            const existing = (await appOne(
                tx,
                'SELECT id, "taskId", "machineId", "chatId", "runId", path, "prUrl" FROM task_locations WHERE id=$1 AND "taskId"=$2 AND "machineId"=$3',
                [locationId, task.id, machine.id]
            )) as {
                path: string;
                prUrl: string | null;
            } | null;
            if (!existing) throw new BackendError('not_found', 'Location not found');
            const path = input.path === undefined ? existing.path : this.checkoutPath(input.path);
            const prUrl =
                input.prUrl === null
                    ? null
                    : input.prUrl === undefined
                      ? existing.prUrl
                      : this.pullRequest(input.prUrl);
            await tx.execute('UPDATE task_locations SET path=$1, "prUrl"=$2 WHERE id=$3', [path, prUrl, locationId]);
            return (await this.task(tx, task)).locations.find(
                location => location.id === locationId
            ) as BackendTaskLocation;
        });
    }
    private checkoutPath(value: unknown): string {
        const path = text(value, 'The checkout path', 4096);
        if (!path.startsWith('/') && !/^[a-z]:[\\/]/i.test(path)) throw invalid('The checkout path must be absolute');
        return path;
    }
    private pullRequest(value: unknown): string {
        let url: URL | undefined;
        try {
            url = new URL(text(value, 'The PR URL', 2000));
        } catch {}
        if (!url || url.protocol !== 'https:' || url.username || url.password)
            throw invalid('The PR URL must be HTTPS without credentials');
        return url.href;
    }
    /** A task a chat may list: on the board and not canceled. */
    async linkable(tx: BackendTransaction, spaceId: string, reference: string): Promise<TaskRow> {
        const row = await this.row(tx, spaceId, reference);
        if ((await this.archivedAt(tx, row.id)) !== null) throw invalid('The task is archived: restore it first');
        if ((await this.category(tx, row.statusId)) === 'canceled')
            throw invalid('The task is canceled: reopen it first');
        return row;
    }
    /** A worker acting for one of its own chats: a chat of this Space registered to this machine. */
    async requireOwnChat(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        chatId: string,
        options: TaskReadOptions = {}
    ): Promise<void> {
        const { machine } = await this.requireWorker(tx, principal, spaceId, { chatId }, options);
        const owned = await appOne(tx, 'SELECT 1 FROM machine_chats WHERE id=$1 AND "spaceId"=$2 AND "machineId"=$3', [
            chatId,
            spaceId,
            machine.id,
        ]);
        if (!owned) throw new BackendError('not_found', 'Chat not found');
    }
    /** Registers or updates a single native chat on a granted machine before claiming or linking tasks. */
    async registerMachineChat(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        rawChatId: string,
        body: Record<string, unknown>,
        execution: BackendExecution
    ): Promise<{
        id: string;
        spaceId: string;
        machineId: string;
        ownerUserId: string;
    }> {
        const chatId = localChatRef(rawChatId);
        const { machine, actor } = await this.requireWorker(tx, principal, spaceId, {
            chatId,
            ownerUserId: execution.ownerUserId,
        });
        const ownerUserId = actor.kind === 'agent' ? actor.ownerUserId : machine.ownerUserId;
        const projectId = body.projectId === undefined ? '' : text(body.projectId, 'projectId', 200);
        const runStatus =
            body.runStatus === undefined || body.runStatus === null ? null : localRunStatus(body.runStatus);
        await this.store.assertSpaceWritable(tx, spaceId);
        const existing = (await appOne(tx, 'SELECT "spaceId", "machineId" FROM machine_chats WHERE id=$1', [
            chatId,
        ])) as {
            spaceId: string;
            machineId: string;
        } | null;
        if (existing && (existing.spaceId !== spaceId || existing.machineId !== machine.id)) {
            throw new BackendError('forbidden', 'Chat belongs to another Space or machine');
        }
        const now = Date.now();
        await tx.execute(
            tx.dialect === 'postgres'
                ? `INSERT INTO machine_chats (id, "spaceId", "machineId", "projectId", "ownerUserId", "runStatus", "createdAt", "updatedAt")
                    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                    ON CONFLICT(id) DO UPDATE SET
                        "projectId" = CASE WHEN excluded."projectId" <> '' THEN excluded."projectId" ELSE machine_chats."projectId" END,
                        "runStatus" = COALESCE(excluded."runStatus", machine_chats."runStatus"),
                        "updatedAt" = GREATEST(machine_chats."updatedAt", excluded."updatedAt")`
                : `INSERT INTO machine_chats (id, "spaceId", "machineId", "projectId", "ownerUserId", "runStatus", "createdAt", "updatedAt")
                    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                    ON CONFLICT(id) DO UPDATE SET
                        "projectId" = CASE WHEN excluded."projectId" <> '' THEN excluded."projectId" ELSE machine_chats."projectId" END,
                        "runStatus" = COALESCE(excluded."runStatus", machine_chats."runStatus"),
                        "updatedAt" = MAX(machine_chats."updatedAt", excluded."updatedAt")`,
            [chatId, spaceId, machine.id, projectId, ownerUserId, runStatus, now, now]
        );
        return { id: chatId, spaceId, machineId: machine.id, ownerUserId };
    }
    /** Applies worker chat-activity metadata updates (no titles, prompts, or transcripts). */
    async upsertMachineChats(
        tx: BackendTransaction,
        machineId: string,
        entries: readonly BackendChatActivityEntry[]
    ): Promise<void> {
        if (entries.length === 0) return;
        const spaces = new Map<string, string | null>();
        const ownerForSpace = async (spaceId: string): Promise<string | null> => {
            if (spaces.has(spaceId)) return spaces.get(spaceId)!;
            try {
                const { machine } = await this.store.spaceFor(
                    tx,
                    { backendId: this.store.backendId, kind: 'worker', machineId },
                    spaceId
                );
                const owner = machine?.ownerUserId ?? null;
                spaces.set(spaceId, owner);
                return owner;
            } catch (error) {
                if (error instanceof BackendError) {
                    spaces.set(spaceId, null);
                    return null;
                }
                throw error;
            }
        };
        const now = Date.now();
        for (const entry of entries) {
            if (!entry || typeof entry !== 'object') continue;
            let chatId: string;
            try {
                chatId = localChatRef(entry.id);
            } catch {
                continue;
            }
            const machineOwner = await ownerForSpace(entry.spaceId);
            if (!machineOwner) continue;
            if (entry.deleted) {
                await tx.execute('DELETE FROM machine_chats WHERE id=$1 AND "spaceId"=$2 AND "machineId"=$3', [
                    chatId,
                    entry.spaceId,
                    machineId,
                ]);
                await tx.execute(
                    'DELETE FROM task_local_chats WHERE "machineId"=$1 AND "localChatId"=$2 AND "spaceId"=$3',
                    [machineId, chatId, entry.spaceId]
                );
                await tx.execute(
                    "UPDATE task_claims SET state='released', reason='Chat deleted', \"updatedAt\"=$1 WHERE \"chatId\"=$2 AND \"machineId\"=$3 AND state IN ('pending','accepted')",
                    [now, chatId, machineId]
                );
                continue;
            }
            let ownerUserId = machineOwner;
            if (entry.ownerUserId !== undefined) {
                try {
                    await this.assertMachineOwnerAccess(tx, machineId, entry.spaceId, entry.ownerUserId);
                    ownerUserId = entry.ownerUserId;
                } catch {
                    continue;
                }
            }
            const runStatus =
                entry.runStatus === null || entry.runStatus === undefined
                    ? null
                    : LOCAL_RUN_STATUSES.has(entry.runStatus)
                      ? entry.runStatus
                      : null;
            const createdAt = Number.isFinite(entry.createdAt) ? entry.createdAt : now;
            const updatedAt = Number.isFinite(entry.updatedAt) ? entry.updatedAt : now;
            const projectId = typeof entry.projectId === 'string' ? entry.projectId.slice(0, 200) : '';
            const conflict = (await appOne(tx, 'SELECT "spaceId", "machineId" FROM machine_chats WHERE id=$1', [
                chatId,
            ])) as {
                spaceId: string;
                machineId: string;
            } | null;
            if (conflict && (conflict.spaceId !== entry.spaceId || conflict.machineId !== machineId)) continue;
            await tx.execute(
                tx.dialect === 'postgres'
                    ? `INSERT INTO machine_chats (id, "spaceId", "machineId", "projectId", "ownerUserId", "runStatus", "createdAt", "updatedAt")
                        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                        ON CONFLICT(id) DO UPDATE SET
                            "projectId" = CASE WHEN excluded."projectId" <> '' THEN excluded."projectId" ELSE machine_chats."projectId" END,
                            "runStatus" = excluded."runStatus",
                            "updatedAt" = GREATEST(machine_chats."updatedAt", excluded."updatedAt")`
                    : `INSERT INTO machine_chats (id, "spaceId", "machineId", "projectId", "ownerUserId", "runStatus", "createdAt", "updatedAt")
                        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                        ON CONFLICT(id) DO UPDATE SET
                            "projectId" = CASE WHEN excluded."projectId" <> '' THEN excluded."projectId" ELSE machine_chats."projectId" END,
                            "runStatus" = excluded."runStatus",
                            "updatedAt" = MAX(machine_chats."updatedAt", excluded."updatedAt")`,
                [chatId, entry.spaceId, machineId, projectId, ownerUserId, runStatus, createdAt, updatedAt]
            );
            if (!Array.isArray(entry.taskIds)) continue;
            const taskIds = entry.taskIds.slice(0, 500).filter(id => typeof id === 'string');
            if (!taskIds.length) continue;
            const placeholders = taskIds.map((_, i) => `$${i + 5}`).join(', ');
            const linked = await tx.execute(
                `INSERT INTO machine_chat_tasks ("chatId","taskId")
                 SELECT $1, task.id FROM tasks task
                 JOIN task_statuses status ON status.id=task."statusId"
                 JOIN spaces space ON space.id=task."spaceId"
                 JOIN machine_chats chat ON chat.id=$1 AND chat."spaceId"=space.id
                     AND chat."machineId"=$3 AND chat."ownerUserId"=$4
                 WHERE task."spaceId"=$2 AND task.id IN (${placeholders}) AND status.category<>'canceled'
                     AND space."archivedAt" IS NULL AND NOT EXISTS (SELECT 1 FROM task_archive WHERE "taskId"=task.id)
                 ON CONFLICT DO NOTHING`,
                [chatId, entry.spaceId, machineId, ownerUserId, ...taskIds]
            );
            if (linked)
                await tx.execute('UPDATE task_spaces SET revision=revision+1 WHERE "spaceId"=$1', [entry.spaceId]);
        }
    }
    /**
     * The chats of the Space linked to the task or holding its live claim, and which one holds the claim. The caller checked
     * the actor's membership and decides what of each chat the actor may see.
     */
    async taskChats(
        tx: BackendTransaction,
        spaceId: string,
        reference: string
    ): Promise<{
        chatIds: string[];
        claimChatId: string | null;
    }> {
        const row = await this.row(tx, spaceId, reference);
        const claim = (await appOne(
            tx,
            'SELECT "chatId" FROM task_claims WHERE "taskId"=$1 AND state IN (\'pending\',\'accepted\')',
            [row.id]
        )) as {
            chatId: string;
        } | null;
        const chatIds = (
            (await appAll(
                tx,
                `SELECT id FROM machine_chats WHERE "spaceId"=$1 AND id IN (
                        SELECT "chatId" FROM machine_chat_tasks WHERE "taskId"=$2
                        UNION SELECT "chatId" FROM task_claims WHERE "taskId"=$2 AND state IN ('pending','accepted')
                    ) ORDER BY "createdAt", id`,
                [spaceId, row.id]
            )) as {
                id: string;
            }[]
        ).map(chat => chat.id);
        return { chatIds, claimChatId: claim?.chatId ?? null };
    }
    /**
     * A worker records that an ordinary chat of its machine works on the task: the chat named in `x-clowdy-chat`.
     * Metadata only: no title, no transcript. Stored solely in `machine_chats` + `machine_chat_tasks`.
     */
    async recordLocalChat(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        execution: BackendExecution,
        body: Record<string, unknown>
    ): Promise<{
        taskId: string;
        localChatId: string;
        runStatus: string | null;
    }> {
        const { machine, chatId, actor } = await this.requireWorker(tx, principal, spaceId, execution);
        const ownerUserId = actor.kind === 'agent' ? actor.ownerUserId : machine.ownerUserId;
        const localChatId = localChatRef(chatId);
        const runStatus = body.runStatus === undefined ? null : localRunStatus(body.runStatus);
        return await this.write(tx, spaceId, async () => {
            const row = await this.linkable(tx, spaceId, reference);
            const existing = (await appOne(tx, 'SELECT "spaceId", "machineId" FROM machine_chats WHERE id=$1', [
                localChatId,
            ])) as {
                spaceId: string;
                machineId: string;
            } | null;
            if (existing && (existing.spaceId !== spaceId || existing.machineId !== machine.id)) {
                throw new BackendError('forbidden', 'Chat belongs to another Space or machine');
            }
            const now = Date.now();
            await tx.execute(
                tx.dialect === 'postgres'
                    ? `INSERT INTO machine_chats (id, "spaceId", "machineId", "projectId", "ownerUserId", "runStatus", "createdAt", "updatedAt")
                VALUES ($1, $2, $3, '', $4, $5, $6, $7)
                ON CONFLICT(id) DO UPDATE SET
                    "runStatus"=COALESCE(excluded."runStatus", machine_chats."runStatus"),
                    "ownerUserId"=excluded."ownerUserId",
                    "updatedAt"=GREATEST(machine_chats."updatedAt", excluded."updatedAt")`
                    : `INSERT INTO machine_chats (id, "spaceId", "machineId", "projectId", "ownerUserId", "runStatus", "createdAt", "updatedAt")
                VALUES ($1, $2, $3, '', $4, $5, $6, $7)
                ON CONFLICT(id) DO UPDATE SET
                    "runStatus"=COALESCE(excluded."runStatus", machine_chats."runStatus"),
                    "ownerUserId"=excluded."ownerUserId",
                    "updatedAt"=MAX(machine_chats."updatedAt", excluded."updatedAt")`,
                [localChatId, spaceId, machine.id, ownerUserId, runStatus, now, now]
            );
            await tx.execute(
                'INSERT INTO machine_chat_tasks ("chatId","taskId") VALUES ($1,$2) ON CONFLICT DO NOTHING',
                [localChatId, row.id]
            );
            const stored = (await appOne(tx, 'SELECT "runStatus" FROM machine_chats WHERE id=$1', [localChatId])) as {
                runStatus: string | null;
            };
            return { taskId: row.id, localChatId, runStatus: stored.runStatus };
        });
    }
    /** The tasks linked to a chat, archived ones included; the caller checked that the actor reads the chat. */
    async chatTasks(tx: BackendTransaction, spaceId: string, chatId: string): Promise<BackendTask[]> {
        const rows = (await appAll(
            tx,
            `SELECT tasks.* FROM tasks WHERE tasks."spaceId"=$1 AND EXISTS (
                    SELECT 1 FROM machine_chat_tasks WHERE machine_chat_tasks."chatId"=$2 AND machine_chat_tasks."taskId"=tasks.id
                ) ORDER BY tasks.number`,
            [spaceId, chatId]
        )) as TaskRow[];
        return await this.hydrateTasks(tx, spaceId, rows);
    }
    async folders(tx: BackendTransaction, actor: BackendPrincipal, spaceId: string): Promise<BackendFolder[]> {
        await this.authenticateActor(tx, actor, spaceId);
        return (
            (await appAll(tx, 'SELECT * FROM space_folders WHERE "spaceId"=$1 ORDER BY "createdAt", id', [
                spaceId,
            ])) as {
                id: string;
                spaceId: string;
                name: string;
                gitUrl: string | null;
            }[]
        ).map(row => ({
            id: row.id,
            spaceId: row.spaceId,
            name: row.name,
            git: row.gitUrl ? { url: row.gitUrl } : null,
        }));
    }
    async createFolder(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        spaceId: string,
        body: Record<string, unknown>
    ): Promise<BackendFolder> {
        const name = nameOf(body.name as string);
        let gitUrl: string | null = null;
        if (body.gitUrl !== undefined) {
            if (!isRemoteGitUrl(body.gitUrl))
                throw invalid('The Git URL must be an HTTPS or SSH remote without credentials');
            gitUrl = body.gitUrl;
        }
        const { space } = await this.actorOf(tx, actor, spaceId);
        await this.store.assertTeamAdmin(tx, actor, space.teamId);
        await this.store.assertSpaceWritable(tx, spaceId);
        const row = { id: newId('fld'), spaceId, name, gitUrl };
        await tx.execute('INSERT INTO space_folders (id,"spaceId",name,"gitUrl","createdAt") VALUES ($1,$2,$3,$4,$5)', [
            row.id,
            spaceId,
            name,
            gitUrl,
            Date.now(),
        ]);
        return {
            id: row.id,
            spaceId: row.spaceId,
            name: row.name,
            git: row.gitUrl ? { url: row.gitUrl } : null,
        };
    }
    async updateFolder(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        spaceId: string,
        folderId: string,
        body: Record<string, unknown>
    ): Promise<BackendFolder> {
        const { space } = await this.actorOf(tx, actor, spaceId);
        await this.store.assertTeamAdmin(tx, actor, space.teamId);
        await this.store.assertSpaceWritable(tx, spaceId);
        const row = (await appOne(
            tx,
            'SELECT id, "spaceId", name, "gitUrl" FROM space_folders WHERE id=$1 AND "spaceId"=$2',
            [folderId, spaceId]
        )) as {
            id: string;
            spaceId: string;
            name: string;
            gitUrl: string | null;
        } | null;
        if (!row) throw new BackendError('not_found', 'Folder not found');
        const nextName = body.name !== undefined ? nameOf(body.name as string) : row.name;
        let nextGitUrl = row.gitUrl;
        if (body.gitUrl !== undefined) {
            if (body.gitUrl === null) nextGitUrl = null;
            else {
                if (!isRemoteGitUrl(body.gitUrl))
                    throw invalid('The Git URL must be an HTTPS or SSH remote without credentials');
                nextGitUrl = body.gitUrl;
            }
        }
        await tx.execute('UPDATE space_folders SET name=$1, "gitUrl"=$2 WHERE id=$3 AND "spaceId"=$4', [
            nextName,
            nextGitUrl,
            folderId,
            spaceId,
        ]);
        return {
            id: row.id,
            spaceId: row.spaceId,
            name: nextName,
            git: nextGitUrl ? { url: nextGitUrl } : null,
        };
    }
    async deleteFolder(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        spaceId: string,
        folderId: string
    ): Promise<{
        folderId: string;
    }> {
        const { space } = await this.actorOf(tx, actor, spaceId);
        await this.store.assertTeamAdmin(tx, actor, space.teamId);
        await this.store.assertSpaceWritable(tx, spaceId);
        const deleted = await tx.execute('DELETE FROM space_folders WHERE id=$1 AND "spaceId"=$2', [folderId, spaceId]);
        if (deleted === 0) throw new BackendError('not_found', 'Folder not found');
        return { folderId };
    }
    /** Atomically imports a local Space's full task history into an empty backend Space (idempotent once tasks exist). */
    async importSpace(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: string,
        payload: BackendSpaceImport
    ): Promise<BackendSpaceImportResult> {
        const { space, actor } = await this.requireMember(tx, principal, spaceId);
        await this.store.assertTeamAdmin(tx, principal, space.teamId);
        return await this.write(tx, spaceId, async () => {
            const existingTasks = (
                (await appOne(tx, 'SELECT COUNT(*) AS n FROM tasks WHERE "spaceId"=$1', [spaceId])) as {
                    n: number;
                }
            ).n;
            if (existingTasks > 0) {
                if (payload.mode !== 'merge') return { imported: 0, skipped: true };
                const existingStatuses = await appAll<{ id: string; name: string; category: string }>(
                    tx,
                    'SELECT id, name, category FROM task_statuses WHERE "spaceId"=$1 ORDER BY position',
                    [spaceId]
                );
                if (existingStatuses.length === 0)
                    throw invalid('Existing Space needs at least one status before merging');
                const statusMap = new Map<string, string>();
                for (const status of payload.statuses ?? []) {
                    const normalizedName = status.name.trim().toLowerCase();
                    const match =
                        existingStatuses.find(row => row.id === status.id) ??
                        existingStatuses.find(
                            row => row.category === status.category && row.name.trim().toLowerCase() === normalizedName
                        ) ??
                        existingStatuses.find(row => row.category === status.category) ??
                        existingStatuses[0]!;
                    statusMap.set(status.id, match.id);
                }
                const existingLabels = await appAll<{ id: string; name: string }>(
                    tx,
                    'SELECT id, name FROM task_labels WHERE "spaceId"=$1',
                    [spaceId]
                );
                const labelById = new Set(existingLabels.map(l => l.id));
                const labelByName = new Map(existingLabels.map(l => [l.name.trim().toLowerCase(), l.id] as const));
                const labelMap = new Map<string, string>();
                for (const label of payload.labels ?? []) {
                    const normalizedName = label.name.trim().toLowerCase();
                    if (labelById.has(label.id)) {
                        labelMap.set(label.id, label.id);
                    } else {
                        const existingByName = labelByName.get(normalizedName);
                        if (existingByName) {
                            labelMap.set(label.id, existingByName);
                        } else {
                            const globalOwner = (await appOne(tx, 'SELECT "spaceId" FROM task_labels WHERE id=$1', [
                                label.id,
                            ])) as { spaceId: string } | null;
                            const targetLabelId =
                                globalOwner && globalOwner.spaceId !== spaceId ? newId('lbl') : label.id;
                            await tx.execute('INSERT INTO task_labels (id,"spaceId",name,color) VALUES ($1,$2,$3,$4)', [
                                targetLabelId,
                                spaceId,
                                label.name,
                                label.color,
                            ]);
                            labelById.add(targetLabelId);
                            labelByName.set(normalizedName, targetLabelId);
                            labelMap.set(label.id, targetLabelId);
                        }
                    }
                }
                for (const aiMember of payload.aiMembers ?? []) {
                    const parsed = aiMemberSchema.parse(aiMember);
                    await tx.execute(
                        'INSERT INTO space_ai_members ("spaceId", id, name, role, instructions, archived) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT("spaceId",id) DO UPDATE SET name=excluded.name,role=excluded.role,instructions=excluded.instructions,archived=excluded.archived',
                        [spaceId, parsed.id, parsed.name, parsed.role, parsed.instructions, parsed.archived ? 1 : 0]
                    );
                }
                const spaceRow = (await appOne(tx, 'SELECT "nextNumber" FROM task_spaces WHERE "spaceId"=$1', [
                    spaceId,
                ])) as { nextNumber: number } | null;
                const existingTaskRows = await appAll<{ id: string; number: number }>(
                    tx,
                    'SELECT id, number FROM tasks WHERE "spaceId"=$1',
                    [spaceId]
                );
                const existingTaskIds = new Set(existingTaskRows.map(row => row.id));
                const usedNumbers = new Set(existingTaskRows.map(row => row.number));
                let nextNumber = Math.max(spaceRow?.nextNumber ?? 1, ...existingTaskRows.map(row => row.number + 1), 1);
                const newTasks = (payload.tasks ?? []).filter(item => !existingTaskIds.has(item.id));
                for (const item of newTasks) {
                    const globalTask = (await appOne(tx, 'SELECT "spaceId" FROM tasks WHERE id=$1', [item.id])) as {
                        spaceId: string;
                    } | null;
                    if (globalTask && globalTask.spaceId !== spaceId) {
                        throw new BackendError('conflict', 'A task from this Space already exists in another Space');
                    }
                }
                const addedTaskIds = new Set(newTasks.map(item => item.id));
                const knownTaskIds = new Set([...existingTaskIds, ...addedTaskIds]);
                const actorJson = JSON.stringify(actor);
                const pendingParents: { id: string; parentId: string }[] = [];
                for (const item of newTasks) {
                    const assignedNumber = usedNumbers.has(item.number) ? nextNumber++ : item.number;
                    usedNumbers.add(assignedNumber);
                    if (assignedNumber >= nextNumber) nextNumber = assignedNumber + 1;
                    const mappedStatusId = statusMap.get(item.statusId) ?? existingStatuses[0]!.id;
                    if (item.parentId && knownTaskIds.has(item.parentId)) {
                        pendingParents.push({ id: item.id, parentId: item.parentId });
                    }
                    await tx.execute(
                        'INSERT INTO tasks (id,"spaceId",number,title,description,"statusId","parentId","assigneeUserId","createdBy","createdAt","updatedAt","closedAt",revision,priority,estimate) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)',
                        [
                            item.id,
                            spaceId,
                            assignedNumber,
                            item.title,
                            item.description,
                            mappedStatusId,
                            null,
                            null,
                            actorJson,
                            item.createdAt,
                            item.updatedAt,
                            item.closedAt ?? null,
                            1,
                            item.priority ?? null,
                            item.estimate ?? null,
                        ]
                    );
                    if (item.aiMemberId) {
                        await tx.execute(
                            'INSERT INTO task_ai_assignees ("taskId","spaceId","memberId") VALUES ($1,$2,$3) ON CONFLICT("taskId") DO UPDATE SET "spaceId"=excluded."spaceId","memberId"=excluded."memberId"',
                            [item.id, spaceId, item.aiMemberId]
                        );
                    }
                    if (item.archivedAt != null) {
                        await tx.execute(
                            'INSERT INTO task_archive ("taskId","archivedAt") VALUES ($1,$2) ON CONFLICT DO NOTHING',
                            [item.id, item.archivedAt]
                        );
                    }
                    await eachAsync(item.labelIds, async (labelId, position) => {
                        const mappedLabelId = labelMap.get(labelId) ?? (labelById.has(labelId) ? labelId : undefined);
                        if (!mappedLabelId) return;
                        await tx.execute(
                            'INSERT INTO task_label_links ("taskId","labelId",position) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
                            [item.id, mappedLabelId, position]
                        );
                    });
                    await eachAsync(item.references ?? [], async (ref, position) => {
                        await tx.execute(
                            'INSERT INTO task_references ("taskId",position,"folderId",path) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
                            [item.id, position, ref.folderId, ref.path]
                        );
                    });
                }
                for (const { id: childId, parentId } of pendingParents) {
                    await tx.execute('UPDATE tasks SET "parentId"=$1 WHERE id=$2 AND "spaceId"=$3', [
                        parentId,
                        childId,
                        spaceId,
                    ]);
                }
                for (const item of newTasks) {
                    for (const depId of item.dependsOn ?? []) {
                        if (!knownTaskIds.has(depId)) continue;
                        await tx.execute(
                            'INSERT INTO task_deps ("taskId","dependsOnId") VALUES ($1,$2) ON CONFLICT DO NOTHING',
                            [item.id, depId]
                        );
                    }
                }
                for (const comment of payload.comments ?? []) {
                    if (!addedTaskIds.has(comment.taskId)) continue;
                    await tx.execute(
                        'INSERT INTO task_comments (id,"taskId",author,body,"createdAt") VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
                        [comment.id, comment.taskId, actorJson, comment.body, comment.createdAt]
                    );
                    if (comment.editedAt !== undefined) {
                        await tx.execute(
                            'INSERT INTO task_comment_edits ("commentId","editedAt") VALUES ($1,$2) ON CONFLICT DO NOTHING',
                            [comment.id, comment.editedAt]
                        );
                    }
                }
                const machineExists = async (id: string) =>
                    Boolean(await appOne(tx, 'SELECT 1 FROM machines WHERE id=$1', [id]));
                for (const loc of payload.locations ?? []) {
                    if (!knownTaskIds.has(loc.taskId) || !(await machineExists(loc.machineId))) continue;
                    await tx.execute(
                        'INSERT INTO task_locations (id,"taskId","machineId","chatId","runId",path,"prUrl") VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING',
                        [loc.id, loc.taskId, loc.machineId, loc.chatId, loc.runId ?? null, loc.path, loc.prUrl ?? null]
                    );
                }
                if (principal.kind === 'client') {
                    for (const lc of payload.localChats ?? []) {
                        if (!knownTaskIds.has(lc.taskId) || !(await machineExists(lc.machineId))) continue;
                        await tx.execute(
                            'INSERT INTO task_local_chats ("taskId","spaceId","machineId","ownerUserId","localChatId","runStatus","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING',
                            [
                                lc.taskId,
                                spaceId,
                                lc.machineId,
                                principal.userId,
                                lc.localChatId,
                                null,
                                lc.createdAt,
                                lc.updatedAt,
                            ]
                        );
                    }
                }
                await tx.execute('UPDATE task_spaces SET "nextNumber"=$1, revision=revision+1 WHERE "spaceId"=$2', [
                    nextNumber,
                    spaceId,
                ]);
                return {
                    imported: newTasks.length,
                    skipped: false,
                    merged: true,
                    importedTaskIds: newTasks.map(item => item.id),
                    ...(payload.includeAttachmentTaskIds === true && {
                        attachmentTaskIds: (payload.tasks ?? []).map(item => item.id),
                    }),
                };
            }
            if (!Array.isArray(payload.statuses) || payload.statuses.length === 0)
                throw invalid('Imported Space needs at least one status');
            const prefix = text(payload.prefix, 'The task prefix', 20).trim().toUpperCase() || 'TSK';
            const nextNumber =
                typeof payload.nextNumber === 'number' &&
                Number.isInteger(payload.nextNumber) &&
                payload.nextNumber >= 1
                    ? payload.nextNumber
                    : 1;
            await tx.execute('UPDATE task_spaces SET prefix=$1, "nextNumber"=$2 WHERE "spaceId"=$3', [
                prefix,
                nextNumber,
                spaceId,
            ]);
            await tx.execute('DELETE FROM task_statuses WHERE "spaceId"=$1', [spaceId]);
            for (const status of payload.statuses) {
                await tx.execute(
                    'INSERT INTO task_statuses (id,"spaceId",name,category,position) VALUES ($1,$2,$3,$4,$5)',
                    [status.id, spaceId, status.name, status.category, status.position]
                );
            }
            for (const label of payload.labels ?? []) {
                await tx.execute(
                    'INSERT INTO task_labels (id,"spaceId",name,color) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
                    [label.id, spaceId, label.name, label.color]
                );
            }
            for (const aiMember of payload.aiMembers ?? []) {
                const parsed = aiMemberSchema.parse(aiMember);
                await tx.execute(
                    'INSERT INTO space_ai_members ("spaceId", id, name, role, instructions, archived) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT("spaceId",id) DO UPDATE SET name=excluded.name,role=excluded.role,instructions=excluded.instructions,archived=excluded.archived',
                    [spaceId, parsed.id, parsed.name, parsed.role, parsed.instructions, parsed.archived ? 1 : 0]
                );
            }
            const tasks = payload.tasks ?? [];
            const actorJson = JSON.stringify(actor);
            // Insert parents before children so foreign key self-reference holds cleanly.
            const pendingParents: {
                id: string;
                parentId: string;
            }[] = [];
            for (const item of tasks) {
                if (item.parentId) pendingParents.push({ id: item.id, parentId: item.parentId });
                await tx.execute(
                    'INSERT INTO tasks (id,"spaceId",number,title,description,"statusId","parentId","assigneeUserId","createdBy","createdAt","updatedAt","closedAt",revision,priority,estimate) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)',
                    [
                        item.id,
                        spaceId,
                        item.number,
                        item.title,
                        item.description,
                        item.statusId,
                        null,
                        null,
                        actorJson,
                        item.createdAt,
                        item.updatedAt,
                        item.closedAt ?? null,
                        1,
                        item.priority ?? null,
                        item.estimate ?? null,
                    ]
                );
                if (item.aiMemberId) {
                    await tx.execute(
                        'INSERT INTO task_ai_assignees ("taskId","spaceId","memberId") VALUES ($1,$2,$3) ON CONFLICT("taskId") DO UPDATE SET "spaceId"=excluded."spaceId","memberId"=excluded."memberId"',
                        [item.id, spaceId, item.aiMemberId]
                    );
                }
                if (item.archivedAt != null) {
                    await tx.execute(
                        'INSERT INTO task_archive ("taskId","archivedAt") VALUES ($1,$2) ON CONFLICT DO NOTHING',
                        [item.id, item.archivedAt]
                    );
                }
                await eachAsync(item.labelIds, async (labelId, position) => {
                    await tx.execute(
                        'INSERT INTO task_label_links ("taskId","labelId",position) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
                        [item.id, labelId, position]
                    );
                });
                await eachAsync(item.references ?? [], async (ref, position) => {
                    await tx.execute(
                        'INSERT INTO task_references ("taskId",position,"folderId",path) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
                        [item.id, position, ref.folderId, ref.path]
                    );
                });
            }
            for (const { id: childId, parentId } of pendingParents) {
                await tx.execute('UPDATE tasks SET "parentId"=$1 WHERE id=$2 AND "spaceId"=$3', [
                    parentId,
                    childId,
                    spaceId,
                ]);
            }
            for (const item of tasks) {
                for (const depId of item.dependsOn ?? []) {
                    await tx.execute(
                        'INSERT INTO task_deps ("taskId","dependsOnId") VALUES ($1,$2) ON CONFLICT DO NOTHING',
                        [item.id, depId]
                    );
                }
            }
            for (const comment of payload.comments ?? []) {
                await tx.execute(
                    'INSERT INTO task_comments (id,"taskId",author,body,"createdAt") VALUES ($1,$2,$3,$4,$5)',
                    [comment.id, comment.taskId, actorJson, comment.body, comment.createdAt]
                );
                if (comment.editedAt !== undefined) {
                    await tx.execute(
                        'INSERT INTO task_comment_edits ("commentId","editedAt") VALUES ($1,$2) ON CONFLICT DO NOTHING',
                        [comment.id, comment.editedAt]
                    );
                }
            }
            const machineExists = async (id: string) =>
                Boolean(await appOne(tx, 'SELECT 1 FROM machines WHERE id=$1', [id]));
            for (const loc of payload.locations ?? []) {
                if (!(await machineExists(loc.machineId))) continue;
                await tx.execute(
                    'INSERT INTO task_locations (id,"taskId","machineId","chatId","runId",path,"prUrl") VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING',
                    [loc.id, loc.taskId, loc.machineId, loc.chatId, loc.runId ?? null, loc.path, loc.prUrl ?? null]
                );
            }
            if (principal.kind === 'client') {
                for (const lc of payload.localChats ?? []) {
                    if (!(await machineExists(lc.machineId))) continue;
                    await tx.execute(
                        'INSERT INTO task_local_chats ("taskId","spaceId","machineId","ownerUserId","localChatId","runStatus","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING',
                        [
                            lc.taskId,
                            spaceId,
                            lc.machineId,
                            principal.userId,
                            lc.localChatId,
                            null,
                            lc.createdAt,
                            lc.updatedAt,
                        ]
                    );
                }
            }
            return {
                imported: tasks.length,
                skipped: false,
                ...(payload.includeAttachmentTaskIds === true && { attachmentTaskIds: tasks.map(item => item.id) }),
                ...(payload.mode === 'merge' && {
                    merged: false,
                    importedTaskIds: tasks.map(item => item.id),
                }),
            };
        });
    }
    /** The chat's linked tasks: for the chat's owner or the worker machine holding it. */
    async linkedTasks(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        spaceId: string,
        chatId: string,
        options: TaskReadOptions = {}
    ): Promise<BackendTask[]> {
        if (actor.kind === 'worker') {
            await this.requireOwnChat(tx, actor, spaceId, chatId, options);
        } else {
            const { actor: client } = await this.actorOf(tx, actor, spaceId, {}, options);
            const mc = (await appOne(tx, 'SELECT "ownerUserId" FROM machine_chats WHERE id=$1 AND "spaceId"=$2', [
                chatId,
                spaceId,
            ])) as {
                ownerUserId: string;
            } | null;
            if (!mc || client.kind !== 'user' || mc.ownerUserId !== client.userId)
                throw new BackendError('not_found', 'Chat not found');
        }
        return await this.chatTasks(tx, spaceId, chatId);
    }
    /** Privacy-safe activity of chats working on a task from the `machine_chats` registry. */
    async taskActivity(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        spaceId: string,
        taskRef: string,
        options: TaskReadOptions = {}
    ): Promise<BackendTaskChatActivity[]> {
        if (actor.backendId !== this.store.backendId || actor.kind !== 'client') throw new BackendError('forbidden');
        await this.actorOf(tx, actor, spaceId, {}, options);
        const ref = text(taskRef, 'task', 200);
        const { chatIds, claimChatId } = await this.taskChats(tx, spaceId, ref);
        return await flatMapAsync(chatIds, async (chatId): Promise<BackendTaskChatActivity[]> => {
            const mc = (await appOne(tx, 'SELECT * FROM machine_chats WHERE id=$1 AND "spaceId"=$2', [
                chatId,
                spaceId,
            ])) as {
                id: string;
                machineId: string;
                ownerUserId: string;
                runStatus: string | null;
            } | null;
            if (!mc) return [];
            try {
                const { machine } = await this.store.spaceFor(
                    tx,
                    { backendId: this.store.backendId, kind: 'worker', machineId: mc.machineId },
                    spaceId
                );
                if (!machine) return [];
            } catch (error) {
                if (error instanceof BackendError) return [];
                throw error;
            }
            return [
                {
                    readable: false as const,
                    visibility: 'private' as const,
                    creatorUserId: mc.ownerUserId,
                    state: 'ready' as const,
                    runStatus: mc.runStatus,
                    claim: mc.id === claimChatId,
                    local: true as const,
                    ...(mc.ownerUserId === actor.userId && {
                        localChat: { machineId: mc.machineId, localChatId: mc.id },
                    }),
                },
            ];
        });
    }
}
/** Storage integers stay exact; task/protocol fields must fit safe JavaScript integers. */
function applicationRow<Row>(row: Row): Row {
    if (row === null) return row;
    return Object.fromEntries(
        Object.entries(row as Record<string, unknown>).map(([key, value]) => [
            key,
            typeof value === 'bigint' ? databaseNumber(value) : value,
        ])
    ) as Row;
}
async function appOne<Row = Record<string, unknown>>(
    tx: BackendTransaction,
    query: string,
    bindings?: readonly DatabaseBinding[]
): Promise<Row | null> {
    return applicationRow(await tx.one<Row>(query, bindings));
}
async function queryByTaskIds<Row>(
    tx: BackendTransaction,
    taskIds: readonly string[],
    buildSql: (placeholders: string) => string
): Promise<Row[]> {
    const out: Row[] = [];
    for (let offset = 0; offset < taskIds.length; offset += HYDRATE_CHUNK_SIZE) {
        const chunk = taskIds.slice(offset, offset + HYDRATE_CHUNK_SIZE);
        const placeholders = chunk.map((_, index) => `$${index + 1}`).join(',');
        out.push(...(await appAll<Row>(tx, buildSql(placeholders), chunk)));
    }
    return out;
}
async function appAll<Row = Record<string, unknown>>(
    tx: BackendTransaction,
    query: string,
    bindings?: readonly DatabaseBinding[]
): Promise<Row[]> {
    return (await tx.all<Row>(query, bindings)).map(applicationRow);
}
async function mapAsync<Value, Result>(
    values: readonly Value[],
    work: (value: Value, index: number) => Promise<Result>
): Promise<Result[]> {
    const result: Result[] = [];
    for (const [index, value] of values.entries()) result.push(await work(value, index));
    return result;
}
async function eachAsync<Value>(
    values: readonly Value[],
    work: (value: Value, index: number) => Promise<unknown>
): Promise<void> {
    for (const [index, value] of values.entries()) await work(value, index);
}
async function filterAsync<Value>(
    values: readonly Value[],
    predicate: (value: Value) => Promise<boolean>
): Promise<Value[]> {
    const result: Value[] = [];
    for (const value of values) if (await predicate(value)) result.push(value);
    return result;
}
async function flatMapAsync<Value, Result>(
    values: readonly Value[],
    work: (value: Value) => Promise<Result[]>
): Promise<Result[]> {
    return (await mapAsync(values, work)).flat();
}
