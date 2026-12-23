import type { BackendTransaction } from '../database';

/** The user's machines stop acting in Spaces the user no longer reaches: live claims are released. */
export async function revokeSpaceAccess(tx: BackendTransaction, userId: string, spaceIds: string[]): Promise<void> {
    for (const spaceId of spaceIds) {
        await tx.execute(
            `UPDATE task_claims SET state='released', reason='Machine access revoked', "updatedAt"=$1 WHERE state IN ('pending','accepted')
            AND "machineId" IN (SELECT id FROM machines WHERE "ownerUserId"=$2)
            AND "taskId" IN (SELECT id FROM tasks WHERE "spaceId"=$3)`,
            [Date.now(), userId, spaceId]
        );
        await tx.execute('UPDATE task_spaces SET revision=revision+1 WHERE "spaceId"=$1', [spaceId]);
    }
}
