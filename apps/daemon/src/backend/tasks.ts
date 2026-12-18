import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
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
import { BackendMachines } from './machines';
import { BackendError, nameOf } from './store';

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
import type { BackendStore } from './store';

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
const MAX_TEXT = 100_000;
const MAX_LIST = 100;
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
 * The canonical task service of one backend: numbering, graph, statuses, labels, comments, references, assignment, claims and
 * machine-qualified locations. Every call takes the authenticated principal and checks it against the Space first.
 */
export class BackendTasks {
    constructor(
        private readonly store: BackendStore,
        private readonly machines: BackendMachines = new BackendMachines(store)
    ) {}

    private get db() {
        return this.store.db;
    }

    private get attachmentsDir() {
        return join(this.store.directory, 'task-attachments');
    }

    private attachmentFilePath(attachmentId: string, name: string): string {
        return join(this.attachmentsDir, attachmentId, safeFileName(name));
    }

    private taskAttachments(taskId: string): BackendTaskAttachment[] {
        return (
            this.db
                .query(
                    'SELECT id, taskId, name, mediaType, size, createdAt, createdBy FROM task_attachments WHERE taskId=? AND detachedAt IS NULL ORDER BY createdAt, rowid'
                )
                .all(taskId) as (Omit<BackendTaskAttachment, 'createdBy'> & { createdBy: string })[]
        ).map(row => ({
            ...row,
            createdBy: JSON.parse(row.createdBy) as BackendActor,
        }));
    }

    private assertMachineOwnerAccess(machineId: string, spaceId: string, ownerUserId: string): void {
        const clientActor: BackendPrincipal = {
            backendId: this.store.backendId,
            kind: 'client',
            userId: ownerUserId,
        };
        this.store.spaceFor(clientActor, spaceId);
        try {
            this.machines.authorizeWorkspace(clientActor, machineId);
        } catch (error) {
            if (error instanceof BackendError && error.code === 'not_found') {
                throw new BackendError('forbidden', 'The named chat owner has no workspace access to this machine');
            }
            throw error;
        }
    }

    private actorOf(principal: BackendPrincipal, spaceId: string, execution: BackendExecution = {}) {
        const { space, machine } = this.store.spaceFor(principal, spaceId);
        let workerOwnerId = machine?.ownerUserId;
        if (principal.kind === 'worker' && execution.ownerUserId !== undefined) {
            // Only an active Space member with workspace access on this machine can be named as the chat owner.
            this.assertMachineOwnerAccess(machine!.id, spaceId, execution.ownerUserId);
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
        this.ensureSpace(space);
        return { space, actor, machine };
    }

    /** Statuses and numbering are made with the first task access of a Space, in the same write. */
    private ensureSpace(space: BackendSpace): void {
        if (this.db.query('SELECT 1 FROM task_spaces WHERE spaceId=?').get(space.id)) return;
        this.db
            .transaction(() => {
                if (this.db.query('SELECT 1 FROM task_spaces WHERE spaceId=?').get(space.id)) return;
                const letters = space.name.toUpperCase().replace(/[^A-Z]/g, '');
                this.db.run('INSERT INTO task_spaces VALUES (?,?,1,0)', [space.id, letters.slice(0, 3) || 'TSK']);
                DEFAULT_STATUSES.forEach((status, position) =>
                    this.db.run('INSERT INTO task_statuses VALUES (?,?,?,?,?)', [
                        newId('sts'),
                        space.id,
                        status.name,
                        status.category,
                        position,
                    ])
                );
            })
            .immediate();
    }

    private write<T>(spaceId: string, work: () => T, completion = false): T {
        return this.db
            .transaction(() => {
                if (!completion) this.store.assertSpaceWritable(spaceId);
                const result = work();
                this.db.run('UPDATE task_spaces SET revision=revision+1 WHERE spaceId=?', [spaceId]);
                return result;
            })
            .immediate();
    }

    private prefix(spaceId: string): string {
        return (this.db.query('SELECT prefix FROM task_spaces WHERE spaceId=?').get(spaceId) as { prefix: string })
            .prefix;
    }

    private statuses(spaceId: string): BackendTaskStatus[] {
        return this.db
            .query('SELECT id, name, category FROM task_statuses WHERE spaceId=? ORDER BY position')
            .all(spaceId) as BackendTaskStatus[];
    }

    private labels(spaceId: string): BackendTaskLabel[] {
        return this.db
            .query('SELECT id, name, color FROM task_labels WHERE spaceId=? ORDER BY name')
            .all(spaceId) as BackendTaskLabel[];
    }

    private status(spaceId: string, value: unknown): BackendTaskStatus {
        const wanted = text(value, 'A status', 200).trim().toLowerCase();
        const statuses = this.statuses(spaceId);
        const found =
            statuses.find(status => status.id === value) ??
            statuses.find(status => status.name.toLowerCase() === wanted) ??
            statuses.find(status => status.category === wanted);
        if (!found) throw invalid(`Unknown status. Statuses: ${statuses.map(status => status.name).join(', ')}`);
        return found;
    }

    private row(spaceId: string, reference: unknown): TaskRow {
        const ref = text(reference, 'A task', 200).trim();
        const match = /^(.+)-(\d+)$/.exec(ref);
        const row = (this.db.query('SELECT * FROM tasks WHERE spaceId=? AND id=?').get(spaceId, ref) ??
            (match && match[1].toUpperCase() === this.prefix(spaceId)
                ? this.db.query('SELECT * FROM tasks WHERE spaceId=? AND number=?').get(spaceId, Number(match[2]))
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

    private task(row: TaskRow): BackendTask {
        const ids = (sql: string, column: string) =>
            (this.db.query(sql).all(row.id) as Record<string, string>[]).map(item => item[column]);
        const claim = this.db
            .query("SELECT * FROM task_claims WHERE taskId=? AND state IN ('pending','accepted')")
            .get(row.id) as ClaimRow | null;
        return {
            id: row.id,
            backendId: this.store.backendId,
            spaceId: row.spaceId,
            number: row.number,
            key: `${this.prefix(row.spaceId)}-${row.number}`,
            title: row.title,
            description: row.description,
            statusId: row.statusId,
            parentId: row.parentId,
            dependsOn: ids('SELECT dependsOnId FROM task_deps WHERE taskId=? ORDER BY rowid', 'dependsOnId'),
            labelIds: ids('SELECT labelId FROM task_label_links WHERE taskId=? ORDER BY position', 'labelId'),
            references: this.db
                .query('SELECT folderId, path FROM task_references WHERE taskId=? ORDER BY position')
                .all(row.id) as BackendTaskReference[],
            priority: row.priority ?? undefined,
            estimate: row.estimate ?? undefined,
            assigneeUserId:
                (
                    this.db.query('SELECT memberId FROM task_ai_assignees WHERE taskId=?').get(row.id) as {
                        memberId: string;
                    } | null
                )?.memberId ?? row.assigneeUserId,
            createdBy: JSON.parse(row.createdBy),
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
            closedAt: row.closedAt,
            archivedAt: this.archivedAt(row.id),
            revision: row.revision,
            claim: claim ? this.claimOf(claim, row.spaceId) : null,
            locations: (
                this.db.query('SELECT * FROM task_locations WHERE taskId=? ORDER BY rowid').all(row.id) as (Omit<
                    BackendTaskLocation,
                    'backendId' | 'spaceId'
                > & { runId: string | null; prUrl: string | null })[]
            ).map(location => ({
                id: location.id,
                taskId: location.taskId,
                backendId: this.store.backendId,
                spaceId: row.spaceId,
                machineId: location.machineId,
                chatId: location.chatId,
                ...(location.runId && { runId: location.runId }),
                path: location.path,
                ...(location.prUrl && { prUrl: location.prUrl }),
            })),
        };
    }

    private archivedAt(taskId: string): number | null {
        return (
            (
                this.db.query('SELECT archivedAt FROM task_archive WHERE taskId=?').get(taskId) as {
                    archivedAt: number;
                } | null
            )?.archivedAt ?? null
        );
    }

    private currentAssignee(row: TaskRow): string | null {
        return (
            (
                this.db.query('SELECT memberId FROM task_ai_assignees WHERE taskId=?').get(row.id) as {
                    memberId: string;
                } | null
            )?.memberId ?? row.assigneeUserId
        );
    }

    private assignee(space: BackendSpace, userId: unknown): string | null {
        if (userId === null) return null;
        if (
            typeof userId !== 'string' ||
            (!this.store.access.canUseSpace(space.id, userId) &&
                !this.db
                    .query('SELECT 1 FROM space_ai_members WHERE spaceId=? AND id=? AND archived=0')
                    .get(space.id, userId))
        )
            throw invalid('The assignee must be an active member of this Space');
        return userId;
    }

    private dependencies(spaceId: string, taskId: string, references: unknown): string[] {
        const ids = [...new Set(list(references, 'dependsOn').map(reference => this.row(spaceId, reference).id))];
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
                        this.db.query('SELECT dependsOnId FROM task_deps WHERE taskId=?').all(current) as {
                            dependsOnId: string;
                        }[]
                    ).map(item => item.dependsOnId)
                );
            }
        }
        return ids;
    }

