import { isRemoteGitUrl } from '../../workspace-provisioning/gitRemote';
import { queryAll, queryOne } from '../database';
import { BackendError } from '../errors';
import { nameOf } from '../names';
import { actorOf, authenticateActor, invalid, newId } from './context';

import type { BackendFolder, BackendPrincipal } from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { TaskContext } from './context';

export async function listSpaceFolders(
    ctx: TaskContext,
    tx: BackendTransaction,
    actor: BackendPrincipal,
    spaceId: string
): Promise<BackendFolder[]> {
    await authenticateActor(ctx, tx, actor, spaceId);
    return (
        await queryAll<{ id: string; spaceId: string; name: string; gitUrl: string | null }>(
            tx,
            'SELECT * FROM space_folders WHERE "spaceId"=$1 ORDER BY "createdAt", id',
            [spaceId]
        )
    ).map(row => ({
        id: row.id,
        spaceId: row.spaceId,
        name: row.name,
        git: row.gitUrl ? { url: row.gitUrl } : null,
    }));
}

export async function createSpaceFolder(
    ctx: TaskContext,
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
    const { space } = await actorOf(ctx, tx, actor, spaceId);
    await ctx.store.assertTeamAdmin(tx, actor, space.teamId);
    await ctx.store.assertSpaceWritable(tx, spaceId);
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

export async function updateSpaceFolder(
    ctx: TaskContext,
    tx: BackendTransaction,
    actor: BackendPrincipal,
    spaceId: string,
    folderId: string,
    body: Record<string, unknown>
): Promise<BackendFolder> {
    const { space } = await actorOf(ctx, tx, actor, spaceId);
    await ctx.store.assertTeamAdmin(tx, actor, space.teamId);
    await ctx.store.assertSpaceWritable(tx, spaceId);
    const row = await queryOne<{ id: string; spaceId: string; name: string; gitUrl: string | null }>(
        tx,
        'SELECT id, "spaceId", name, "gitUrl" FROM space_folders WHERE id=$1 AND "spaceId"=$2',
        [folderId, spaceId]
    );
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

export async function deleteSpaceFolder(
    ctx: TaskContext,
    tx: BackendTransaction,
    actor: BackendPrincipal,
    spaceId: string,
    folderId: string
): Promise<{
    folderId: string;
}> {
    const { space } = await actorOf(ctx, tx, actor, spaceId);
    await ctx.store.assertTeamAdmin(tx, actor, space.teamId);
    await ctx.store.assertSpaceWritable(tx, spaceId);
    const deleted = await tx.execute('DELETE FROM space_folders WHERE id=$1 AND "spaceId"=$2', [folderId, spaceId]);
    if (deleted === 0) throw new BackendError('not_found', 'Folder not found');
    return { folderId };
}
