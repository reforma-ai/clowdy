import { queryAll } from '../database';
import { recordAuditEvent } from './audit';

import type { BackendPrincipal } from '@clowdy/protocol';
import type { BackendTransaction } from '../database';

/** Why a full-workspace grant ended, as its audit row records it. */
export type WorkspaceRevocationReason =
    | 'owner'
    | 'unshared'
    | 'access-removed'
    | 'membership-removed'
    | 'account-disabled'
    | 'machine-removed';

/**
 * Deletes the full-workspace grants that `where` selects (an internal SQL condition over `machine_workspace_grants g` joined
 * with `machines m`), with one audit row each. A deleted grant is gone for good: restoring the access that ended it restores no
 * grant. Returns the affected machine IDs, so live workspace sessions there can be closed once they exist.
 */
export async function revokeWorkspaceGrants(
    tx: BackendTransaction,
    actor: BackendPrincipal,
    reason: WorkspaceRevocationReason,
    where: string,
    params: string[]
): Promise<string[]> {
    const grants = await queryAll<{
        machineId: string;
        userId: string;
        teamId: string;
    }>(
        tx,
        `SELECT g."machineId", g."userId", g."teamId" FROM machine_workspace_grants g JOIN machines m ON m.id=g."machineId"
            WHERE ${where} ORDER BY g."machineId", g."userId"`,
        [...params]
    );
    for (const grant of grants) {
        await tx.execute('DELETE FROM machine_workspace_grants WHERE "machineId"=$1 AND "userId"=$2', [
            grant.machineId,
            grant.userId,
        ]);
        await recordAuditEvent(tx, actor, 'machine.workspace-revoked', grant.teamId, grant.userId, {
            machineId: grant.machineId,
            reason,
        });
    }
    return [...new Set(grants.map(grant => grant.machineId))];
}

/** The user's machines stop acting in Spaces the user no longer reaches: live claims are released, grants removed. */
export async function revokeSpaceAccess(
    tx: BackendTransaction,
    userId: string,
    spaceIds: string[],
    keepGrants = false
): Promise<void> {
    for (const spaceId of spaceIds) {
        await tx.execute(
            `UPDATE task_claims SET state='released', reason='Machine access revoked', "updatedAt"=$1 WHERE state IN ('pending','accepted')
            AND "machineId" IN (SELECT id FROM machines WHERE "ownerUserId"=$2)
            AND "taskId" IN (SELECT id FROM tasks WHERE "spaceId"=$3)`,
            [Date.now(), userId, spaceId]
        );
        if (!keepGrants)
            await tx.execute(
                'DELETE FROM machine_grants WHERE "spaceId"=$1 AND "machineId" IN (SELECT id FROM machines WHERE "ownerUserId"=$2)',
                [spaceId, userId]
            );
        await tx.execute('UPDATE task_spaces SET revision=revision+1 WHERE "spaceId"=$1', [spaceId]);
    }
}
