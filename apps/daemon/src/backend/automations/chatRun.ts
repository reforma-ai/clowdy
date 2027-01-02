import type { BackendTransaction } from '../database';

/**
 * Whether a chat of a device is one of a run of an automation there, in this Space and of an automation that was not removed. A chat is the run's once the device reported it
 * with the run, also after that run ended, since people may go on in it. One that was just opened is not reported yet, so until the run ends the device may name the run
 * itself (`runId`).
 */
export async function isChatOfRun(
    tx: BackendTransaction,
    { machineId, spaceId, chatId, runId }: { machineId: string; spaceId: string; chatId: string; runId?: string }
): Promise<boolean> {
    const found = await tx.one(
        `SELECT 1 FROM automation_runs r JOIN automations a ON a.id=r."automationId"
         WHERE r."machineId"=$1 AND r."spaceId"=$2 AND a."deletedAt" IS NULL AND (
            r.id IN (SELECT c."runId" FROM automation_chats c WHERE c."machineId"=$1 AND c."chatId"=$3)
            OR (r.id=$4 AND r."sentAt" IS NOT NULL AND r."finishedAt" IS NULL)
         )`,
        [machineId, spaceId, chatId, runId ?? '']
    );
    return Boolean(found);
}
