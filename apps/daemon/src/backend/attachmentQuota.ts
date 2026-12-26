import { rmSync, statfsSync } from 'node:fs';
import { join } from 'node:path';

import { databaseNumber } from './database';
import { BackendError } from './errors';

import type { BackendTransaction } from './database';

const GIB = 1024 ** 3;
const ALLOCATION_BLOCK_BYTES = 4 * 1024;
const ATTACHMENT_OVERHEAD_BYTES = 8 * 1024;
const ATTACHMENT_CHARGE_SQL =
    `(((size + ${ALLOCATION_BLOCK_BYTES - 1}) / ${ALLOCATION_BLOCK_BYTES}) * ${ALLOCATION_BLOCK_BYTES}` +
    ` + ${ATTACHMENT_OVERHEAD_BYTES})`;
const RETRY_DELAY_MS = 60_000;
const CLEANUP_BATCH_SIZE = 100;
const NO_LIVE_ATTACHMENT = 'NOT EXISTS (SELECT 1 FROM task_attachments a WHERE a.id=d.id)';

export interface BackendAttachmentQuotaOptions {
    limitBytes: number | null;
    reserveBytes: number;
}

export function readBackendAttachmentQuota(
    env: NodeJS.ProcessEnv,
    publicCloud: boolean
): BackendAttachmentQuotaOptions {
    const read = (key: string, fallback: number) => {
        const value = env[key];
        if (value === undefined) return fallback;
        const bytes = Number(value);
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(bytes))
            throw new Error(`${key} must be a nonnegative integer in bytes`);
        return bytes;
    };
    return {
        limitBytes: read('CLOWDY_BACKEND_ATTACHMENT_QUOTA_BYTES', publicCloud ? GIB : 0) || null,
        reserveBytes: read('CLOWDY_BACKEND_ATTACHMENT_RESERVE_BYTES', publicCloud ? 5 * GIB : 0),
    };
}

/** Charges the Organization that owns the task, including detached files and committed deletions awaiting disk cleanup. */
export class BackendAttachmentQuota {
    private readonly root: string;

    constructor(
        private readonly directory: string,
        private readonly options: BackendAttachmentQuotaOptions = { limitBytes: null, reserveBytes: 0 }
    ) {
        this.root = join(directory, 'task-attachments');
    }

    async usage(tx: BackendTransaction, teamId: string): Promise<{ usedBytes: number; limitBytes: number | null }> {
        const usage = await tx.one<{ bytes: number | bigint }>(
            `SELECT CAST(COALESCE(SUM(${ATTACHMENT_CHARGE_SQL}), 0) AS BIGINT) AS bytes FROM (
                SELECT a.size FROM task_attachments a JOIN tasks t ON t.id=a."taskId"
                JOIN spaces s ON s.id=t."spaceId" WHERE s."teamId"=$1
                UNION ALL SELECT size FROM task_attachment_deletions WHERE "teamId"=$1
            ) AS organization_files`,
            [teamId]
        );
        return { usedBytes: databaseNumber(usage!.bytes), limitBytes: this.options.limitBytes };
    }

    /** Call within the same write transaction as inserting the upload's attachment row. */
    async checkUpload(tx: BackendTransaction, spaceId: string, bytes: number): Promise<void> {
        const charge = Math.ceil(bytes / ALLOCATION_BLOCK_BYTES) * ALLOCATION_BLOCK_BYTES + ATTACHMENT_OVERHEAD_BYTES;
        if (this.options.limitBytes !== null) await this.checkLimit(tx, await this.team(tx, spaceId), charge);
        if (this.options.reserveBytes === 0) return;

        let freeBytes: number;
        try {
            const stats = this.diskStats();
            freeBytes = stats.bavail * stats.bsize;
            if (!Number.isFinite(freeBytes)) throw new Error('Attachment volume has no capacity statistics');
        } catch {
            throw new BackendError(
                'conflict',
                'Attachment uploads are unavailable while server storage is being checked'
            );
        }
        if (freeBytes - charge < this.options.reserveBytes)
            throw new BackendError('conflict', 'The server is low on disk space and cannot accept new attachments');
    }

    /** Pending deletions stay with their original Organization. Only rows for extant files are transferred by a Space move. */
    async checkSpaceMove(tx: BackendTransaction, spaceId: string, destinationTeamId: string): Promise<void> {
        if (this.options.limitBytes === null || (await this.team(tx, spaceId)) === destinationTeamId) return;
        const moving = await tx.one<{ bytes: number | bigint }>(
            `SELECT CAST(COALESCE(SUM(${ATTACHMENT_CHARGE_SQL}), 0) AS BIGINT) AS bytes
            FROM task_attachments a JOIN tasks t ON t.id=a."taskId" WHERE t."spaceId"=$1`,
            [spaceId]
        );
        await this.checkLimit(tx, destinationTeamId, databaseNumber(moving!.bytes));
    }