    private parent(spaceId: string, taskId: string, reference: unknown): string | null {
        if (reference === null) return null;
        const parent = this.row(spaceId, reference);
        const parentOf = (id: string) =>
            (this.db.query('SELECT parentId FROM tasks WHERE id=?').get(id) as { parentId: string | null } | null)
                ?.parentId ?? null;
        let depth = 1;
        for (let current: string | null = parent.id; current; current = parentOf(current), depth++)
            if (current === taskId) throw invalid('A task cannot be inside itself');
        const height = (id: string): number =>
            Math.max(
                0,
                ...(this.db.query('SELECT id FROM tasks WHERE parentId=?').all(id) as { id: string }[]).map(
                    child => 1 + height(child.id)
                )
            );
        if (depth + height(taskId) > MAX_TASK_DEPTH) throw invalid(`A tree has at most ${MAX_TASK_DEPTH} levels`);
        if (this.archivedAt(parent.id) !== null && this.archivedAt(taskId) === null)
            throw invalid('The parent is archived: restore it before putting tasks inside it');
        return parent.id;
    }

    private labelIds(spaceId: string, names: unknown): string[] {
        return [
            ...new Set(
                list(names, 'labels').map(value => {
                    const name = text(value, 'A label', 60).trim();
                    if (!name) throw invalid('A label needs a name');
                    const existing = this.db
                        .query('SELECT id FROM task_labels WHERE spaceId=? AND name=?')
                        .get(spaceId, name) as { id: string } | null;
                    if (existing) return existing.id;
                    const id = newId('lbl');
                    this.db.run('INSERT INTO task_labels VALUES (?,?,?,?)', [id, spaceId, name, TASK_LABEL_COLORS[0]]);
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
    private apply(space: BackendSpace, row: TaskRow, input: BackendTaskInput, now: number): void {
        if (input.title !== undefined) {
            row.title = text(input.title, 'The title', MAX_TITLE).trim();
            if (!row.title) throw invalid('The task title cannot be empty');
        }
        if (input.description !== undefined) row.description = text(input.description, 'The description', MAX_TEXT);
        if (input.status !== undefined) {
            const status = this.status(space.id, input.status);
            if (status.id !== row.statusId) {
                row.statusId = status.id;
                row.closedAt = isClosedCategory(status.category) ? now : null;
            }
        }
        if (input.parent !== undefined) row.parentId = this.parent(space.id, row.id, input.parent);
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
            input.assigneeUserId !== undefined && input.assigneeUserId !== this.currentAssignee(row);
        if (assigneeChanged) {
            const id = this.assignee(space, input.assigneeUserId);
            aiAssignee =
                id && this.db.query('SELECT 1 FROM space_ai_members WHERE spaceId=? AND id=?').get(space.id, id)
                    ? id
                    : null;
            row.assigneeUserId = aiAssignee ? null : id;
        }
        this.db.run(
            `INSERT INTO tasks (id, spaceId, number, title, description, statusId, parentId, assigneeUserId, createdBy, createdAt, updatedAt, closedAt, revision, priority, estimate) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,
            description=excluded.description, statusId=excluded.statusId, parentId=excluded.parentId,
            priority=excluded.priority, estimate=excluded.estimate, assigneeUserId=excluded.assigneeUserId, updatedAt=excluded.updatedAt, closedAt=excluded.closedAt, revision=excluded.revision`,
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
            this.db.run('DELETE FROM task_ai_assignees WHERE taskId=?', [row.id]);
            if (aiAssignee) this.db.run('INSERT INTO task_ai_assignees VALUES (?,?,?)', [row.id, space.id, aiAssignee]);
        }
        if (input.dependsOn !== undefined) {
            const ids = this.dependencies(space.id, row.id, input.dependsOn);
            this.db.run('DELETE FROM task_deps WHERE taskId=?', [row.id]);
            for (const id of ids) this.db.run('INSERT INTO task_deps VALUES (?,?)', [row.id, id]);
        }
        if (input.labels !== undefined) {
            const ids = this.labelIds(space.id, input.labels);
            this.db.run('DELETE FROM task_label_links WHERE taskId=?', [row.id]);
            ids.forEach((id, position) =>
                this.db.run('INSERT INTO task_label_links VALUES (?,?,?)', [row.id, id, position])
            );
        }
        if (input.references !== undefined) {
            const references = this.references(input.references);
            this.db.run('DELETE FROM task_references WHERE taskId=?', [row.id]);
            references.forEach((reference, position) =>
                this.db.run('INSERT INTO task_references VALUES (?,?,?,?)', [
                    row.id,
                    position,
                    reference.folderId,
                    reference.path,
                ])
            );
        }
    }

    spaces(principal: BackendPrincipal): BackendSpace[] {
        return this.store.spaces(principal);
    }

    aiMembers(principal: BackendPrincipal, spaceId: string): AiMember[] {
        this.actorOf(principal, spaceId);
        return (
            this.db
                .query(
                    'SELECT id,name,role,instructions,archived FROM space_ai_members WHERE spaceId=? ORDER BY name,id'
                )
                .all(spaceId) as (Omit<AiMember, 'archived'> & { archived: number })[]
        ).map(({ archived, ...member }) => ({ ...member, ...(archived !== 0 && { archived: true }) }));
    }

    /** Shared AI profiles are managed by the Organization's administrators; members read and assign them. */
    saveAiMember(principal: BackendPrincipal, spaceId: string, input: unknown): AiMember {
        const { space } = this.actorOf(principal, spaceId);
        if (principal.kind !== 'client' || !this.store.access.isAdmin(space.teamId, principal.userId))
            throw new BackendError('forbidden', 'Only an Organization administrator manages AI members');
        const parsed = aiMemberSchema.safeParse(input);
        if (!parsed.success) throw invalid('Invalid AI member profile');
        const member = parsed.data;
        return this.write(spaceId, () => {
            this.db.run(
                'INSERT INTO space_ai_members VALUES (?,?,?,?,?,?) ON CONFLICT(spaceId,id) DO UPDATE SET name=excluded.name,role=excluded.role,instructions=excluded.instructions,archived=excluded.archived',
                [spaceId, member.id, member.name, member.role, member.instructions, member.archived ? 1 : 0]
            );
            return member;
        });
    }

    assignees(principal: BackendPrincipal, spaceId: string): TaskAssignee[] {
        const { space } = this.actorOf(principal, spaceId);
        // Only people who reach this very Space are listed and eligible.
        const humans: TaskAssignee[] = this.store.access.usersOf(space);
        return [
            ...humans,
            ...this.aiMembers(principal, spaceId).map(({ id, name, archived }) => ({
                id,
                name,
                kind: 'ai' as const,
                ...(archived && { archived }),
            })),
        ];
    }

    revision(principal: BackendPrincipal, spaceId: string): { revision: number } {
        this.actorOf(principal, spaceId);
        return this.db.query('SELECT revision FROM task_spaces WHERE spaceId=?').get(spaceId) as { revision: number };
    }

    board(principal: BackendPrincipal, spaceId: string): BackendTaskBoard {
        const { space } = this.actorOf(principal, spaceId);
        return this.db
            .transaction(() => ({
                space,
                prefix: this.prefix(spaceId),
                revision: (
                    this.db.query('SELECT revision FROM task_spaces WHERE spaceId=?').get(spaceId) as {
                        revision: number;
                    }
                ).revision,
                statuses: this.statuses(spaceId),
                labels: this.labels(spaceId),
                tasks: (
                    this.db
                        .query(
                            'SELECT * FROM tasks WHERE spaceId=? AND id NOT IN (SELECT taskId FROM task_archive) ORDER BY number'
                        )
                        .all(spaceId) as TaskRow[]
                ).map(row => this.task(row)),
            }))
            .deferred();
    }

    create(
        principal: BackendPrincipal,
        spaceId: string,
        input: BackendTaskInput & { title: string },
        execution?: BackendExecution
    ): BackendTask {
        const { space, actor } = this.actorOf(principal, spaceId, execution);
        if (input?.title === undefined) throw invalid('A task needs a title');
        return this.write(spaceId, () => {
            const { nextNumber } = this.db
                .query(
                    'UPDATE task_spaces SET nextNumber=nextNumber+1 WHERE spaceId=? RETURNING nextNumber-1 AS nextNumber'
                )
                .get(spaceId) as { nextNumber: number };
            const now = Date.now();
            const row: TaskRow = {
                id: newId('tsk'),
                spaceId,
                number: nextNumber,
                title: '',
                description: '',
                statusId: this.status(spaceId, 'todo').id,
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
            this.apply(space, row, input, now);
            if (this.store.journalActivity) this.recordActivity(row, now, { status: this.category(row.statusId) });
            return this.task(this.row(spaceId, row.id));
        });
    }

    detail(principal: BackendPrincipal, spaceId: string, reference: string): BackendTaskDetail {
        this.actorOf(principal, spaceId);
        return this.db
            .transaction(() => {
                const row = this.row(spaceId, reference);
                const ids = (sql: string) => (this.db.query(sql).all(row.id) as { id: string }[]).map(item => item.id);
                return {
                    task: this.task(row),
                    comments: (
                        this.db
                            .query(
                                'SELECT task_comments.*, task_comment_edits.editedAt FROM task_comments LEFT JOIN task_comment_edits ON task_comment_edits.commentId=task_comments.id WHERE taskId=? ORDER BY createdAt, task_comments.rowid'
                            )
                            .all(row.id) as (Omit<BackendTaskComment, 'author' | 'editedAt'> & {
                            author: string;
                            editedAt: number | null;
                        })[]
                    ).map(({ editedAt, ...comment }) => ({
                        ...comment,
                        author: JSON.parse(comment.author),
                        ...(editedAt !== null && { editedAt }),
                    })),
                    attachments: this.taskAttachments(row.id),
                    children: ids('SELECT id FROM tasks WHERE parentId=? ORDER BY number'),
                    dependents: ids('SELECT taskId AS id FROM task_deps WHERE dependsOnId=? ORDER BY rowid'),
                };
            })
            .deferred();
    }

    /** With `expectedRevision`, the update is a compare-and-set: a concurrent change makes it fail with `conflict`. */
    update(
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        input: BackendTaskInput & { expectedRevision?: number },
        execution?: BackendExecution
    ): BackendTask {
        const { space } = this.actorOf(principal, spaceId, execution);
        if (!input || typeof input !== 'object') throw invalid('Expected task fields');
        return this.write(spaceId, () => {
            const row = this.row(spaceId, reference);
            if (input.expectedRevision !== undefined && input.expectedRevision !== row.revision)
                throw new BackendError('conflict', `Task changed since revision ${input.expectedRevision}`);
            const previousStatusId = row.statusId;
            const now = Date.now();
            row.revision += 1;
            this.apply(space, row, input, now);
            if (this.store.journalActivity && previousStatusId !== row.statusId) {
                const from = this.category(previousStatusId);
                const to = this.category(row.statusId);
                if (from !== to) this.recordActivity(row, now, { from, to });
            }
            return this.task(this.row(spaceId, row.id));
        });
    }

    comment(
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        body: unknown,
        execution?: BackendExecution
    ): BackendTaskComment {
        const { actor } = this.actorOf(principal, spaceId, execution);
        const value = text(body, 'The comment', MAX_TEXT);
        if (!value.trim()) throw invalid('The comment is empty');
        return this.write(spaceId, () => {
            const row = this.row(spaceId, reference);
            const comment = { id: newId('tcm'), taskId: row.id, author: actor, body: value, createdAt: Date.now() };
            this.db.run('INSERT INTO task_comments VALUES (?,?,?,?,?)', [
                comment.id,
                row.id,
                JSON.stringify(actor),
                value,
                comment.createdAt,
            ]);
            return comment;
        });
    }

    private requireWorker(principal: BackendPrincipal, spaceId: string, execution: BackendExecution = {}) {
        const access = this.actorOf(principal, spaceId, execution);
        if (!access.machine) throw new BackendError('forbidden', 'Only a worker machine acts for an execution');
        if (!execution.chatId) throw invalid('The worker names its chat in x-clowdy-chat');
        return { ...access, machine: access.machine, chatId: execution.chatId };
    }

    /**
     * Records durable intent to execute the task on this machine and chat. One live claim per task: the partial unique index makes a
     * concurrent second claim fail even across processes. The same execution claiming again gets its claim back.
     */
    claim(
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        execution: BackendExecution
    ): BackendTaskClaim {
        const { machine, chatId, actor } = this.requireWorker(principal, spaceId, execution);
        // A claim names an execution that exists: a chat of this Space registered in `machine_chats`.
        const known = this.db
            .query('SELECT 1 FROM machine_chats WHERE id=? AND spaceId=? AND machineId=?')
            .get(chatId, spaceId, machine.id);
        if (!known)
            throw new BackendError('forbidden', 'The claim must name a chat of this Space that runs on this machine');
        return this.write(spaceId, () =>
            this.insertClaim(this.startable(spaceId, reference), spaceId, machine.id, chatId, execution.runId, actor)
        );
    }

    /** A task that work may start on: an open one. A done or canceled task is a `conflict`. */
    startable(spaceId: string, reference: string): TaskRow & { key: string } {
        const row = this.row(spaceId, reference);
        const category = (
            this.db.query('SELECT category FROM task_statuses WHERE id=?').get(row.statusId) as { category: string }
        ).category;
        if (category === 'done' || category === 'canceled')
            throw new BackendError('conflict', 'The task is closed; reopen it before starting work');
        if (this.archivedAt(row.id) !== null)
            throw new BackendError('conflict', 'The task is archived; restore it before starting work');
        return { ...row, key: `${this.prefix(spaceId)}-${row.number}` };
    }

    /** Statuses and numbering of a Space a member reads; used before a task start outside the task routes. */
    prepare(principal: BackendPrincipal, spaceId: string): void {
        this.actorOf(principal, spaceId);
    }

    /** Inside a write: a pending claim of exactly this execution, or `conflict` while another execution holds the task. */
    insertClaim(
        row: TaskRow,
        spaceId: string,
        machineId: string,
        chatId: string,
        runId: string | undefined,
        actor: BackendActor
    ): BackendTaskClaim {
        const live = this.db
            .query("SELECT * FROM task_claims WHERE taskId=? AND state IN ('pending','accepted')")
            .get(row.id) as ClaimRow | null;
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
        this.db.run('INSERT INTO task_claims VALUES (?,?,?,?,?,?,?,?,?,?)', [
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
        ]);
        return this.claimOf(claim, spaceId);
    }

    settleClaim(
        principal: BackendPrincipal,
        spaceId: string,
        claimId: string,
        state: unknown,
        reason: unknown,
        execution?: BackendExecution
    ): BackendTaskClaim {
        const { machine } = this.requireWorker(principal, spaceId, execution);
        if (state !== 'accepted' && state !== 'failed' && state !== 'released')
            throw invalid('A claim becomes accepted, failed or released');
        const why = reason === undefined ? null : text(reason, 'The reason', 2000).trim() || null;
        if (state === 'failed' && !why) throw invalid('A failed claim needs its reason');
        return this.write(
            spaceId,
            () => {
                const claim = this.db
                    .query(
                        'SELECT task_claims.* FROM task_claims JOIN tasks ON tasks.id=task_claims.taskId WHERE task_claims.id=? AND tasks.spaceId=?'
                    )
                    .get(claimId, spaceId) as ClaimRow | null;
                if (!claim || claim.machineId !== machine.id) throw new BackendError('not_found', 'Claim not found');
                if (claim.state === state) return this.claimOf(claim, spaceId);
                if (claim.state === 'failed' || claim.state === 'released')
                    throw new BackendError('conflict', `The claim is already ${claim.state}`);
                if (state === 'accepted') this.startable(spaceId, claim.taskId);
                const now = Date.now();
                this.db.run('UPDATE task_claims SET state=?, reason=?, updatedAt=? WHERE id=?', [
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

    addLocation(
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        input: { path?: unknown; prUrl?: unknown },
        execution: BackendExecution
    ): BackendTaskLocation {
        const { machine, chatId } = this.requireWorker(principal, spaceId, execution);
        const path = this.checkoutPath(input?.path);
        const prUrl = input.prUrl === undefined ? undefined : this.pullRequest(input.prUrl);
        return this.write(spaceId, () => {
            const row = this.row(spaceId, reference);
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
            this.db.run('INSERT INTO task_locations VALUES (?,?,?,?,?,?,?)', [
                location.id,
                row.id,
                machine.id,
                chatId,
                execution.runId ?? null,
                path,
                prUrl ?? null,
            ]);
            return location;
        });
    }

    /** A member removes any place of the Space's task; a worker only the places on its own machine. */
    removeLocation(principal: BackendPrincipal, spaceId: string, reference: string, locationId: string): void {
        const { machine } = this.actorOf(principal, spaceId);
        this.write(spaceId, () => {
            const row = this.row(spaceId, reference);
            const removed = this.db.run(
                `DELETE FROM task_locations WHERE id=? AND taskId=?${machine ? ' AND machineId=?' : ''}`,
                machine ? [locationId, row.id, machine.id] : [locationId, row.id]
            );
            if (removed.changes === 0) throw new BackendError('not_found', 'Location not found');
        });
    }

    /** A member's client; workers do not archive, delete or curate labels. */
    private requireMember(principal: BackendPrincipal, spaceId: string) {
        const access = this.actorOf(principal, spaceId);
        if (access.machine || principal.kind !== 'client')
            throw new BackendError('forbidden', 'Only a member can do this');
        return { ...access, userId: principal.userId };
    }

    private children(taskId: string): TaskRow[] {
        return this.db.query('SELECT * FROM tasks WHERE parentId=? ORDER BY number').all(taskId) as TaskRow[];
    }

    private live(taskId: string): boolean {
        return !!this.db
            .query("SELECT 1 FROM task_claims WHERE taskId=? AND state IN ('pending','accepted')")
            .get(taskId);
    }

    private category(statusId: string): BackendTaskStatusCategory {
        return this.db
            .query<{ category: BackendTaskStatusCategory }, [string]>('SELECT category FROM task_statuses WHERE id=?')
            .get(statusId)!.category;
    }

    private recordActivity(
        task: TaskRow,
        at: number,
        data: { status: BackendTaskStatusCategory } | { from: BackendTaskStatusCategory; to: BackendTaskStatusCategory }
    ): void {
        // These are Space-level facts. A task can reference several folders, machines and chats.
        this.db.run('INSERT INTO activity_events (at, kind, project_id, task_id, data) VALUES (?,?,?,?,?)', [
            at,
            'status' in data ? 'task.created' : 'task.transition',
            task.spaceId,
            task.id,
            JSON.stringify(data),
        ]);
    }

    /**
     * Archives the task with every task inside it that is not archived yet, all with one `archivedAt`, so a restore brings back exactly
     * this batch. A live claim on any of them refuses it (`conflict`), except one held by the calling worker's own chat, which is
     * released; an open task refuses it (`invalid`) unless `cancel` moves it to Canceled in the same write. Members and granted workers
     * archive; archiving an archived task changes nothing.
     */
    archive(
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        cancel = false,
        execution: BackendExecution = {}
    ): { task: BackendTask; archived: string[]; canceled: string[] } {
        const { machine } = this.actorOf(principal, spaceId, execution);
        // The worker's own chat may archive the task it works on: its claim is released with the archive.
        const own = (taskId: string) =>
            !!machine &&
            !!execution.chatId &&
            !!this.db
                .query(
                    "SELECT 1 FROM task_claims WHERE taskId=? AND state IN ('pending','accepted') AND machineId=? AND chatId=?"
                )
                .get(taskId, machine.id, execution.chatId);
        return this.write(spaceId, () => {
            const root = this.row(spaceId, reference);
            if (this.archivedAt(root.id) !== null) return { task: this.task(root), archived: [], canceled: [] };
            const batch = [root];
            for (const member of batch)
                batch.push(...this.children(member.id).filter(child => this.archivedAt(child.id) === null));
            const key = (row: TaskRow) => `${this.prefix(spaceId)}-${row.number}`;
            const claimed = batch.find(member => this.live(member.id) && !own(member.id));
            if (claimed)
                throw new BackendError('conflict', `Task ${key(claimed)} is claimed by a chat: release it first`);
            const open = batch
                .map(member => ({ member, category: this.category(member.statusId) }))
                .filter(({ category }) => !isClosedCategory(category));
            if (open.length > 0 && !cancel) {
                const keys = open.slice(0, 5).map(({ member }) => key(member));
                throw invalid(`${keys.join(', ')} not closed: close them first, or archive with cancel`);
            }
            const now = Date.now();
            const latest = (
                this.db
                    .query(
                        'SELECT COALESCE(MAX(archivedAt), 0) AS latest FROM task_archive JOIN tasks ON tasks.id=task_archive.taskId WHERE tasks.spaceId=?'
                    )
                    .get(spaceId) as { latest: number }
            ).latest;
            const archivedAt = Math.max(now, latest + 1);
            const canceled = this.status(spaceId, 'canceled');
            for (const { member, category } of open) {
                this.db.run('UPDATE tasks SET statusId=?, closedAt=? WHERE id=?', [canceled.id, now, member.id]);
                if (this.store.journalActivity && category !== canceled.category)
                    this.recordActivity(member, now, { from: category, to: canceled.category });
            }
            for (const member of batch) {
                this.db.run('UPDATE tasks SET updatedAt=?, revision=revision+1 WHERE id=?', [now, member.id]);
                this.db.run('INSERT INTO task_archive VALUES (?,?)', [member.id, archivedAt]);
                this.db.run(
                    "UPDATE task_claims SET state='released', reason='Archived', updatedAt=? WHERE taskId=? AND state IN ('pending','accepted')",
                    [now, member.id]
                );
            }
            return {
                task: this.task(this.row(spaceId, root.id)),
                archived: batch.map(member => member.id),
                canceled: open.map(({ member }) => member.id),
            };
        });
    }

    /**
     * Restores the task with the tasks below it archived in the same batch. Refused while its parent is archived: the parent comes back
     * first. Restoring a task on the board changes nothing.
     */
    unarchive(
        principal: BackendPrincipal,
        spaceId: string,
        reference: string
    ): { task: BackendTask; restored: string[] } {
        this.actorOf(principal, spaceId);
        return this.write(spaceId, () => {
            const root = this.row(spaceId, reference);
            const archivedAt = this.archivedAt(root.id);
            if (archivedAt === null) return { task: this.task(root), restored: [] };
            if (root.parentId && this.archivedAt(root.parentId) !== null)
                throw invalid('The task is inside an archived task: restore that one first');
            const batch = [root];
            for (const member of batch)
                batch.push(...this.children(member.id).filter(child => this.archivedAt(child.id) === archivedAt));
            const now = Date.now();
            for (const member of batch) {
                this.db.run('DELETE FROM task_archive WHERE taskId=?', [member.id]);
                this.db.run('UPDATE tasks SET updatedAt=?, revision=revision+1 WHERE id=?', [now, member.id]);
            }
            return { task: this.task(this.row(spaceId, root.id)), restored: batch.map(member => member.id) };
        });
    }

    /** Archived tasks of the Space, the latest batch first and by number within one, `limit` at a time after the cursor `<archivedAt>.<number>`. */
    archived(
        principal: BackendPrincipal,
        spaceId: string,
        query: { limit?: string | null; after?: string | null }
    ): { tasks: BackendTask[]; nextCursor: string | null } {
        this.actorOf(principal, spaceId);
        const limit = query.limit ? Number(query.limit) : 25;
        if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST) throw invalid(`limit is 1 to ${MAX_LIST}`);
        const after = query.after ? /^(\d+)\.(\d+)$/.exec(query.after) : null;
        if (query.after && !after) throw invalid('Pass the nextCursor of the previous page unchanged');
        const rows = this.db
            .query(
                `SELECT tasks.*, task_archive.archivedAt AS archivedAtSort FROM tasks JOIN task_archive ON task_archive.taskId=tasks.id
                WHERE tasks.spaceId=? ${after ? 'AND (archivedAtSort < ? OR (archivedAtSort = ? AND tasks.number > ?))' : ''}
                ORDER BY archivedAtSort DESC, tasks.number ASC LIMIT ?`
            )
            .all(
                ...(after
                    ? [spaceId, Number(after[1]), Number(after[1]), Number(after[2]), limit + 1]
                    : [spaceId, limit + 1])
            ) as (TaskRow & { archivedAtSort: number })[];
        const page = rows.slice(0, limit);
        const last = page.at(-1);
        return {
            tasks: page.map(({ archivedAtSort: _, ...row }) => this.task(row)),
            nextCursor: rows.length > limit && last ? `${last.archivedAtSort}.${last.number}` : null,
        };
    }

    /**
     * Deletes the task for good: tasks that depended on it lose that dependency, the tasks inside it move to its parent, and its
     * comments, labels, references, locations, claims and chat links go with it. A live claim refuses it (`conflict`).
     */
    remove(principal: BackendPrincipal, spaceId: string, reference: string): { taskId: string } {
        this.requireMember(principal, spaceId);
        let attachmentIds: string[] = [];
        const removed = this.write(spaceId, () => {
            const row = this.row(spaceId, reference);
            if (this.live(row.id))
                throw new BackendError('conflict', 'The task is claimed by a chat: release it first');
            attachmentIds = (
                this.db.query('SELECT id FROM task_attachments WHERE taskId=?').all(row.id) as { id: string }[]
            ).map(item => item.id);
            const now = Date.now();
            this.db.run(
                'UPDATE tasks SET updatedAt=?, revision=revision+1 WHERE id IN (SELECT taskId FROM task_deps WHERE dependsOnId=?)',
                [now, row.id]
            );
            this.db.run('UPDATE tasks SET parentId=?, updatedAt=?, revision=revision+1 WHERE parentId=?', [
                row.parentId,
                now,
                row.id,
            ]);
            this.db.run('DELETE FROM task_deps WHERE taskId=? OR dependsOnId=?', [row.id, row.id]);
            this.db.run(
                'DELETE FROM task_comment_edits WHERE commentId IN (SELECT id FROM task_comments WHERE taskId=?)',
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
                this.db.run(`DELETE FROM ${table} WHERE taskId=?`, [row.id]);
            this.db.run('DELETE FROM tasks WHERE id=?', [row.id]);
            return { taskId: row.id };
        });
        for (const attachmentId of attachmentIds) {
            rmSync(join(this.attachmentsDir, attachmentId), { recursive: true, force: true });
        }
        return removed;
    }

    uploadAttachment(
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        input: { name?: string | null; mediaType?: string | null; bytes: Uint8Array; createdAt?: number },
        execution?: BackendExecution
    ): BackendTaskAttachment {
        const { actor } = this.actorOf(principal, spaceId, execution);
        if (input.bytes.byteLength > MAX_ATTACHMENT_BYTES) {
            throw new BackendError('too_large', 'The file exceeds the attachment size limit');
        }
        const taskRow = this.row(spaceId, reference);
        const existingCount = (
            this.db
                .query('SELECT COUNT(*) AS n FROM task_attachments WHERE taskId=? AND detachedAt IS NULL')
                .get(taskRow.id) as { n: number }
        ).n;
        if (existingCount >= MAX_TASK_ATTACHMENTS) {
            throw invalid(`A task may hold at most ${MAX_TASK_ATTACHMENTS} files`);
        }
        const name = safeFileName(input.name || 'file');
        const mediaType = mediaTypeOf(input.mediaType ?? null, name);
        const id = newId('att');
        const dir = join(this.attachmentsDir, id);
        const filePath = join(dir, name);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(filePath, input.bytes, { mode: 0o600 });
        try {
            return this.write(spaceId, () => {
                const current = this.row(spaceId, taskRow.id);
                const count = (
                    this.db
                        .query('SELECT COUNT(*) AS n FROM task_attachments WHERE taskId=? AND detachedAt IS NULL')
                        .get(current.id) as { n: number }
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
                this.db.run('INSERT INTO task_attachments VALUES (?,?,?,?,?,?,?,NULL)', [
                    attachment.id,
                    attachment.taskId,
                    attachment.name,
                    attachment.mediaType,
                    attachment.size,
                    attachment.createdAt,
                    JSON.stringify(actor),
                ]);
                this.db.run('UPDATE tasks SET updatedAt=?, revision=revision+1 WHERE id=?', [Date.now(), current.id]);
                return attachment;
            });
        } catch (error) {
            rmSync(dir, { recursive: true, force: true });
            throw error;
        }
    }

    readAttachment(
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        attachmentId: string
    ): { record: BackendTaskAttachment; filePath: string } {
        this.actorOf(principal, spaceId);
        const taskRow = this.row(spaceId, reference);
        const row = this.db
            .query(
                'SELECT id, taskId, name, mediaType, size, createdAt, createdBy FROM task_attachments WHERE id=? AND taskId=? AND detachedAt IS NULL'
            )
            .get(attachmentId, taskRow.id) as (Omit<BackendTaskAttachment, 'createdBy'> & { createdBy: string }) | null;
        if (!row) throw new BackendError('not_found', 'Attachment not found');
        const filePath = this.attachmentFilePath(row.id, row.name);
        if (!existsSync(filePath)) throw new BackendError('not_found', 'Attachment file is missing');
        return {
            record: { ...row, createdBy: JSON.parse(row.createdBy) as BackendActor },
            filePath,
        };
    }

    attachAttachment(
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        attachmentId: string,
        execution?: BackendExecution
    ): BackendTaskAttachment {
        this.actorOf(principal, spaceId, execution);
        return this.write(spaceId, () => {
            const taskRow = this.row(spaceId, reference);
            const row = this.db
                .query(
                    'SELECT id, taskId, name, mediaType, size, createdAt, createdBy, detachedAt FROM task_attachments WHERE id=? AND taskId=?'
                )
                .get(attachmentId, taskRow.id) as
                | (Omit<BackendTaskAttachment, 'createdBy'> & { createdBy: string; detachedAt: number | null })
                | null;
            if (!row || !existsSync(this.attachmentFilePath(row.id, row.name)))
                throw new BackendError('not_found', 'Attachment not found');
            if (row.detachedAt !== null) {
                const count = (
                    this.db
                        .query('SELECT COUNT(*) AS n FROM task_attachments WHERE taskId=? AND detachedAt IS NULL')
                        .get(taskRow.id) as { n: number }
                ).n;
                if (count >= MAX_TASK_ATTACHMENTS) {
                    throw invalid(`A task may hold at most ${MAX_TASK_ATTACHMENTS} files`);
                }
                this.db.run('UPDATE task_attachments SET detachedAt=NULL WHERE id=?', [row.id]);
                this.db.run('UPDATE tasks SET updatedAt=?, revision=revision+1 WHERE id=?', [Date.now(), taskRow.id]);
            }
            const { detachedAt: _, ...record } = row;
            return { ...record, createdBy: JSON.parse(record.createdBy) as BackendActor };
        });
    }

    detachAttachment(
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        attachmentId: string,
        execution?: BackendExecution
    ): { attachmentId: string } {
        this.actorOf(principal, spaceId, execution);
        return this.write(spaceId, () => {
            const taskRow = this.row(spaceId, reference);
            const changed = this.db.run(
                'UPDATE task_attachments SET detachedAt=? WHERE id=? AND taskId=? AND detachedAt IS NULL',
                [Date.now(), attachmentId, taskRow.id]
            ).changes;
            if (changed === 0) throw new BackendError('not_found', 'Attachment not found');
            this.db.run('UPDATE tasks SET updatedAt=?, revision=revision+1 WHERE id=?', [Date.now(), taskRow.id]);
            return { attachmentId };
        });
    }

    /** Whether `actor` wrote what `author` names: the same member, or an agent on the same machine. */
    private authored(author: BackendActor, actor: BackendActor): boolean {
        return author.kind === 'user'
            ? actor.kind === 'user' && actor.userId === author.userId
            : actor.kind === 'agent' && actor.machineId === author.machineId;
    }

    private commentRow(spaceId: string, reference: string, commentId: string) {
        const task = this.row(spaceId, reference);
        const { editedAt, ...row } = (this.db
            .query(
                'SELECT task_comments.*, task_comment_edits.editedAt FROM task_comments LEFT JOIN task_comment_edits ON task_comment_edits.commentId=task_comments.id WHERE task_comments.id=? AND taskId=?'
            )
            .get(commentId, task.id) ?? {}) as Partial<Omit<BackendTaskComment, 'author'> & { author: string }> & {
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
    editComment(
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        commentId: string,
        body: unknown,
        execution?: BackendExecution
    ): BackendTaskComment {
        const { actor } = this.actorOf(principal, spaceId, execution);
        const value = text(body, 'The comment', MAX_TEXT);
        if (!value.trim()) throw invalid('The comment is empty');
        return this.write(spaceId, () => {
            const comment = this.commentRow(spaceId, reference, commentId);
            if (!this.authored(comment.author, actor))
                throw new BackendError('forbidden', 'Only the author edits a comment');
            if (comment.body === value) return comment;
            const editedAt = Date.now();
            this.db.run('UPDATE task_comments SET body=? WHERE id=?', [value, comment.id]);
            this.db.run(
                'INSERT INTO task_comment_edits VALUES (?,?) ON CONFLICT(commentId) DO UPDATE SET editedAt=excluded.editedAt',
                [comment.id, editedAt]
            );
            return { ...comment, body: value, editedAt };
        });
    }

    /** The author deletes a comment; a team admin deletes any. */
    deleteComment(
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        commentId: string,
        execution?: BackendExecution
    ): { commentId: string } {
        const { actor, space } = this.actorOf(principal, spaceId, execution);
        return this.write(spaceId, () => {
            const comment = this.commentRow(spaceId, reference, commentId);
            const admin = principal.kind === 'client' && this.store.access.isAdmin(space.teamId, principal.userId);
            if (!admin && !this.authored(comment.author, actor))
                throw new BackendError('forbidden', 'Only the author or a team admin deletes a comment');
            this.db.run('DELETE FROM task_comment_edits WHERE commentId=?', [comment.id]);
            this.db.run('DELETE FROM task_comments WHERE id=?', [comment.id]);
            return { commentId: comment.id };
        });
    }

    private labelFields(spaceId: string, input: { name?: unknown; color?: unknown }, labelId?: string) {
        const fields: { name?: string; color?: string } = {};
        if (input.name !== undefined) {
            fields.name = text(input.name, 'A label', 60).trim();
            if (!fields.name) throw invalid('A label needs a name');
            const clash = this.db
                .query('SELECT id FROM task_labels WHERE spaceId=? AND name=? AND id IS NOT ?')
                .get(spaceId, fields.name, labelId ?? null);
            if (clash) throw invalid(`The Space already has a label named ${fields.name}`);
        }
        if (input.color !== undefined) {
            if (typeof input.color !== 'string' || !TASK_LABEL_COLORS.includes(input.color))
                throw invalid(`A label color is one of ${TASK_LABEL_COLORS.join(', ')}`);
            fields.color = input.color;
        }
        return fields;
    }

    createLabel(
        principal: BackendPrincipal,
        spaceId: string,
        input: { name?: unknown; color?: unknown }
    ): BackendTaskLabel {
        this.requireMember(principal, spaceId);
        return this.write(spaceId, () => {
            const fields = this.labelFields(spaceId, input);
            if (!fields.name) throw invalid('A label needs a name');
            const count = (
                this.db.query('SELECT COUNT(*) AS n FROM task_labels WHERE spaceId=?').get(spaceId) as { n: number }
            ).n;
            const label = {
                id: newId('lbl'),
                name: fields.name,
                color: fields.color ?? TASK_LABEL_COLORS[count % TASK_LABEL_COLORS.length],
            };
            this.db.run('INSERT INTO task_labels VALUES (?,?,?,?)', [label.id, spaceId, label.name, label.color]);
            return label;
        });
    }

    updateLabel(
        principal: BackendPrincipal,
        spaceId: string,
        labelId: string,
        input: { name?: unknown; color?: unknown }
    ): BackendTaskLabel {
        this.requireMember(principal, spaceId);
        return this.write(spaceId, () => {
            const label = this.db
                .query('SELECT id, name, color FROM task_labels WHERE id=? AND spaceId=?')
                .get(labelId, spaceId) as BackendTaskLabel | null;
            if (!label) throw new BackendError('not_found', 'Label not found');
            const next = { ...label, ...this.labelFields(spaceId, input, label.id) };
            this.db.run('UPDATE task_labels SET name=?, color=? WHERE id=?', [next.name, next.color, label.id]);
            return next;
        });
    }

    /** Deletes the label and takes it off every task that carries it. */
    deleteLabel(principal: BackendPrincipal, spaceId: string, labelId: string): { labelId: string } {
        this.requireMember(principal, spaceId);
        return this.write(spaceId, () => {
            if (!this.db.query('SELECT 1 FROM task_labels WHERE id=? AND spaceId=?').get(labelId, spaceId))
                throw new BackendError('not_found', 'Label not found');
            this.db.run(
                'UPDATE tasks SET revision=revision+1, updatedAt=? WHERE id IN (SELECT taskId FROM task_label_links WHERE labelId=?)',
                [Date.now(), labelId]
            );
            this.db.run('DELETE FROM task_label_links WHERE labelId=?', [labelId]);
            this.db.run('DELETE FROM task_labels WHERE id=?', [labelId]);
            return { labelId };
        });
    }

    /** A worker changes the path or pull request of a place on its own machine; `prUrl: null` clears it. */
    updateLocation(
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        locationId: string,
        input: { path?: unknown; prUrl?: unknown },
        execution: BackendExecution
    ): BackendTaskLocation {
        const { machine } = this.requireWorker(principal, spaceId, execution);
        return this.write(spaceId, () => {
            const task = this.row(spaceId, reference);
            const existing = this.db
                .query('SELECT * FROM task_locations WHERE id=? AND taskId=? AND machineId=?')
                .get(locationId, task.id, machine.id) as { path: string; prUrl: string | null } | null;
            if (!existing) throw new BackendError('not_found', 'Location not found');
            const path = input.path === undefined ? existing.path : this.checkoutPath(input.path);
            const prUrl =
                input.prUrl === null
                    ? null
                    : input.prUrl === undefined
                      ? existing.prUrl
                      : this.pullRequest(input.prUrl);
            this.db.run('UPDATE task_locations SET path=?, prUrl=? WHERE id=?', [path, prUrl, locationId]);
            return this.task(task).locations.find(location => location.id === locationId) as BackendTaskLocation;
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
    linkable(spaceId: string, reference: string): TaskRow {
        const row = this.row(spaceId, reference);
        if (this.archivedAt(row.id) !== null) throw invalid('The task is archived: restore it first');
        if (this.category(row.statusId) === 'canceled') throw invalid('The task is canceled: reopen it first');
        return row;
    }

    /** A worker acting for one of its own chats: a chat of this Space registered to this machine. */
    requireOwnChat(principal: BackendPrincipal, spaceId: string, chatId: string): void {
        const { machine } = this.requireWorker(principal, spaceId, { chatId });
        const owned = this.db
            .query('SELECT 1 FROM machine_chats WHERE id=? AND spaceId=? AND machineId=?')
            .get(chatId, spaceId, machine.id);
        if (!owned) throw new BackendError('not_found', 'Chat not found');
    }

    /** Registers or updates a single native chat on a granted machine before claiming or linking tasks. */
    registerMachineChat(
        principal: BackendPrincipal,
        spaceId: string,
        rawChatId: string,
        body: Record<string, unknown>,
        execution: BackendExecution
    ): { id: string; spaceId: string; machineId: string; ownerUserId: string } {
        const chatId = localChatRef(rawChatId);
        const { machine, actor } = this.requireWorker(principal, spaceId, {
            chatId,
            ownerUserId: execution.ownerUserId,
        });
        const ownerUserId = actor.kind === 'agent' ? actor.ownerUserId : machine.ownerUserId;
        const projectId = body.projectId === undefined ? '' : text(body.projectId, 'projectId', 200);
        const runStatus =
            body.runStatus === undefined || body.runStatus === null ? null : localRunStatus(body.runStatus);
        return this.db
            .transaction(() => {
                this.store.assertSpaceWritable(spaceId);
                const existing = this.db
                    .query('SELECT spaceId, machineId FROM machine_chats WHERE id=?')
                    .get(chatId) as { spaceId: string; machineId: string } | null;
                if (existing && (existing.spaceId !== spaceId || existing.machineId !== machine.id)) {
                    throw new BackendError('forbidden', 'Chat belongs to another Space or machine');
                }
                const now = Date.now();
                this.db.run(
                    `INSERT INTO machine_chats (id, spaceId, machineId, projectId, ownerUserId, runStatus, createdAt, updatedAt)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET
                        projectId = CASE WHEN excluded.projectId <> '' THEN excluded.projectId ELSE machine_chats.projectId END,
                        runStatus = COALESCE(excluded.runStatus, machine_chats.runStatus),
                        updatedAt = MAX(machine_chats.updatedAt, excluded.updatedAt)`,
                    [chatId, spaceId, machine.id, projectId, ownerUserId, runStatus, now, now]
                );
                return { id: chatId, spaceId, machineId: machine.id, ownerUserId };
            })
            .immediate();
    }

    /** Applies worker chat-activity metadata updates (no titles, prompts, or transcripts). */
    upsertMachineChats(machineId: string, entries: readonly BackendChatActivityEntry[]): void {
        if (entries.length === 0) return;
        const spaces = new Map<string, string | null>();
        const ownerForSpace = (spaceId: string): string | null => {
            if (spaces.has(spaceId)) return spaces.get(spaceId)!;
            try {
                const { machine } = this.store.spaceFor(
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
        this.db
            .transaction(() => {
                const now = Date.now();
                for (const entry of entries) {
                    if (!entry || typeof entry !== 'object') continue;
                    let chatId: string;
                    try {
                        chatId = localChatRef(entry.id);
                    } catch {
                        continue;
                    }
                    const machineOwner = ownerForSpace(entry.spaceId);
                    if (!machineOwner) continue;
                    if (entry.deleted) {
                        this.db.run('DELETE FROM machine_chats WHERE id=? AND spaceId=? AND machineId=?', [
                            chatId,
                            entry.spaceId,
                            machineId,
                        ]);
                        this.db.run('DELETE FROM task_local_chats WHERE machineId=? AND localChatId=? AND spaceId=?', [
                            machineId,
                            chatId,
                            entry.spaceId,
                        ]);
                        this.db.run(
                            "UPDATE task_claims SET state='released', reason='Chat deleted', updatedAt=? WHERE chatId=? AND machineId=? AND state IN ('pending','accepted')",
                            [now, chatId, machineId]
                        );
                        continue;
                    }
                    let ownerUserId = machineOwner;
                    if (entry.ownerUserId !== undefined) {
                        try {
                            this.assertMachineOwnerAccess(machineId, entry.spaceId, entry.ownerUserId);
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
                    const conflict = this.db
                        .query('SELECT spaceId, machineId FROM machine_chats WHERE id=?')
                        .get(chatId) as { spaceId: string; machineId: string } | null;
                    if (conflict && (conflict.spaceId !== entry.spaceId || conflict.machineId !== machineId)) continue;
                    this.db.run(
                        `INSERT INTO machine_chats (id, spaceId, machineId, projectId, ownerUserId, runStatus, createdAt, updatedAt)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                        ON CONFLICT(id) DO UPDATE SET
                            projectId = CASE WHEN excluded.projectId <> '' THEN excluded.projectId ELSE machine_chats.projectId END,
                            runStatus = excluded.runStatus,
                            updatedAt = MAX(machine_chats.updatedAt, excluded.updatedAt)`,
                        [chatId, entry.spaceId, machineId, projectId, ownerUserId, runStatus, createdAt, updatedAt]
                    );
                }
            })
            .immediate();
    }

    /**
     * The chats of the Space linked to the task or holding its live claim, and which one holds the claim. The caller checked
     * the actor's membership and decides what of each chat the actor may see.
     */
    taskChats(spaceId: string, reference: string): { chatIds: string[]; claimChatId: string | null } {
        const row = this.row(spaceId, reference);
        const claim = this.db
            .query("SELECT chatId FROM task_claims WHERE taskId=? AND state IN ('pending','accepted')")
            .get(row.id) as { chatId: string } | null;
        const chatIds = (
            this.db
                .query(
                    `SELECT id FROM machine_chats WHERE spaceId=?1 AND id IN (
                        SELECT chatId FROM machine_chat_tasks WHERE taskId=?2
                        UNION SELECT chatId FROM task_claims WHERE taskId=?2 AND state IN ('pending','accepted')
                    ) ORDER BY createdAt, id`
                )
                .all(spaceId, row.id) as { id: string }[]
        ).map(chat => chat.id);
        return { chatIds, claimChatId: claim?.chatId ?? null };
    }

    /**
     * A worker records that an ordinary chat of its machine works on the task: the chat named in `x-clowdy-chat`.
     * Metadata only: no title, no transcript. Stored solely in `machine_chats` + `machine_chat_tasks`.
     */
    recordLocalChat(
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        execution: BackendExecution,
        body: Record<string, unknown>
    ): { taskId: string; localChatId: string; runStatus: string | null } {
        const { machine, chatId, actor } = this.requireWorker(principal, spaceId, execution);
        const ownerUserId = actor.kind === 'agent' ? actor.ownerUserId : machine.ownerUserId;
        const localChatId = localChatRef(chatId);
        const runStatus = body.runStatus === undefined ? null : localRunStatus(body.runStatus);
        return this.write(spaceId, () => {
            const row = this.linkable(spaceId, reference);
            const existing = this.db
                .query('SELECT spaceId, machineId FROM machine_chats WHERE id=?')
                .get(localChatId) as { spaceId: string; machineId: string } | null;
            if (existing && (existing.spaceId !== spaceId || existing.machineId !== machine.id)) {
                throw new BackendError('forbidden', 'Chat belongs to another Space or machine');
            }
            const now = Date.now();
            this.db.run(
                `INSERT INTO machine_chats (id, spaceId, machineId, projectId, ownerUserId, runStatus, createdAt, updatedAt)
                VALUES (?, ?, ?, '', ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    runStatus=COALESCE(excluded.runStatus, machine_chats.runStatus),
                    ownerUserId=excluded.ownerUserId,
                    updatedAt=MAX(machine_chats.updatedAt, excluded.updatedAt)`,
                [localChatId, spaceId, machine.id, ownerUserId, runStatus, now, now]
            );
            this.db.run('INSERT OR IGNORE INTO machine_chat_tasks VALUES (?,?)', [localChatId, row.id]);
            const stored = this.db.query('SELECT runStatus FROM machine_chats WHERE id=?').get(localChatId) as {
                runStatus: string | null;
            };
            return { taskId: row.id, localChatId, runStatus: stored.runStatus };
        });
    }

    /** The tasks linked to a chat, archived ones included; the caller checked that the actor reads the chat. */
    chatTasks(spaceId: string, chatId: string): BackendTask[] {
        return (
            this.db
                .query(
                    `SELECT tasks.* FROM tasks WHERE tasks.spaceId=? AND EXISTS (
                        SELECT 1 FROM machine_chat_tasks WHERE machine_chat_tasks.chatId=? AND machine_chat_tasks.taskId=tasks.id
                    ) ORDER BY tasks.number`
                )
                .all(spaceId, chatId) as TaskRow[]
        ).map(row => this.task(row));
    }

    folders(actor: BackendPrincipal, spaceId: string): BackendFolder[] {
        this.actorOf(actor, spaceId);
        return (
            this.db.query('SELECT * FROM space_folders WHERE spaceId=? ORDER BY createdAt, id').all(spaceId) as {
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

    createFolder(actor: BackendPrincipal, spaceId: string, body: Record<string, unknown>): BackendFolder {
        const name = nameOf(body.name as string);
        let gitUrl: string | null = null;
        if (body.gitUrl !== undefined) {
            if (!isRemoteGitUrl(body.gitUrl))
                throw invalid('The Git URL must be an HTTPS or SSH remote without credentials');
            gitUrl = body.gitUrl;
        }
        return this.db
            .transaction(() => {
                const { space } = this.actorOf(actor, spaceId);
                this.store.assertTeamAdmin(actor, space.teamId);
                this.store.assertSpaceWritable(spaceId);
                const row = { id: newId('fld'), spaceId, name, gitUrl };
                this.db.run('INSERT INTO space_folders VALUES (?,?,?,?,?)', [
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
            })
            .immediate();
    }

    updateFolder(
        actor: BackendPrincipal,
        spaceId: string,
        folderId: string,
        body: Record<string, unknown>
    ): BackendFolder {
        return this.db
            .transaction(() => {
                const { space } = this.actorOf(actor, spaceId);
                this.store.assertTeamAdmin(actor, space.teamId);
                this.store.assertSpaceWritable(spaceId);
                const row = this.db
                    .query('SELECT id, spaceId, name, gitUrl FROM space_folders WHERE id=? AND spaceId=?')
                    .get(folderId, spaceId) as {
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
                this.db.run('UPDATE space_folders SET name=?, gitUrl=? WHERE id=? AND spaceId=?', [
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
            })
            .immediate();
    }

    deleteFolder(actor: BackendPrincipal, spaceId: string, folderId: string): { folderId: string } {
        return this.db
            .transaction(() => {
                const { space } = this.actorOf(actor, spaceId);
                this.store.assertTeamAdmin(actor, space.teamId);
                this.store.assertSpaceWritable(spaceId);
                const deleted = this.db.run('DELETE FROM space_folders WHERE id=? AND spaceId=?', [folderId, spaceId]);
                if (deleted.changes === 0) throw new BackendError('not_found', 'Folder not found');
                return { folderId };
            })
            .immediate();
    }

    /** Atomically imports a local Space's full task history into an empty backend Space (idempotent once tasks exist). */
    importSpace(principal: BackendPrincipal, spaceId: string, payload: BackendSpaceImport): BackendSpaceImportResult {
        const { space, actor } = this.requireMember(principal, spaceId);
        this.store.assertTeamAdmin(principal, space.teamId);
        return this.write(spaceId, () => {
            const existingTasks = (
                this.db.query('SELECT COUNT(*) AS n FROM tasks WHERE spaceId=?').get(spaceId) as { n: number }
            ).n;
            if (existingTasks > 0) return { imported: 0, skipped: true };
            if (!Array.isArray(payload.statuses) || payload.statuses.length === 0)
                throw invalid('Imported Space needs at least one status');
            const prefix = text(payload.prefix, 'The task prefix', 20).trim().toUpperCase() || 'TSK';
            const nextNumber =
                typeof payload.nextNumber === 'number' &&
                Number.isInteger(payload.nextNumber) &&
                payload.nextNumber >= 1
                    ? payload.nextNumber
                    : 1;
            this.db.run('UPDATE task_spaces SET prefix=?, nextNumber=? WHERE spaceId=?', [prefix, nextNumber, spaceId]);
            this.db.run('DELETE FROM task_statuses WHERE spaceId=?', [spaceId]);
            for (const status of payload.statuses) {
                this.db.run('INSERT INTO task_statuses VALUES (?,?,?,?,?)', [
                    status.id,
                    spaceId,
                    status.name,
                    status.category,
                    status.position,
                ]);
            }
            for (const label of payload.labels ?? []) {
                this.db.run('INSERT OR IGNORE INTO task_labels VALUES (?,?,?,?)', [
                    label.id,
                    spaceId,
                    label.name,
                    label.color,
                ]);
            }
            for (const aiMember of payload.aiMembers ?? []) {
                const parsed = aiMemberSchema.parse(aiMember);
                this.db.run(
                    'INSERT OR REPLACE INTO space_ai_members (spaceId, id, name, role, instructions, archived) VALUES (?,?,?,?,?,?)',
                    [spaceId, parsed.id, parsed.name, parsed.role, parsed.instructions, parsed.archived ? 1 : 0]
                );
            }
            const tasks = payload.tasks ?? [];
            const actorJson = JSON.stringify(actor);
            // Insert parents before children so foreign key self-reference holds cleanly.
            const pendingParents: { id: string; parentId: string }[] = [];
            for (const item of tasks) {
                if (item.parentId) pendingParents.push({ id: item.id, parentId: item.parentId });
                this.db.run('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', [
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
                ]);
                if (item.aiMemberId) {
                    this.db.run('INSERT OR REPLACE INTO task_ai_assignees VALUES (?,?,?)', [
                        item.id,
                        spaceId,
                        item.aiMemberId,
                    ]);
                }
                if (item.archivedAt != null) {
                    this.db.run('INSERT OR IGNORE INTO task_archive VALUES (?,?)', [item.id, item.archivedAt]);
                }
                item.labelIds.forEach((labelId, position) => {
                    this.db.run('INSERT OR IGNORE INTO task_label_links VALUES (?,?,?)', [item.id, labelId, position]);
                });
                (item.references ?? []).forEach((ref, position) => {
                    this.db.run('INSERT OR IGNORE INTO task_references VALUES (?,?,?,?)', [
                        item.id,
                        position,
                        ref.folderId,
                        ref.path,
                    ]);
                });
            }
            for (const { id: childId, parentId } of pendingParents) {
                this.db.run('UPDATE tasks SET parentId=? WHERE id=? AND spaceId=?', [parentId, childId, spaceId]);
            }
            for (const item of tasks) {
                for (const depId of item.dependsOn ?? []) {
                    this.db.run('INSERT OR IGNORE INTO task_deps VALUES (?,?)', [item.id, depId]);
                }
            }
            for (const comment of payload.comments ?? []) {
                this.db.run('INSERT INTO task_comments VALUES (?,?,?,?,?)', [
                    comment.id,
                    comment.taskId,
                    actorJson,
                    comment.body,
                    comment.createdAt,
                ]);
                if (comment.editedAt !== undefined) {
                    this.db.run('INSERT OR IGNORE INTO task_comment_edits VALUES (?,?)', [
                        comment.id,
                        comment.editedAt,
                    ]);
                }
            }
            const machineExists = (id: string) => Boolean(this.db.query('SELECT 1 FROM machines WHERE id=?').get(id));
            for (const loc of payload.locations ?? []) {
                if (!machineExists(loc.machineId)) continue;
                this.db.run('INSERT OR IGNORE INTO task_locations VALUES (?,?,?,?,?,?,?)', [
                    loc.id,
                    loc.taskId,
                    loc.machineId,
                    loc.chatId,
                    loc.runId ?? null,
                    loc.path,
                    loc.prUrl ?? null,
                ]);
            }
            if (principal.kind === 'client') {
                for (const lc of payload.localChats ?? []) {
                    if (!machineExists(lc.machineId)) continue;
                    this.db.run('INSERT OR IGNORE INTO task_local_chats VALUES (?,?,?,?,?,?,?,?)', [
                        lc.taskId,
                        spaceId,
                        lc.machineId,
                        principal.userId,
                        lc.localChatId,
                        null,
                        lc.createdAt,
                        lc.updatedAt,
                    ]);
                }
            }
            return { imported: tasks.length, skipped: false };
        });
    }

    /** The chat's linked tasks: for the chat's owner or the worker machine holding it. */
    linkedTasks(actor: BackendPrincipal, spaceId: string, chatId: string): BackendTask[] {
        if (actor.kind === 'worker') {
            this.requireOwnChat(actor, spaceId, chatId);
        } else {
            const { actor: client } = this.actorOf(actor, spaceId);
            const mc = this.db
                .query('SELECT ownerUserId FROM machine_chats WHERE id=? AND spaceId=?')
                .get(chatId, spaceId) as { ownerUserId: string } | null;
            if (!mc || client.kind !== 'user' || mc.ownerUserId !== client.userId)
                throw new BackendError('not_found', 'Chat not found');
        }
        return this.chatTasks(spaceId, chatId);
    }

    /** Privacy-safe activity of chats working on a task from the `machine_chats` registry. */
    taskActivity(actor: BackendPrincipal, spaceId: string, taskRef: string): BackendTaskChatActivity[] {
        if (actor.backendId !== this.store.backendId || actor.kind !== 'client') throw new BackendError('forbidden');
        this.prepare(actor, spaceId);
        const ref = text(taskRef, 'task', 200);
        const { chatIds, claimChatId } = this.taskChats(spaceId, ref);
        return chatIds.flatMap((chatId): BackendTaskChatActivity[] => {
            const mc = this.db.query('SELECT * FROM machine_chats WHERE id=? AND spaceId=?').get(chatId, spaceId) as {
                id: string;
                machineId: string;
                ownerUserId: string;
                runStatus: string | null;
            } | null;
            if (!mc) return [];
            try {
                const { machine } = this.store.spaceFor(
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
