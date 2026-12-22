import {
    DEFAULT_TASK_ARCHIVE_DAYS,
    DEFAULT_TASK_DELETE_DAYS,
    isClosedCategory,
    TASK_RETENTION_DAYS,
} from '@clowdy/protocol';

import { databaseNumber } from './database';
import { BackendError } from './errors';

import type {
    BackendPrincipal,
    BackendTaskRetentionPolicy,
    BackendTaskRetentionPreview,
    BackendTaskRetentionSettings,
    BackendTaskStatusCategory,
} from '@clowdy/protocol';
import type { BackendTransaction } from './database';
import type { BackendStore } from './store';
import type { BackendTaskFileEffects, BackendTasks } from './tasks';

const POLICY_SCOPE = 'space-task-retention';
const RESTORE_SCOPE = 'task-retention-restore';
const DAY = 24 * 60 * 60 * 1000;
const DELETE_GRACE_MS = 7 * DAY;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const BACKLOG_INTERVAL_MS = 60 * 1000;
const BATCH_SIZE = 100;

interface StoredPolicy extends BackendTaskRetentionPolicy {
    deleteNotBefore: number | null;
}

interface PolicyDocument {
    policy: StoredPolicy;
    revision: number;
}

const existingSpacePolicy: StoredPolicy = {
    archiveAfterDays: DEFAULT_TASK_ARCHIVE_DAYS,
    deleteAfterDays: 'never',
    deleteNotBefore: null,
};

export async function initializeTaskRetention(tx: BackendTransaction, spaceId: string): Promise<void> {
    await tx.execute('INSERT INTO scoped_settings (scope,"subjectId",value,revision) VALUES ($1,$2,$3,0)', [
        POLICY_SCOPE,
        spaceId,
        JSON.stringify({ ...existingSpacePolicy, deleteAfterDays: DEFAULT_TASK_DELETE_DAYS }),
    ]);
}

/** A destination made for an import must preserve its historical archive until an admin opts in. */
export async function preserveImportedTaskArchive(tx: BackendTransaction, spaceId: string): Promise<void> {
    await tx.execute(
        'UPDATE scoped_settings SET value=$3, revision=1 WHERE scope=$1 AND "subjectId"=$2 AND revision=0',
        [POLICY_SCOPE, spaceId, JSON.stringify(existingSpacePolicy)]
    );
}

export async function rememberTaskRetentionRestores(
    tx: BackendTransaction,
    taskIds: readonly string[],
    now: number
): Promise<void> {
    for (const id of taskIds) {
        await tx.execute(
            `INSERT INTO scoped_settings (scope,"subjectId",value,revision) VALUES ($1,$2,$3,1)
             ON CONFLICT(scope,"subjectId") DO UPDATE SET value=excluded.value`,
            [RESTORE_SCOPE, id, String(now)]
        );
    }
}

export async function clearTaskRetentionRestores(tx: BackendTransaction, taskIds: readonly string[]): Promise<void> {
    for (let offset = 0; offset < taskIds.length; offset += BATCH_SIZE) {
        const batch = taskIds.slice(offset, offset + BATCH_SIZE);
        const placeholders = batch.map((_, index) => `$${index + 2}`).join(',');
        await tx.execute(`DELETE FROM scoped_settings WHERE scope=$1 AND "subjectId" IN (${placeholders})`, [
            RESTORE_SCOPE,
            ...batch,
        ]);
    }
}

function retentionDays(value: unknown): number | 'never' {
    if (value === 'never' || TASK_RETENTION_DAYS.some(days => days === value)) return value as number | 'never';
    throw new BackendError('invalid');
}

function firstAllowedDeletion(
    current: StoredPolicy,
    deleteAfterDays: BackendTaskRetentionPolicy['deleteAfterDays'],
    now: number
): number | null {
    if (deleteAfterDays === 'never') return null;
    if (current.deleteAfterDays === 'never' || deleteAfterDays < current.deleteAfterDays) return now + DELETE_GRACE_MS;
    return current.deleteNotBefore;
}

