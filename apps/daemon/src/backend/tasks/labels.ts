import { TASK_LABEL_COLORS } from '@clowdy/protocol';

import { queryOne } from '../database';
import { BackendError } from '../errors';
import { invalid, list, mapAsync, newId, requireMember, text, withSpaceWrite } from './context';

import type { BackendPrincipal, BackendTaskLabel } from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { TaskContext } from './context';

export async function resolveLabelIds(tx: BackendTransaction, spaceId: string, names: unknown): Promise<string[]> {
    return [
        ...new Set(
            await mapAsync(list(names, 'labels'), async value => {
                const name = text(value, 'A label', 60).trim();
                if (!name) throw invalid('A label needs a name');
                const existing = await queryOne<{ id: string }>(
                    tx,
                    'SELECT id FROM task_labels WHERE "spaceId"=$1 AND name=$2',
                    [spaceId, name]
                );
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

async function parseLabelFields(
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
        const clash = await queryOne(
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

export async function createTaskLabel(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string,
    input: {
        name?: unknown;
        color?: unknown;
    }
): Promise<BackendTaskLabel> {
    await requireMember(ctx, tx, principal, spaceId);
    return await withSpaceWrite(ctx, tx, spaceId, async () => {
        const fields = await parseLabelFields(tx, spaceId, input);
        if (!fields.name) throw invalid('A label needs a name');
        const count = (await queryOne<{ n: number }>(tx, 'SELECT COUNT(*) AS n FROM task_labels WHERE "spaceId"=$1', [
            spaceId,
        ]))!.n;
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

export async function updateTaskLabel(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string,
    labelId: string,
    input: {
        name?: unknown;
        color?: unknown;
    }
): Promise<BackendTaskLabel> {
    await requireMember(ctx, tx, principal, spaceId);
    return await withSpaceWrite(ctx, tx, spaceId, async () => {
        const label = await queryOne<BackendTaskLabel>(
            tx,
            'SELECT id, name, color FROM task_labels WHERE id=$1 AND "spaceId"=$2',
            [labelId, spaceId]
        );
        if (!label) throw new BackendError('not_found', 'Label not found');
        const next = { ...label, ...(await parseLabelFields(tx, spaceId, input, label.id)) };
        await tx.execute('UPDATE task_labels SET name=$1, color=$2 WHERE id=$3', [next.name, next.color, label.id]);
        return next;
    });
}

/** Deletes the label and takes it off every task that carries it. */
export async function deleteTaskLabel(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string,
    labelId: string
): Promise<{
    labelId: string;
}> {
    await requireMember(ctx, tx, principal, spaceId);
    return await withSpaceWrite(ctx, tx, spaceId, async () => {
        if (!(await queryOne(tx, 'SELECT 1 FROM task_labels WHERE id=$1 AND "spaceId"=$2', [labelId, spaceId])))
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
