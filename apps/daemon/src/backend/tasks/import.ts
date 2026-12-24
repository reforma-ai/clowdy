import { aiMemberSchema } from '@clowdy/protocol';

import { queryAll, queryOne } from '../database';
import { BackendError } from '../errors';
import { eachAsync, invalid, newId, requireMember, text, withSpaceWrite } from './context';
import { recordTaskEvents } from './events';

import type { BackendActor, BackendPrincipal, BackendSpaceImport, BackendSpaceImportResult } from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { TaskContext } from './context';
import type { NewTaskEvent } from './events';

/** The creation and archive an imported task went through before it reached this backend, at their original times. */
function importedEvents(tasks: BackendSpaceImport['tasks'], actor: BackendActor): NewTaskEvent[] {
    return tasks.flatMap(item => [
        { taskId: item.id, actor, kind: 'created' as const, createdAt: item.createdAt },
        ...(item.archivedAt != null
            ? [{ taskId: item.id, actor, kind: 'archived' as const, createdAt: item.archivedAt }]
            : []),
    ]);
}

async function mergeIntoExistingSpace(
    tx: BackendTransaction,
    principal: BackendPrincipal,
    actor: BackendActor,
    spaceId: string,
    payload: BackendSpaceImport
): Promise<BackendSpaceImportResult> {
    const existingStatuses = await queryAll<{ id: string; name: string; category: string }>(
        tx,
        'SELECT id, name, category FROM task_statuses WHERE "spaceId"=$1 ORDER BY position',
        [spaceId]
    );
    if (existingStatuses.length === 0) throw invalid('Existing Space needs at least one status before merging');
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
    const existingLabels = await queryAll<{ id: string; name: string }>(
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
                const globalOwner = await queryOne<{ spaceId: string }>(
                    tx,
                    'SELECT "spaceId" FROM task_labels WHERE id=$1',
                    [label.id]
                );
                const targetLabelId = globalOwner && globalOwner.spaceId !== spaceId ? newId('lbl') : label.id;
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
    const spaceRow = await queryOne<{ nextNumber: number }>(
        tx,
        'SELECT "nextNumber" FROM task_spaces WHERE "spaceId"=$1',
        [spaceId]
    );
    const existingTaskRows = await queryAll<{ id: string; number: number }>(
        tx,
        'SELECT id, number FROM tasks WHERE "spaceId"=$1',
        [spaceId]
    );
    const existingTaskIds = new Set(existingTaskRows.map(row => row.id));
    const usedNumbers = new Set(existingTaskRows.map(row => row.number));
    let nextNumber = Math.max(spaceRow?.nextNumber ?? 1, ...existingTaskRows.map(row => row.number + 1), 1);
    const newTasks = (payload.tasks ?? []).filter(item => !existingTaskIds.has(item.id));
    for (const item of newTasks) {
        const globalTask = await queryOne<{ spaceId: string }>(tx, 'SELECT "spaceId" FROM tasks WHERE id=$1', [
            item.id,
        ]);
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
            await tx.execute('INSERT INTO task_archive ("taskId","archivedAt") VALUES ($1,$2) ON CONFLICT DO NOTHING', [
                item.id,
                item.archivedAt,
            ]);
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
    // Imported history belongs to the importer, like the task and comment authors above.
    await recordTaskEvents(tx, importedEvents(newTasks, actor));
    for (const { id: childId, parentId } of pendingParents) {
        await tx.execute('UPDATE tasks SET "parentId"=$1 WHERE id=$2 AND "spaceId"=$3', [parentId, childId, spaceId]);
    }
    for (const item of newTasks) {
        for (const depId of item.dependsOn ?? []) {
            if (!knownTaskIds.has(depId)) continue;
            await tx.execute('INSERT INTO task_deps ("taskId","dependsOnId") VALUES ($1,$2) ON CONFLICT DO NOTHING', [
                item.id,
                depId,
            ]);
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
    const machineExists = async (id: string) => Boolean(await queryOne(tx, 'SELECT 1 FROM machines WHERE id=$1', [id]));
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
                [lc.taskId, spaceId, lc.machineId, principal.userId, lc.localChatId, null, lc.createdAt, lc.updatedAt]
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

async function importIntoEmptySpace(
    tx: BackendTransaction,
    principal: BackendPrincipal,
    actor: BackendActor,
    spaceId: string,
    payload: BackendSpaceImport
): Promise<BackendSpaceImportResult> {
    if (!Array.isArray(payload.statuses) || payload.statuses.length === 0)
        throw invalid('Imported Space needs at least one status');
    const prefix = text(payload.prefix, 'The task prefix', 20).trim().toUpperCase() || 'TSK';
    const nextNumber =
        typeof payload.nextNumber === 'number' && Number.isInteger(payload.nextNumber) && payload.nextNumber >= 1
            ? payload.nextNumber
            : 1;
    await tx.execute('UPDATE task_spaces SET prefix=$1, "nextNumber"=$2 WHERE "spaceId"=$3', [
        prefix,
        nextNumber,
        spaceId,
    ]);
    await tx.execute('DELETE FROM task_statuses WHERE "spaceId"=$1', [spaceId]);
    for (const status of payload.statuses) {
        await tx.execute('INSERT INTO task_statuses (id,"spaceId",name,category,position) VALUES ($1,$2,$3,$4,$5)', [
            status.id,
            spaceId,
            status.name,
            status.category,
            status.position,
        ]);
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
            await tx.execute('INSERT INTO task_archive ("taskId","archivedAt") VALUES ($1,$2) ON CONFLICT DO NOTHING', [
                item.id,
                item.archivedAt,
            ]);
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
    // Imported history belongs to the importer, like the task and comment authors above.
    await recordTaskEvents(tx, importedEvents(tasks, actor));
    for (const { id: childId, parentId } of pendingParents) {
        await tx.execute('UPDATE tasks SET "parentId"=$1 WHERE id=$2 AND "spaceId"=$3', [parentId, childId, spaceId]);
    }
    for (const item of tasks) {
        for (const depId of item.dependsOn ?? []) {
            await tx.execute('INSERT INTO task_deps ("taskId","dependsOnId") VALUES ($1,$2) ON CONFLICT DO NOTHING', [
                item.id,
                depId,
            ]);
        }
    }
    for (const comment of payload.comments ?? []) {
        await tx.execute('INSERT INTO task_comments (id,"taskId",author,body,"createdAt") VALUES ($1,$2,$3,$4,$5)', [
            comment.id,
            comment.taskId,
            actorJson,
            comment.body,
            comment.createdAt,
        ]);
        if (comment.editedAt !== undefined) {
            await tx.execute(
                'INSERT INTO task_comment_edits ("commentId","editedAt") VALUES ($1,$2) ON CONFLICT DO NOTHING',
                [comment.id, comment.editedAt]
            );
        }
    }
    const machineExists = async (id: string) => Boolean(await queryOne(tx, 'SELECT 1 FROM machines WHERE id=$1', [id]));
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
                [lc.taskId, spaceId, lc.machineId, principal.userId, lc.localChatId, null, lc.createdAt, lc.updatedAt]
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
}

/** Atomically imports a local Space's full task history into an empty backend Space (idempotent once tasks exist). */
export async function importSpaceTasks(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string,
    payload: BackendSpaceImport
): Promise<BackendSpaceImportResult> {
    const { space, actor } = await requireMember(ctx, tx, principal, spaceId);
    await ctx.store.assertTeamAdmin(tx, principal, space.teamId);
    return await withSpaceWrite(ctx, tx, spaceId, async () => {
        const existingTasks = (await queryOne<{ n: number }>(tx, 'SELECT COUNT(*) AS n FROM tasks WHERE "spaceId"=$1', [
            spaceId,
        ]))!.n;
        if (existingTasks > 0) {
            if (payload.mode !== 'merge') return { imported: 0, skipped: true };
            return await mergeIntoExistingSpace(tx, principal, actor, spaceId, payload);
        }
        return await importIntoEmptySpace(tx, principal, actor, spaceId, payload);
    });
}
