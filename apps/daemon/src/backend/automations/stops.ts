import { queryAll } from '../database';

import type { BackendTransaction } from '../database';

/** Writes down that a device must stop a run. It is kept until the device has heard it, whatever becomes of the run, its Space or the access to the device. */
export async function requestStop(
    tx: BackendTransaction,
    run: { id: string; machineId: string },
    reason: string,
    now: number
): Promise<void> {
    await tx.execute(
        `INSERT INTO automation_stops ("runId", "machineId", reason, "requestedAt") VALUES ($1,$2,$3,$4)
         ON CONFLICT ("runId") DO UPDATE SET "requestedAt"=excluded."requestedAt"`,
        [run.id, run.machineId, reason.slice(0, 500), now]
    );
}

/** Before a Space is erased: whatever a device was sent for it is stopped there. */
export async function stopRunsOfSpace(tx: BackendTransaction, spaceId: string, now: number): Promise<void> {
    const sent = await queryAll<{ id: string; machineId: string }>(
        tx,
        'SELECT id, "machineId" FROM automation_runs WHERE "spaceId"=$1 AND "finishedAt" IS NULL AND "sentAt" IS NOT NULL',
        [spaceId]
    );
    for (const run of sent) await requestStop(tx, run, 'The Space was deleted', now);
}
