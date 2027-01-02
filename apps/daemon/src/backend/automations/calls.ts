import { AUTOMATION_PUSH_DELAY_MS, type AutomationAuthor } from '@clowdy/protocol';

import { queryAll, queryOne } from '../database';

import type { BackendTransaction } from '../database';
import type { RunRow } from './runs';

/**
 * What a run wants a person for now, and since when, as one word that is different for the next question or failure. Nothing while it works, while Cloud has the answer, and
 * once somebody asked to cancel it.
 */
export function callKeyOf(
    run: Pick<RunRow, 'state' | 'finishedAt' | 'cancelRequestedAt' | 'askedAt' | 'questionId' | 'answerId'>
): string | null {
    if (run.finishedAt !== null) return run.state === 'failed' ? `failed:${run.finishedAt}` : null;
    if (run.cancelRequestedAt !== null || run.askedAt === null || run.answerId !== null) return null;
    return run.questionId === null ? `stopped:${run.askedAt}` : `question:${run.questionId}`;
}

/** Who is called about a run: whoever started it, by hand or through an agent, and nobody for a schedule. The people of a task come here with the task trigger. */
async function peopleToCall(_tx: BackendTransaction, run: Pick<RunRow, 'startedBy'>): Promise<string[]> {
    return run.startedBy === null ? [] : [(JSON.parse(run.startedBy) as AutomationAuthor).userId];
}

/** Puts the run on the lists of its people, with a push a little later, or takes it off. `takePushes` sends none about the same thing twice. */
export async function callPeople(tx: BackendTransaction, run: RunRow, now: number): Promise<void> {
    await tx.execute('UPDATE automation_calls SET since=NULL, "pushAt"=NULL WHERE "runId"=$1', [run.id]);
    if (run.callKey === null) return;
    const isFailed = run.finishedAt !== null;
    for (const userId of new Set(await peopleToCall(tx, run))) {
        await tx.execute(
            `INSERT INTO automation_calls ("runId", "userId", since, failed, failures, "pushAt") VALUES ($1,$2,$3,$4,1,$5)
             ON CONFLICT ("runId", "userId") DO UPDATE SET failed=excluded.failed, "pushAt"=excluded."pushAt",
                since=CASE WHEN automation_calls."dismissedKey"=$6 THEN NULL ELSE excluded.since END`,
            [
                run.id,
                userId,
                run.finishedAt ?? run.askedAt,
                Number(isFailed),
                now + AUTOMATION_PUSH_DELAY_MS,
                run.callKey,
            ]
        );
        if (isFailed && run.triggerType === 'schedule') await foldFailures(tx, run, userId);
    }
}

/** The failures of one schedule are one row: the newest stands for the others, and counts them. */
async function foldFailures(tx: BackendTransaction, run: RunRow, userId: string): Promise<void> {
    const open = await queryAll<{ runId: string; failures: number }>(
        tx,
        `SELECT c."runId", c.failures FROM automation_calls c JOIN automation_runs r ON r.id=c."runId"
         WHERE c."userId"=$1 AND c.failed=1 AND c.since IS NOT NULL AND r."automationId"=$2 AND r."triggerType"='schedule'`,
        [userId, run.automationId]
    );
    if (!open.some(({ runId }) => runId === run.id)) return;
    for (const { runId, failures } of open) {
        if (runId === run.id) continue;
        await tx.execute('UPDATE automation_calls SET since=NULL WHERE "runId"=$1 AND "userId"=$2', [runId, userId]);
        await tx.execute('UPDATE automation_calls SET failures=failures+$3 WHERE "runId"=$1 AND "userId"=$2', [
            run.id,
            userId,
            failures,
        ]);
    }
}

/** Whether a later run of the same automation succeeded, so nobody is wanted for this failure. */
export const isMended = async (
    tx: BackendTransaction,
    { automationId, position }: Pick<RunRow, 'automationId' | 'position'>
): Promise<boolean> =>
    (await queryOne(
        tx,
        `SELECT 1 FROM automation_runs WHERE "automationId"=$1 AND position>$2 AND state='succeeded' LIMIT 1`,
        [automationId, position]
    )) !== null;

/** A run succeeded: nobody is wanted for the failures before it any more. */
export async function mendEarlier(
    tx: BackendTransaction,
    { automationId, position }: Pick<RunRow, 'automationId' | 'position'>
): Promise<void> {
    const earlier = `"automationId"=$1 AND position<$2 AND state='failed' AND "callKey" IS NOT NULL`;
    await tx.execute(
        `UPDATE automation_calls SET since=NULL, "pushAt"=NULL WHERE "runId" IN (SELECT id FROM automation_runs WHERE ${earlier})`,
        [automationId, position]
    );
    await tx.execute(`UPDATE automation_runs SET "callKey"=NULL WHERE ${earlier}`, [automationId, position]);
}
