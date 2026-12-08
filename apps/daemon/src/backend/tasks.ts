import { isClosedCategory, MAX_TASK_DEPTH, TASK_LABEL_COLORS } from '@clowdy/protocol';

import { BackendError } from './store';

import type {
    BackendActor,
    BackendPrincipal,
    BackendSpace,
    BackendTask,
    BackendTaskBoard,
    BackendTaskClaim,
    BackendTaskComment,
    BackendTaskDetail,
    BackendTaskInput,
    BackendTaskLabel,
    BackendTaskLocation,
    BackendTaskReference,
    BackendTaskStatus,
    BackendUser,
} from '@clowdy/protocol';
import type { BackendStore } from './store';

/** The run a worker acts for, from its request headers. */
export interface BackendExecution {
    chatId?: string;
    runId?: string;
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

/**
 * The canonical task service of one backend: numbering, graph, statuses, labels, comments, references, assignment, claims and
 * machine-qualified locations. Every call takes the authenticated principal and checks it against the Space first.
 */
export class BackendTasks {
    constructor(private readonly store: BackendStore) {}

    private get db() {
        return this.store.db;
    }

    private actorOf(principal: BackendPrincipal, spaceId: string, execution: BackendExecution = {}) {
        const { space, machine } = this.store.spaceFor(principal, spaceId);
        const actor: BackendActor =
            principal.kind === 'client'
                ? { kind: 'user', userId: principal.userId }
                : {
                      kind: 'agent',
                      machineId: (machine as NonNullable<typeof machine>).id,
                      ownerUserId: (machine as NonNullable<typeof machine>).ownerUserId,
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

    private write<T>(spaceId: string, work: () => T): T {
        return this.db
            .transaction(() => {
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
            assigneeUserId: row.assigneeUserId,
            createdBy: JSON.parse(row.createdBy),
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
            closedAt: row.closedAt,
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

    private assignee(space: BackendSpace, userId: unknown): string | null {
        if (userId === null) return null;
        if (
            typeof userId !== 'string' ||
            !this.db.query('SELECT 1 FROM memberships WHERE teamId=? AND userId=?').get(space.teamId, userId)
        )
            throw invalid("The assignee must be a member of the Space's team");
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
        if (input.assigneeUserId !== undefined) row.assigneeUserId = this.assignee(space, input.assigneeUserId);
        this.db.run(
            `INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,
            description=excluded.description, statusId=excluded.statusId, parentId=excluded.parentId,
            assigneeUserId=excluded.assigneeUserId, updatedAt=excluded.updatedAt, closedAt=excluded.closedAt, revision=excluded.revision`,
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
            ]
        );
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

    assignees(principal: BackendPrincipal, spaceId: string): BackendUser[] {
        const { space } = this.actorOf(principal, spaceId);
        return this.db
            .query(
                'SELECT users.* FROM users JOIN memberships ON memberships.userId=users.id WHERE memberships.teamId=? ORDER BY users.name, users.id'
            )
            .all(space.teamId) as BackendUser[];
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
                    this.db.query('SELECT * FROM tasks WHERE spaceId=? ORDER BY number').all(spaceId) as TaskRow[]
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
                createdBy: JSON.stringify(actor),
                createdAt: now,
                updatedAt: now,
                closedAt: null,
                revision: 1,
            };
            this.apply(space, row, input, now);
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
                            .query('SELECT * FROM task_comments WHERE taskId=? ORDER BY createdAt, rowid')
                            .all(row.id) as (Omit<BackendTaskComment, 'author'> & { author: string })[]
                    ).map(comment => ({ ...comment, author: JSON.parse(comment.author) })),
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
            row.revision += 1;
            this.apply(space, row, input, Date.now());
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
        // A claim names an execution that exists: a chat of this Space pinned to this machine.
        if (
            !this.db
                .query('SELECT 1 FROM chats WHERE id=? AND spaceId=? AND machineId=?')
                .get(chatId, spaceId, machine.id)
        )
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
        return this.write(spaceId, () => {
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
        });
    }

    addLocation(
        principal: BackendPrincipal,
        spaceId: string,
        reference: string,
        input: { path?: unknown; prUrl?: unknown },
        execution: BackendExecution
    ): BackendTaskLocation {
        const { machine, chatId } = this.requireWorker(principal, spaceId, execution);
        const path = text(input?.path, 'The checkout path', 4096);
        if (!path.startsWith('/') && !/^[a-z]:[\\/]/i.test(path)) throw invalid('The checkout path must be absolute');
        let prUrl: string | undefined;
        if (input.prUrl !== undefined) {
            let url: URL | undefined;
            try {
                url = new URL(text(input.prUrl, 'The pull request URL', 2000));
            } catch {}
            if (!url || url.protocol !== 'https:' || url.username || url.password)
                throw invalid('The pull request URL must be HTTPS without credentials');
            prUrl = url.href;
        }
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
}