interface RetentionTask {
    readonly id: string;
    readonly parentId: string | null;
    readonly category: BackendTaskStatusCategory;
    readonly closedAt: number | null;
    readonly archivedAt: number | null;
    readonly restoredAt: number | null;
    readonly claimed: boolean;
}

interface EligibleTask {
    readonly task: RetentionTask;
    readonly eligibleAt: number;
}

/** Children precede their parent. A blocked child keeps each ancestor out of the result. */
function eligibleTasks(
    tasks: readonly RetentionTask[],
    eligibleAt: (task: RetentionTask) => number | null
): EligibleTask[] {
    const nodes = new Map(tasks.map(task => [task.id, { task, remainingChildren: 0, lastChildEligibleAt: 0 }]));
    for (const task of tasks) {
        const parent = task.parentId === null ? undefined : nodes.get(task.parentId);
        if (parent) parent.remainingChildren += 1;
    }
    const ready = [...nodes.values()].filter(node => node.remainingChildren === 0);
    const eligible: EligibleTask[] = [];
    for (const node of ready) {
        const ownDate = node.task.claimed ? null : eligibleAt(node.task);
        if (ownDate === null) continue;
        const date = Math.max(ownDate, node.lastChildEligibleAt);
        eligible.push({ task: node.task, eligibleAt: date });
        const parent = node.task.parentId === null ? undefined : nodes.get(node.task.parentId);
        if (!parent) continue;
        parent.lastChildEligibleAt = Math.max(parent.lastChildEligibleAt, date);
        parent.remainingChildren -= 1;
        if (parent.remainingChildren === 0) ready.push(parent);
    }
    return eligible;
}

function archiveCandidates(tasks: readonly RetentionTask[], days: number): EligibleTask[] {
    return eligibleTasks(
        tasks.filter(task => task.archivedAt === null),
        task =>
            isClosedCategory(task.category) && task.closedAt !== null
                ? Math.max(task.closedAt, task.restoredAt ?? 0) + days * DAY
                : null
    );
}

function deleteCandidates(tasks: readonly RetentionTask[], days: number): EligibleTask[] {
    return eligibleTasks(tasks, task =>
        isClosedCategory(task.category) && task.archivedAt !== null ? task.archivedAt + days * DAY : null
    );
}

type TaskFileWrite = <T>(work: (tx: BackendTransaction, files: BackendTaskFileEffects) => Promise<T>) => Promise<T>;

export class BackendTaskRetention {
    private timer: ReturnType<typeof setTimeout> | undefined;
    private running: Promise<void> | undefined;
    private stopped = true;

    constructor(
        private readonly store: BackendStore,
        private readonly tasks: BackendTasks,
        private readonly clock: () => number = Date.now
    ) {}

    private async readPolicy(tx: BackendTransaction, spaceId: string): Promise<PolicyDocument> {
        const row = await tx.one<{ value: string; revision: number | bigint }>(
            'SELECT value, revision FROM scoped_settings WHERE scope=$1 AND "subjectId"=$2',
            [POLICY_SCOPE, spaceId]
        );
        if (!row) return { policy: existingSpacePolicy, revision: 0 };
        const value = JSON.parse(row.value) as Record<string, unknown>;
        if (value.deleteNotBefore !== null && !Number.isSafeInteger(value.deleteNotBefore))
            throw new Error('Invalid task deletion grace');
        return {
            policy: {
                archiveAfterDays: retentionDays(value.archiveAfterDays),
                deleteAfterDays: retentionDays(value.deleteAfterDays),
                deleteNotBefore: value.deleteNotBefore as number | null,
            },
            revision: databaseNumber(row.revision),
        };
    }

