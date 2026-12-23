import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_ATTACHMENT_BYTES, MAX_TASK_ATTACHMENTS } from '@clowdy/protocol';

import { mediaTypeOf, safeFileName } from '../../attachments/names';
import { digest } from '../crypto';
import { queryAll, queryOne } from '../database';
import { BackendError } from '../errors';
import { actorOf, findTaskRow, invalid, newId, withSpaceWrite } from './context';

import type { BackendActor, BackendPrincipal, BackendTaskAttachment } from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { BackendExecution, TaskContext, TaskReadOptions } from './context';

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

function attachmentsDir(ctx: TaskContext): string {
    return join(ctx.store.directory, 'task-attachments');
}

function attachmentFilePath(ctx: TaskContext, attachmentId: string, name: string): string {
    return join(attachmentsDir(ctx), attachmentId, safeFileName(name));
}

export async function listTaskAttachments(tx: BackendTransaction, taskId: string): Promise<BackendTaskAttachment[]> {
    return (
        await queryAll<Omit<BackendTaskAttachment, 'createdBy'> & { createdBy: string }>(
            tx,
            tx.dialect === 'postgres'
                ? 'SELECT id, "taskId", name, "mediaType", size, "createdAt", "createdBy" FROM task_attachments WHERE "taskId"=$1 AND "detachedAt" IS NULL ORDER BY "createdAt", "insertionOrder"'
                : 'SELECT id, "taskId", name, "mediaType", size, "createdAt", "createdBy" FROM task_attachments WHERE "taskId"=$1 AND "detachedAt" IS NULL ORDER BY "createdAt", rowid',
            [taskId]
        )
    ).map(row => ({
        ...row,
        createdBy: JSON.parse(row.createdBy) as BackendActor,
    }));
}

export async function uploadTaskAttachment(
    ctx: TaskContext,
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
    const { actor, space } = await actorOf(ctx, tx, principal, spaceId, execution);
    if (input.bytes.byteLength > MAX_ATTACHMENT_BYTES) {
        throw new BackendError('too_large', 'The file exceeds the attachment size limit');
    }
    const taskRow = await findTaskRow(tx, spaceId, reference);
    await ctx.store.assertSpaceWritable(tx, spaceId);
    const name = safeFileName(input.name || 'file');
    const mediaType = mediaTypeOf(input.mediaType ?? null, name);
    let id = newId('att');
    if (input.sourceAttachmentId != null) {
        await ctx.store.assertTeamAdmin(tx, principal, space.teamId);
        if (!/^[a-zA-Z0-9_-]{1,200}$/.test(input.sourceAttachmentId)) throw invalid('Invalid source attachment ID');
        id = `att_migrated_${digest(JSON.stringify([taskRow.id, input.sourceAttachmentId]))}`;
        const existing = await queryOne<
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
            const path = attachmentFilePath(ctx, id, existing.name);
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
    const existingCount = (await queryOne<{ n: number }>(
        tx,
        'SELECT COUNT(*) AS n FROM task_attachments WHERE "taskId"=$1 AND "detachedAt" IS NULL',
        [taskRow.id]
    ))!.n;
    if (existingCount >= MAX_TASK_ATTACHMENTS) {
        throw invalid(`A task may hold at most ${MAX_TASK_ATTACHMENTS} files`);
    }
    await ctx.store.attachmentQuota.checkUpload(tx, spaceId, input.bytes.byteLength);
    const dir = join(attachmentsDir(ctx), id);
    const filePath = join(dir, name);
    files.retainOnCommit(dir);
    try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(filePath, input.bytes, { mode: 0o600 });
        return await withSpaceWrite(ctx, tx, spaceId, async () => {
            const current = await findTaskRow(tx, spaceId, taskRow.id);
            const count = (await queryOne<{ n: number }>(
                tx,
                'SELECT COUNT(*) AS n FROM task_attachments WHERE "taskId"=$1 AND "detachedAt" IS NULL',
                [current.id]
            ))!.n;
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

export async function readTaskAttachment(
    ctx: TaskContext,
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
    await actorOf(ctx, tx, principal, spaceId, {}, options);
    const taskRow = await findTaskRow(tx, spaceId, reference);
    const row = await queryOne<Omit<BackendTaskAttachment, 'createdBy'> & { createdBy: string }>(
        tx,
        'SELECT id, "taskId", name, "mediaType", size, "createdAt", "createdBy" FROM task_attachments WHERE id=$1 AND "taskId"=$2 AND "detachedAt" IS NULL',
        [attachmentId, taskRow.id]
    );
    if (!row) throw new BackendError('not_found', 'Attachment not found');
    const filePath = attachmentFilePath(ctx, row.id, row.name);
    if (!existsSync(filePath)) throw new BackendError('not_found', 'Attachment file is missing');
    return {
        record: { ...row, createdBy: JSON.parse(row.createdBy) as BackendActor },
        filePath,
    };
}

export async function attachTaskAttachment(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string,
    reference: string,
    attachmentId: string,
    execution?: BackendExecution
): Promise<BackendTaskAttachment> {
    await actorOf(ctx, tx, principal, spaceId, execution);
    return await withSpaceWrite(ctx, tx, spaceId, async () => {
        const taskRow = await findTaskRow(tx, spaceId, reference);
        const row = await queryOne<
            Omit<BackendTaskAttachment, 'createdBy'> & { createdBy: string; detachedAt: number | null }
        >(
            tx,
            'SELECT id, "taskId", name, "mediaType", size, "createdAt", "createdBy", "detachedAt" FROM task_attachments WHERE id=$1 AND "taskId"=$2',
            [attachmentId, taskRow.id]
        );
        if (!row || !existsSync(attachmentFilePath(ctx, row.id, row.name)))
            throw new BackendError('not_found', 'Attachment not found');
        if (row.detachedAt !== null) {
            const count = (await queryOne<{ n: number }>(
                tx,
                'SELECT COUNT(*) AS n FROM task_attachments WHERE "taskId"=$1 AND "detachedAt" IS NULL',
                [taskRow.id]
            ))!.n;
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

export async function detachTaskAttachment(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string,
    reference: string,
    attachmentId: string,
    execution?: BackendExecution
): Promise<{
    attachmentId: string;
}> {
    await actorOf(ctx, tx, principal, spaceId, execution);
    return await withSpaceWrite(ctx, tx, spaceId, async () => {
        const taskRow = await findTaskRow(tx, spaceId, reference);
        const changed = await tx.execute(
            'UPDATE task_attachments SET "detachedAt"=$1 WHERE id=$2 AND "taskId"=$3 AND "detachedAt" IS NULL',
            [Date.now(), attachmentId, taskRow.id]
        );
        if (changed === 0) throw new BackendError('not_found', 'Attachment not found');
        await tx.execute('UPDATE tasks SET "updatedAt"=$1, revision=revision+1 WHERE id=$2', [Date.now(), taskRow.id]);
        return { attachmentId };
    });
}
