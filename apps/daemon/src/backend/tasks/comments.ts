import { queryOne } from '../database';
import { BackendError } from '../errors';
import { actorOf, findTaskRow, invalid, MAX_TEXT, newId, text, withSpaceWrite } from './context';

import type { BackendActor, BackendPrincipal, BackendTaskComment } from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { BackendExecution, TaskContext } from './context';

/** Whether `actor` wrote what `author` names: the same member, or an agent on the same machine. */
function isCommentAuthor(author: BackendActor, actor: BackendActor): boolean {
    return author.kind === 'user'
        ? actor.kind === 'user' && actor.userId === author.userId
        : actor.kind === 'agent' && actor.machineId === author.machineId;
}

async function findCommentRow(tx: BackendTransaction, spaceId: string, reference: string, commentId: string) {
    const task = await findTaskRow(tx, spaceId, reference);
    const { editedAt, ...row } = ((await queryOne(
        tx,
        'SELECT task_comments.id, task_comments."taskId", task_comments.author, task_comments.body, task_comments."createdAt", task_comment_edits."editedAt" FROM task_comments LEFT JOIN task_comment_edits ON task_comment_edits."commentId"=task_comments.id WHERE task_comments.id=$1 AND "taskId"=$2',
        [commentId, task.id]
    )) ?? {}) as Partial<Omit<BackendTaskComment, 'author'> & { author: string }> & {
        editedAt?: number | null;
    };
    if (!row.id) throw new BackendError('not_found', 'Comment not found');
    return {
        ...(row as Omit<BackendTaskComment, 'author'>),
        author: JSON.parse(row.author as string) as BackendActor,
        ...(editedAt != null && { editedAt }),
    };
}

export async function addTaskComment(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string,
    reference: string,
    body: unknown,
    execution?: BackendExecution
): Promise<BackendTaskComment> {
    const { actor } = await actorOf(ctx, tx, principal, spaceId, execution);
    const value = text(body, 'The comment', MAX_TEXT);
    if (!value.trim()) throw invalid('The comment is empty');
    return await withSpaceWrite(ctx, tx, spaceId, async () => {
        const row = await findTaskRow(tx, spaceId, reference);
        const comment = { id: newId('tcm'), taskId: row.id, author: actor, body: value, createdAt: Date.now() };
        await tx.execute('INSERT INTO task_comments (id,"taskId",author,body,"createdAt") VALUES ($1,$2,$3,$4,$5)', [
            comment.id,
            row.id,
            JSON.stringify(actor),
            value,
            comment.createdAt,
        ]);
        return comment;
    });
}

/** Only the author edits a comment: the same member, or an agent on the same machine. The same body is no edit. */
export async function editTaskComment(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string,
    reference: string,
    commentId: string,
    body: unknown,
    execution?: BackendExecution
): Promise<BackendTaskComment> {
    const { actor } = await actorOf(ctx, tx, principal, spaceId, execution);
    const value = text(body, 'The comment', MAX_TEXT);
    if (!value.trim()) throw invalid('The comment is empty');
    return await withSpaceWrite(ctx, tx, spaceId, async () => {
        const comment = await findCommentRow(tx, spaceId, reference, commentId);
        if (!isCommentAuthor(comment.author, actor))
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
export async function deleteTaskComment(
    ctx: TaskContext,
    tx: BackendTransaction,
    principal: BackendPrincipal,
    spaceId: string,
    reference: string,
    commentId: string,
    execution?: BackendExecution
): Promise<{
    commentId: string;
}> {
    const { actor, space } = await actorOf(ctx, tx, principal, spaceId, execution);
    return await withSpaceWrite(ctx, tx, spaceId, async () => {
        const comment = await findCommentRow(tx, spaceId, reference, commentId);
        const admin =
            principal.kind === 'client' && (await ctx.store.access.isAdmin(tx, space.teamId, principal.userId));
        if (!admin && !isCommentAuthor(comment.author, actor))
            throw new BackendError('forbidden', 'Only the author or a team admin deletes a comment');
        await tx.execute('DELETE FROM task_comment_edits WHERE "commentId"=$1', [comment.id]);
        await tx.execute('DELETE FROM task_comments WHERE id=$1', [comment.id]);
        return { commentId: comment.id };
    });
}
