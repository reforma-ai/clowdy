import { MAX_PREVIOUS_FOLDER_ADDRESSES, repositoryIdentityOf } from '@clowdy/protocol';

import { isRemoteGitUrl } from '../../workspace-provisioning/gitRemote';
import { queryAll, queryOne } from '../database';
import { BackendError } from '../errors';
import { nameOf } from '../names';
import { actorOf, authenticateActor, invalid, newId } from './context';

import type { BackendFolder, BackendPrincipal } from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { TaskContext } from './context';

interface FolderRow {
    id: string;
    spaceId: string;
    name: string;
    gitUrl: string | null;
}

const folderOf = ({ id, spaceId, name, gitUrl }: FolderRow, previous: string[]): BackendFolder => ({
    id,
    spaceId,
    name,
    git: gitUrl ? { url: gitUrl, previous } : null,
});

/** The folders of a Space with the former addresses of each. The caller has checked who asks. */
export async function readSpaceFolders(tx: BackendTransaction, spaceId: string): Promise<BackendFolder[]> {
    const rows = await queryAll<FolderRow>(
        tx,
        'SELECT id, "spaceId", name, "gitUrl" FROM space_folders WHERE "spaceId"=$1 ORDER BY "createdAt", id',
        [spaceId]
    );
    const former = await queryAll<{ folderId: string; gitUrl: string }>(
        tx,
        `SELECT "folderId", "gitUrl" FROM space_folder_addresses
         WHERE "folderId" IN (SELECT id FROM space_folders WHERE "spaceId"=$1) ORDER BY "replacedAt" DESC, "gitUrl"`,
        [spaceId]
    );
    return rows.map(row =>
        folderOf(
            row,
            former.filter(({ folderId }) => folderId === row.id).map(({ gitUrl }) => gitUrl)
        )
    );
}

const formerAddresses = async (tx: BackendTransaction, folderId: string): Promise<string[]> =>
    (
        await queryAll<{ gitUrl: string }>(
            tx,
            'SELECT "gitUrl" FROM space_folder_addresses WHERE "folderId"=$1 ORDER BY "replacedAt" DESC, "gitUrl"',
            [folderId]
        )
    ).map(({ gitUrl }) => gitUrl);

/** Keeps the address a folder leaves, without the ones that name the repository it has now. */
async function rememberAddress(tx: BackendTransaction, folderId: string, left: string, now: string | null) {
    const identity = now && repositoryIdentityOf(now);
    const kept = [left, ...(await formerAddresses(tx, folderId))].filter(
        (url, index, all) => all.indexOf(url) === index && (!identity || repositoryIdentityOf(url) !== identity)
    );
    await tx.execute('DELETE FROM space_folder_addresses WHERE "folderId"=$1', [folderId]);
    const at = Date.now();
    for (const [index, url] of kept.slice(0, MAX_PREVIOUS_FOLDER_ADDRESSES).entries())
        await tx.execute('INSERT INTO space_folder_addresses ("folderId","gitUrl","replacedAt") VALUES ($1,$2,$3)', [
            folderId,
            url,
            at - index,
        ]);
}

/** The folder that left this repository for another address, when none has the repository now. */
function folderThatHad(folders: readonly BackendFolder[], gitUrl: string): BackendFolder | undefined {
    const identity = repositoryIdentityOf(gitUrl);
    const isSame = (url: string) => identity !== undefined && repositoryIdentityOf(url) === identity;
    if (folders.some(({ git }) => git && isSame(git.url))) return undefined;
    return folders.find(({ git }) => git?.previous?.some(isSame));
}

export async function listSpaceFolders(
    ctx: TaskContext,
    tx: BackendTransaction,
    actor: BackendPrincipal,
    spaceId: string
): Promise<BackendFolder[]> {
    await authenticateActor(ctx, tx, actor, spaceId);
    return readSpaceFolders(tx, spaceId);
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
    await ctx.store.assertSpaceExists(tx, spaceId);
    // A device reports a clone that has not followed its folder to the new address yet: it is that folder, and no other one.
    const moved = gitUrl && folderThatHad(await readSpaceFolders(tx, spaceId), gitUrl);
    if (moved) return moved;
    const row = { id: newId('fld'), spaceId, name, gitUrl };
    await tx.execute('INSERT INTO space_folders (id,"spaceId",name,"gitUrl","createdAt") VALUES ($1,$2,$3,$4,$5)', [
        row.id,
        spaceId,
        name,
        gitUrl,
        Date.now(),
    ]);
    return folderOf(row, []);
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
    await ctx.store.assertSpaceExists(tx, spaceId);
    const row = await queryOne<FolderRow>(
        tx,
        'SELECT id, "spaceId", name, "gitUrl" FROM space_folders WHERE id=$1 AND "spaceId"=$2',
        [folderId, spaceId]
    );
    if (!row) throw new BackendError('not_found', 'Folder not found');
    const nextName = body.name !== undefined ? nameOf(body.name as string) : row.name;
    const isChosen = body.replacesGitUrl !== undefined;
    if (isChosen && body.replacesGitUrl !== row.gitUrl)
        throw new BackendError('conflict', 'The repository of this folder was changed meanwhile');
    let nextGitUrl = row.gitUrl;
    if (body.gitUrl !== undefined) {
        if (body.gitUrl !== null && !isRemoteGitUrl(body.gitUrl))
            throw invalid('The Git URL must be an HTTPS or SSH remote without credentials');
        if (isChosen) nextGitUrl = body.gitUrl;
        else if (body.gitUrl !== null && row.gitUrl === null) {
            // A device reports the clone it has. That gives an address to a folder without one, and never changes it for the team: the clone may be a fork, or not have followed yet.
            const identity = repositoryIdentityOf(body.gitUrl);
            const isFormer = (await formerAddresses(tx, folderId)).some(url => repositoryIdentityOf(url) === identity);
            if (!isFormer) nextGitUrl = body.gitUrl;
        }
    }
    if (row.gitUrl && nextGitUrl !== row.gitUrl) await rememberAddress(tx, folderId, row.gitUrl, nextGitUrl);
    await tx.execute('UPDATE space_folders SET name=$1, "gitUrl"=$2 WHERE id=$3 AND "spaceId"=$4', [
        nextName,
        nextGitUrl,
        folderId,
        spaceId,
    ]);
    return folderOf({ ...row, name: nextName, gitUrl: nextGitUrl }, await formerAddresses(tx, folderId));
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
    await ctx.store.assertSpaceExists(tx, spaceId);
    await tx.execute(
        'DELETE FROM space_folder_addresses WHERE "folderId" IN (SELECT id FROM space_folders WHERE id=$1 AND "spaceId"=$2)',
        [folderId, spaceId]
    );
    const deleted = await tx.execute('DELETE FROM space_folders WHERE id=$1 AND "spaceId"=$2', [folderId, spaceId]);
    if (deleted === 0) throw new BackendError('not_found', 'Folder not found');
    return { folderId };
}