    private async readTasks(tx: BackendTransaction, spaceId: string): Promise<RetentionTask[]> {
        const rows = await tx.all<{
            id: string;
            parentId: string | null;
            category: BackendTaskStatusCategory;
            closedAt: number | bigint | null;
            archivedAt: number | bigint | null;
            restoredAt: string | null;
            claimed: number | bigint;
        }>(
            `SELECT t.id, t."parentId", s.category, t."closedAt", a."archivedAt", r.value AS "restoredAt",
                 CASE WHEN EXISTS (
                     SELECT 1 FROM task_claims c WHERE c."taskId"=t.id AND c.state IN ('pending','accepted')
                 ) THEN 1 ELSE 0 END AS claimed
               FROM tasks t JOIN task_statuses s ON s.id=t."statusId"
               LEFT JOIN task_archive a ON a."taskId"=t.id
               LEFT JOIN scoped_settings r ON r.scope=$2 AND r."subjectId"=t.id
              WHERE t."spaceId"=$1
              ORDER BY t.number ASC`,
            [spaceId, RESTORE_SCOPE]
        );
        return rows.map(({ closedAt, archivedAt, restoredAt, claimed, ...task }) => ({
            ...task,
            closedAt: closedAt === null ? null : databaseNumber(closedAt),
            archivedAt: archivedAt === null ? null : databaseNumber(archivedAt),
            restoredAt: restoredAt === null ? null : databaseNumber(Number(restoredAt)),
            claimed: Boolean(claimed),
        }));
    }

    private snapshot({ policy, revision }: PolicyDocument, canEdit: boolean): BackendTaskRetentionSettings {
        return {
            archiveAfterDays: policy.archiveAfterDays,
            deleteAfterDays: policy.deleteAfterDays,
            revision,
            canEdit,
        };
    }

    async get(tx: BackendTransaction, actor: BackendPrincipal, spaceId: string): Promise<BackendTaskRetentionSettings> {
        const { space } = await this.store.spaceFor(tx, actor, spaceId);
        const canEdit =
            actor.kind === 'client' &&
            space.archivedAt === null &&
            (await this.store.access.isAdmin(tx, space.teamId, actor.userId));
        return this.snapshot(await this.readPolicy(tx, spaceId), canEdit);
    }

    private async assertCanEdit(tx: BackendTransaction, actor: BackendPrincipal, spaceId: string): Promise<void> {
        const space = await this.store.space(tx, actor, spaceId);
        await this.store.assertTeamAdmin(tx, actor, space.teamId);
        await this.store.assertSpaceWritable(tx, spaceId);
    }

    async put(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        spaceId: string,
        body: Record<string, unknown>
    ): Promise<BackendTaskRetentionSettings> {
        await this.assertCanEdit(tx, actor, spaceId);
        if (
            Object.keys(body).some(key => !['archiveAfterDays', 'deleteAfterDays', 'revision'].includes(key)) ||
            !Number.isSafeInteger(body.revision) ||
            (body.revision as number) < 0
        )
            throw new BackendError('invalid');
        const archiveAfterDays = retentionDays(body.archiveAfterDays);
        const deleteAfterDays = retentionDays(body.deleteAfterDays);
        const current = await this.readPolicy(tx, spaceId);
        if (body.revision !== current.revision) throw new BackendError('conflict');
        const next = {
            policy: {
                archiveAfterDays,
                deleteAfterDays,
                deleteNotBefore: firstAllowedDeletion(current.policy, deleteAfterDays, this.clock()),
            },
            revision: databaseNumber(BigInt(current.revision) + 1n),
        };
        await tx.execute(
            `INSERT INTO scoped_settings (scope,"subjectId",value,revision) VALUES ($1,$2,$3,$4)
             ON CONFLICT(scope,"subjectId") DO UPDATE SET value=excluded.value, revision=excluded.revision`,
            [POLICY_SCOPE, spaceId, JSON.stringify(next.policy), next.revision]
        );
        return this.snapshot(next, true);
    }

