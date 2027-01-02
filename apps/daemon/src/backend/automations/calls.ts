import { AUTOMATION_PUSH_DELAY_MS, type AutomationAuthor } from '@clowdy/protocol';

import { type DatabaseBinding, queryAll, queryOne } from '../database';
import { ASSIGNED_PEOPLE, peopleOfTask } from './taskPeople';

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
const calledFor = (people: readonly string[], startedBy: string | null): readonly string[] =>
    people.length > 0 || startedBy === null ? people : [(JSON.parse(startedBy) as AutomationAuthor).userId];

const peopleToCall = async (tx: BackendTransaction, { taskId, startedBy }: Pick<RunRow, 'startedBy' | 'taskId'>) =>
    calledFor(taskId === null ? [] : await peopleOfTask(tx, taskId), startedBy);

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

interface WrongCalls {
    runId: string;
    /** Who has the run on their list and should not any more. */
    gone: string[];
    /** Who should have it and has not. */
    missing: string[];
}

/** The waiting runs among those `where` names that call the wrong people, the oldest first. One query, since the loop asks it for all runs each time it looks. */
async function wrongCalls(
    tx: BackendTransaction,
    where: string,
    bindings: readonly DatabaseBinding[] = []
): Promise<WrongCalls[]> {
    const waiting = `${where} AND r."callKey" IS NOT NULL AND r."finishedAt" IS NULL`;
    const rows = await queryAll<{
        runId: string;
        position: number;
        startedBy: string | null;
        userId: string | null;
        isCalled: number;
    }>(
        tx,
        `SELECT r.id AS "runId", r.position, r."startedBy", c."userId", 1 AS "isCalled"
            FROM automation_runs r LEFT JOIN automation_calls c ON c."runId"=r.id AND c.since IS NOT NULL WHERE ${waiting}
         UNION ALL
         SELECT r.id, r.position, r."startedBy", a."assigneeId", 0 FROM automation_runs r ${ASSIGNED_PEOPLE} AND ${waiting}`,
        bindings
    );
    const runs = new Map<string, { position: number; starter: string | null; called: string[]; assigned: string[] }>();
    for (const { runId, position, startedBy, userId, isCalled } of rows) {
        const run = runs.get(runId) ?? { position, starter: startedBy, called: [], assigned: [] };
        runs.set(runId, run);
        if (userId !== null) (isCalled ? run.called : run.assigned).push(userId);
    }
    return [...runs]
        .sort(([, a], [, b]) => a.position - b.position)
        .flatMap(([runId, { starter, called, assigned }]) => {
            const wanted = new Set(calledFor(assigned, starter));
            const gone = called.filter(userId => !wanted.delete(userId));
            return gone.length > 0 || wanted.size > 0 ? [{ runId, gone, missing: [...wanted] }] : [];
        });
}

async function recall(tx: BackendTransaction, { runId, gone, missing }: WrongCalls, now: number): Promise<void> {
    for (const userId of gone)
        await tx.execute('UPDATE automation_calls SET since=NULL, "pushAt"=NULL WHERE "runId"=$1 AND "userId"=$2', [
            runId,
            userId,
        ]);
    if (missing.length === 0) return;
    const run = (await queryOne<RunRow>(tx, 'SELECT * FROM automation_runs WHERE id=$1', [runId]))!;
    for (const userId of missing) await callPerson(tx, run, userId, now);
}

/** The people of a task changed: its runs that wait go to the new ones. Whoever stays keeps their rows as they are, and a failure stays with those who were told of it. */
export async function recallPeople(tx: BackendTransaction, taskId: string, now: number): Promise<void> {
    for (const wrong of await wrongCalls(tx, 'r."taskId"=$1', [taskId])) await recall(tx, wrong, now);
}

/** The runs that wait and call the wrong people, since somebody got or lost the access to the Space. */
export const runsToRecall = async (tx: BackendTransaction): Promise<string[]> =>
    (await wrongCalls(tx, 'r."taskId" IS NOT NULL')).map(({ runId }) => runId);

export async function recallRun(tx: BackendTransaction, id: string, now: number): Promise<void> {
    for (const wrong of await wrongCalls(tx, 'r.id=$1', [id])) await recall(tx, wrong, now);
}

/** Whether a task or an event started the run and it failed before any work, for a query that names the runs `r`. A mass change makes many of these at once. */
export const IS_FAILED_START = `(r."triggerType" IN ('task','event') AND r."takenAt" IS NULL)`;
/** Failures of one automation with the same word here are one row of a person: those of its schedules, its starts that failed for one reason, and the others about one subject. */
export const SAME_FAILURES = `CASE WHEN r."triggerType"='schedule' THEN 'schedule' WHEN ${IS_FAILED_START} THEN r.failure ELSE COALESCE(r."subjectKey", r.id) END`;

/** Whether a later run of the same automation about the same subject, or both about none, succeeded, so nobody is wanted for this failure. */
export const isMended = async (
    tx: BackendTransaction,
    { automationId, position, subjectKey }: Pick<RunRow, 'automationId' | 'position' | 'subjectKey'>
): Promise<boolean> =>
    (await queryOne(
        tx,
        `SELECT 1 FROM automation_runs WHERE "automationId"=$1 AND position>$2 AND state='succeeded' AND "subjectKey" IS NOT DISTINCT FROM $3 LIMIT 1`,
        [automationId, position, subjectKey]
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
    { automationId, position, subjectKey }: Pick<RunRow, 'automationId' | 'position' | 'subjectKey'>
) =>
    letGo(tx, '"automationId"=$1 AND position<$2 AND "subjectKey" IS NOT DISTINCT FROM $3', [
        automationId,
        position,
        subjectKey,
    ]);

/** The task is gone, and with it what its failures were about. */
export const forgetFailures = (tx: BackendTransaction, taskId: string) => letGo(tx, '"taskId"=$1', [taskId]);