    /** Copy the charge into the cleanup queue before deleting the original metadata in the same transaction. */
    async enqueueTaskDeletion(tx: BackendTransaction, spaceId: string, taskId: string): Promise<void> {
        await tx.execute(
            `INSERT INTO task_attachment_deletions (id,"teamId",size,"retryAt")
            SELECT a.id,s."teamId",a.size,0 FROM task_attachments a JOIN tasks t ON t.id=a."taskId"
            JOIN spaces s ON s.id=t."spaceId" WHERE t.id=$1 AND s.id=$2
            ON CONFLICT (id) DO NOTHING`,
            [taskId, spaceId]
        );
    }

    /** Like `enqueueTaskDeletion`, for every task of a Space that is deleted. */
    async enqueueSpaceDeletion(tx: BackendTransaction, spaceId: string): Promise<void> {
        await tx.execute(
            `INSERT INTO task_attachment_deletions (id,"teamId",size,"retryAt")
            SELECT a.id,s."teamId",a.size,0 FROM task_attachments a JOIN tasks t ON t.id=a."taskId"
            JOIN spaces s ON s.id=t."spaceId" WHERE s.id=$1
            ON CONFLICT (id) DO NOTHING`,
            [spaceId]
        );
    }

    /** Clean up the specified queued attachments under the write lock, after their task deletions committed. */
    async cleanupRemoved(tx: BackendTransaction, ids: readonly string[]): Promise<{ removed: number; failed: number }> {
        const result = { removed: 0, failed: 0 };
        const now = Date.now();
        for (let offset = 0; offset < ids.length; offset += CLEANUP_BATCH_SIZE) {
            const batch = ids.slice(offset, offset + CLEANUP_BATCH_SIZE);
            const slots = batch.map((_, index) => `$${index + 1}`).join(',');
            const pending = await tx.all<{ id: string }>(
                `SELECT d.id FROM task_attachment_deletions d WHERE d.id IN (${slots}) AND ${NO_LIVE_ATTACHMENT}`,
                batch
            );
            const cleaned = await this.unlinkPending(tx, pending, now);
            result.removed += cleaned.removed;
            result.failed += cleaned.failed;
        }
        return result;
    }

    /** Run in a write transaction, after the originating removal committed. Missing payloads are already removed. */
    async cleanup(tx: BackendTransaction, limit = 50): Promise<{ removed: number; failed: number }> {
        const now = Date.now();
        const pending = await tx.all<{ id: string }>(
            `SELECT d.id FROM task_attachment_deletions d WHERE d."retryAt"<=$1 AND ${NO_LIVE_ATTACHMENT}
            ORDER BY d."retryAt",d.id LIMIT $2`,
            [now, Math.min(limit, CLEANUP_BATCH_SIZE)]
        );
        return this.unlinkPending(tx, pending, now);
    }

    private async unlinkPending(tx: BackendTransaction, pending: readonly { id: string }[], now: number) {
        const removed: string[] = [];
        let failed = 0;
        for (const { id } of pending) {
            try {
                if (!/^att_[A-Za-z0-9_-]+$/.test(id)) throw new Error('Invalid stored attachment ID');
                rmSync(join(this.root, id), { recursive: true, force: true });
            } catch {
                failed++;
                await tx.execute('UPDATE task_attachment_deletions SET "retryAt"=$1 WHERE id=$2', [
                    now + RETRY_DELAY_MS,
                    id,
                ]);
                continue;
            }
            removed.push(id);
        }
        if (removed.length > 0) {
            const slots = removed.map((_, index) => `$${index + 1}`).join(',');
            await tx.execute(`DELETE FROM task_attachment_deletions WHERE id IN (${slots})`, removed);
        }
        return { removed: removed.length, failed };
    }

    private diskStats() {
        try {
            return statfsSync(this.root);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            return statfsSync(this.directory);
        }
    }

    private async checkLimit(tx: BackendTransaction, teamId: string, bytes: number): Promise<void> {
        if (bytes === 0) return;
        const { usedBytes, limitBytes } = await this.usage(tx, teamId);
        if (limitBytes !== null && bytes > limitBytes - usedBytes)
            throw new BackendError('too_large', 'The Organization has reached its task attachment storage limit');
    }

    private async team(tx: BackendTransaction, spaceId: string): Promise<string> {
        const space = await tx.one<{ teamId: string }>('SELECT "teamId" FROM spaces WHERE id=$1', [spaceId]);
        if (!space) throw new BackendError('not_found');
        return space.teamId;
    }
}
