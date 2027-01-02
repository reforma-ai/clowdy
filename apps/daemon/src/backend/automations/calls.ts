import { AUTOMATION_PUSH_DELAY_MS, type AutomationAuthor } from '@clowdy/protocol';

import { queryAll, queryOne } from '../database';
import { peopleOfTask } from './taskPeople';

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

/** Who is called about a run: the people of its task, otherwise whoever started it, by hand or through an agent, and otherwise nobody. */
async function peopleToCall(
    tx: BackendTransaction,
    run: Pick<RunRow, 'startedBy' | 'taskId'>
): Promise<readonly string[]> {
    const people = run.taskId === null ? [] : await peopleOfTask(tx, run.taskId);
    if (people.length > 0) return people;
    return run.startedBy === null ? [] : [(JSON.parse(run.startedBy) as AutomationAuthor).userId];
}

/** Puts the run on the lists of its people, with a push a little later, or takes it off. `takePushes` sends none about the same thing twice. */
export async function callPeople(tx: BackendTransaction, run: RunRow, now: number): Promise<void> {
    await tx.execute('UPDATE automation_calls SET since=NULL, "pushAt"=NULL WHERE "runId"=$1', [run.id]);
    if (run.callKey === null) return;
    for (const userId of new Set(await peopleToCall(tx, run))) await callPerson(tx, run, userId, now);
}

async function callPerson(tx: BackendTransaction, run: RunRow, userId: string, now: number): Promise<void> {
    const isFailed = run.finishedAt !== null;
    await tx.execute(
        `INSERT INTO automation_calls ("runId", "userId", since, failed, failures, "pushAt") VALUES ($1,$2,$3,$4,1,$5)
         ON CONFLICT ("runId", "userId") DO UPDATE SET failed=excluded.failed, "pushAt"=excluded."pushAt",
            failures=CASE WHEN automation_calls.failures=0 THEN 1 ELSE automation_calls.failures END,
            since=CASE WHEN automation_calls."dismissedKey"=$6 THEN NULL ELSE excluded.since END`,
        [run.id, userId, run.finishedAt ?? run.askedAt, Number(isFailed), now + AUTOMATION_PUSH_DELAY_MS, run.callKey]
    );
    if (isFailed) await foldFailures(tx, run, userId);
}

/**
 * The people of a task changed: its open calls go to the new ones. Whoever stays keeps their rows as they are. A row that left somebody who is called no more has no
 * failures, so it begins anew when they are called again.
 */
export async function recallPeople(tx: BackendTransaction, taskId: string, now: number): Promise<void> {
    const runs = await queryAll<RunRow>(
        tx,
        'SELECT * FROM automation_runs WHERE "taskId"=$1 AND "callKey" IS NOT NULL ORDER BY position',
        [taskId]
    );
    for (const run of runs) {
        const wanted = new Set(await peopleToCall(tx, run));
        const called = await queryAll<{ userId: string; failures: number }>(
            tx,
            'SELECT "userId", failures FROM automation_calls WHERE "runId"=$1',
            [run.id]
        );
        for (const { userId, failures } of called)
            if (failures > 0 && !wanted.delete(userId))
                await tx.execute(
                    'UPDATE automation_calls SET since=NULL, "pushAt"=NULL, failures=0 WHERE "runId"=$1 AND "userId"=$2',
                    [run.id, userId]
                );
        for (const userId of wanted) await callPerson(tx, run, userId, now);
    }
}

const REFUSED_STARTS = `('line_full','chain_limit')`;

/** Which failures are about the same thing as this one, with the value `$3` stands for. */
function sameFailures(run: RunRow): { where: string; value: string } | undefined {
    if (run.failure === 'line_full' || run.failure === 'chain_limit')
        return { where: 'r.failure=$3', value: run.failure };
    if (run.taskId !== null)
        return { where: `r."taskId"=$3 AND COALESCE(r.failure,'') NOT IN ${REFUSED_STARTS}`, value: run.taskId };
    return run.triggerType === 'schedule' ? { where: 'r."triggerType"=$3', value: 'schedule' } : undefined;
}

/** The failures of one schedule, or about one task, are one row: the newest stands for the others, and counts them. */
async function foldFailures(tx: BackendTransaction, run: RunRow, userId: string): Promise<void> {
    const same = sameFailures(run);
    if (!same) return;
    const open = await queryAll<{ runId: string; failures: number }>(
        tx,
        `SELECT c."runId", c.failures FROM automation_calls c JOIN automation_runs r ON r.id=c."runId"
         WHERE c."userId"=$1 AND c.failed=1 AND c.since IS NOT NULL AND r."automationId"=$2 AND ${same.where}`,
        [userId, run.automationId, same.value]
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

/** Whether a later run of the same automation about the same task, or both about none, succeeded, so nobody is wanted for this failure. */
export const isMended = async (
    tx: BackendTransaction,
    { automationId, position, taskId }: Pick<RunRow, 'automationId' | 'position' | 'taskId'>
): Promise<boolean> =>
    (await queryOne(
        tx,
        `SELECT 1 FROM automation_runs WHERE "automationId"=$1 AND position>$2 AND state='succeeded' AND "taskId" IS NOT DISTINCT FROM $3 LIMIT 1`,
        [automationId, position, taskId]
    )) !== null;

/** A run succeeded: nobody is wanted for the failures before it any more. */
export async function mendEarlier(
    tx: BackendTransaction,
    { automationId, position, taskId }: Pick<RunRow, 'automationId' | 'position' | 'taskId'>
): Promise<void> {
    const earlier = `"automationId"=$1 AND position<$2 AND state='failed' AND "callKey" IS NOT NULL AND "taskId" IS NOT DISTINCT FROM $3`;
    await tx.execute(
        `UPDATE automation_calls SET since=NULL, "pushAt"=NULL WHERE "runId" IN (SELECT id FROM automation_runs WHERE ${earlier})`,
        [automationId, position, taskId]
    );
    await tx.execute(`UPDATE automation_runs SET "callKey"=NULL WHERE ${earlier}`, [automationId, position, taskId]);
}
