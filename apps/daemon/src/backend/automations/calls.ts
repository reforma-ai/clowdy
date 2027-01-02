import { AUTOMATION_PUSH_DELAY_MS, type AutomationAuthor } from '@clowdy/protocol';

import { type DatabaseBinding, queryAll, queryOne } from '../database';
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
    await tx.execute(
        `INSERT INTO automation_calls ("runId", "userId", since, failed, "pushAt") VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT ("runId", "userId") DO UPDATE SET failed=excluded.failed, "pushAt"=excluded."pushAt",
            since=CASE WHEN automation_calls."dismissedKey"=$6 THEN NULL ELSE excluded.since END`,
        [
            run.id,
            userId,
            run.finishedAt ?? run.askedAt,
            Number(run.finishedAt !== null),
            now + AUTOMATION_PUSH_DELAY_MS,
            run.callKey,
        ]
    );
}

const WAITING = '"callKey" IS NOT NULL AND "finishedAt" IS NULL';

/** Who has a run on their list and should not any more, and who should and has not. */
async function wrongCalls(tx: BackendTransaction, run: RunRow): Promise<Record<'gone' | 'missing', string[]>> {
    const wanted = new Set(await peopleToCall(tx, run));
    const called = await queryAll<{ userId: string }>(
        tx,
        'SELECT "userId" FROM automation_calls WHERE "runId"=$1 AND since IS NOT NULL',
        [run.id]
    );
    const gone = called.map(({ userId }) => userId).filter(userId => !wanted.delete(userId));
    return { gone, missing: [...wanted] };
}

async function recall(tx: BackendTransaction, run: RunRow, now: number): Promise<void> {
    const { gone, missing } = await wrongCalls(tx, run);
    for (const userId of gone)
        await tx.execute('UPDATE automation_calls SET since=NULL, "pushAt"=NULL WHERE "runId"=$1 AND "userId"=$2', [
            run.id,
            userId,
        ]);
    for (const userId of missing) await callPerson(tx, run, userId, now);
}

/** The people of a task changed: its runs that wait go to the new ones. Whoever stays keeps their rows as they are, and a failure stays with those who were told of it. */
export async function recallPeople(tx: BackendTransaction, taskId: string, now: number): Promise<void> {
    for (const run of await queryAll<RunRow>(
        tx,
        `SELECT * FROM automation_runs WHERE "taskId"=$1 AND ${WAITING} ORDER BY position`,
        [taskId]
    ))
        await recall(tx, run, now);
}

/** The runs that wait and call the wrong people, since somebody got or lost the access to the Space. */
export async function runsToRecall(tx: BackendTransaction): Promise<string[]> {
    const ids: string[] = [];
    for (const run of await queryAll<RunRow>(
        tx,
        `SELECT * FROM automation_runs WHERE "taskId" IS NOT NULL AND ${WAITING} ORDER BY position`
    )) {
        const { gone, missing } = await wrongCalls(tx, run);
        if (gone.length > 0 || missing.length > 0) ids.push(run.id);
    }
    return ids;
}

export async function recallRun(tx: BackendTransaction, id: string, now: number): Promise<void> {
    const run = await queryOne<RunRow>(tx, `SELECT * FROM automation_runs WHERE id=$1 AND ${WAITING}`, [id]);
    if (run) await recall(tx, run, now);
}

/** Whether a task began to fit and the run failed before any work, for a query that names the runs `r`. A mass change makes many of these at once. */
export const IS_FAILED_START = `(r."triggerType"='task' AND r."takenAt" IS NULL)`;
/** Failures of one automation with the same word here are one row of a person: those of its schedules, its starts that failed for one reason, and the others about one task. */
export const SAME_FAILURES = `CASE WHEN r."triggerType"='schedule' THEN 'schedule' WHEN ${IS_FAILED_START} THEN r.failure ELSE COALESCE(r."taskId", r.id) END`;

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

/** Nobody is wanted any more for the failed runs that `where` names. */
async function letGo(tx: BackendTransaction, where: string, bindings: readonly DatabaseBinding[]): Promise<void> {
    const failed = `${where} AND state='failed' AND "callKey" IS NOT NULL`;
    await tx.execute(
        `UPDATE automation_calls SET since=NULL, "pushAt"=NULL WHERE "runId" IN (SELECT id FROM automation_runs WHERE ${failed})`,
        bindings
    );
    await tx.execute(`UPDATE automation_runs SET "callKey"=NULL WHERE ${failed}`, bindings);
}

/** A run succeeded, which makes up for the failures before it. */
export const mendEarlier = (
    tx: BackendTransaction,
    { automationId, position, taskId }: Pick<RunRow, 'automationId' | 'position' | 'taskId'>
) =>
    letGo(tx, '"automationId"=$1 AND position<$2 AND "taskId" IS NOT DISTINCT FROM $3', [
        automationId,
        position,
        taskId,
    ]);

/** The task is gone, and with it what its failures were about. */
export const forgetFailures = (tx: BackendTransaction, taskId: string) => letGo(tx, '"taskId"=$1', [taskId]);