    async preview(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        spaceId: string,
        body: Record<string, unknown>
    ): Promise<BackendTaskRetentionPreview> {
        await this.assertCanEdit(tx, actor, spaceId);
        if (Object.keys(body).some(key => key !== 'deleteAfterDays')) throw new BackendError('invalid');
        const deleteAfterDays = retentionDays(body.deleteAfterDays);
        if (deleteAfterDays === 'never') return { count: 0, firstDeletionAt: null };
        const now = this.clock();
        const { policy } = await this.readPolicy(tx, spaceId);
        const startsAt = Math.max(now, firstAllowedDeletion(policy, deleteAfterDays, now) ?? 0);
        const eligible = deleteCandidates(await this.readTasks(tx, spaceId), deleteAfterDays);
        let count = 0;
        let nextDate = Infinity;
        for (const { eligibleAt } of eligible) {
            if (eligibleAt <= now) count += 1;
            nextDate = Math.min(nextDate, Math.max(startsAt, eligibleAt));
        }
        return { count, firstDeletionAt: Number.isFinite(nextDate) ? nextDate : null };
    }

    private async sweepSpace(tx: BackendTransaction, files: BackendTaskFileEffects, spaceId: string): Promise<boolean> {
        const space = await tx.one<{ archivedAt: number | bigint | null }>(
            'SELECT "archivedAt" FROM spaces WHERE id=$1',
            [spaceId]
        );
        if (!space || space.archivedAt !== null) return false;
        const { policy } = await this.readPolicy(tx, spaceId);
        const now = this.clock();
        const mayDelete = policy.deleteAfterDays !== 'never' && now >= (policy.deleteNotBefore ?? 0);
        if (!mayDelete && policy.archiveAfterDays === 'never') return false;
        const tasks = await this.readTasks(tx, spaceId);
        let more = false;
        if (mayDelete && policy.deleteAfterDays !== 'never') {
            const due = deleteCandidates(tasks, policy.deleteAfterDays).filter(({ eligibleAt }) => eligibleAt <= now);
            const ids = due.slice(0, BATCH_SIZE).map(({ task }) => task.id);
            await this.tasks.removeForRetention(tx, files, spaceId, ids);
            more = due.length > BATCH_SIZE;
        }
        if (policy.archiveAfterDays !== 'never') {
            const due = archiveCandidates(tasks, policy.archiveAfterDays).filter(({ eligibleAt }) => eligibleAt <= now);
            const batch = due.slice(0, BATCH_SIZE).map(({ task }) => task);
            const ids = new Set(batch.map(task => task.id));
            const roots = batch.filter(task => task.parentId === null || !ids.has(task.parentId));
            await this.tasks.archiveForRetention(
                tx,
                spaceId,
                roots.map(task => task.id),
                now
            );
            more ||= due.length > BATCH_SIZE;
        }
        return more;
    }

    async sweep(write: TaskFileWrite, isStopped: () => boolean = () => false): Promise<boolean> {
        const spaces = await this.store.db.read(tx =>
            tx.all<{ id: string }>(
                `SELECT s.id FROM spaces s JOIN task_spaces t ON t."spaceId"=s.id
                  WHERE s."archivedAt" IS NULL ORDER BY s.id`
            )
        );
        let more = false;
        for (const { id } of spaces) {
            if (isStopped()) break;
            try {
                if (await write((tx, files) => this.sweepSpace(tx, files, id))) more = true;
            } catch (error) {
                console.warn('Could not sweep retained tasks', error instanceof Error ? error.name : 'unknown');
            }
        }
        return more;
    }

    start(write: TaskFileWrite, afterSweep?: () => Promise<void>): void {
        this.stopped = false;
        const schedule = (ms: number) => {
            if (this.stopped) return;
            this.timer = setTimeout(() => {
                this.running = this.sweep(write, () => this.stopped)
                    .finally(async () => {
                        if (!this.stopped) await afterSweep?.();
                    })
                    .then(more => schedule(more ? BACKLOG_INTERVAL_MS : SWEEP_INTERVAL_MS))
                    .catch(error => {
                        console.warn(
                            'Could not schedule task retention',
                            error instanceof Error ? error.name : 'unknown'
                        );
                        schedule(SWEEP_INTERVAL_MS);
                    });
            }, ms);
            this.timer.unref();
        };
        schedule(BACKLOG_INTERVAL_MS);
    }

    async stop(): Promise<void> {
        this.stopped = true;
        clearTimeout(this.timer);
        await this.running;
    }
}
