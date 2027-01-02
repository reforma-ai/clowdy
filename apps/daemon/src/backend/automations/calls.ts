import { AUTOMATION_PUSH_DELAY_MS, type AutomationAuthor } from '@clowdy/protocol';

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

/** Puts the run on the lists of its people, with a push a little later. A push about the same thing is never sent twice. */
export async function callPeople(tx: BackendTransaction, run: RunRow, now: number): Promise<void> {
    await tx.execute('UPDATE automation_calls SET "pushAt"=NULL WHERE "runId"=$1', [run.id]);
    if (run.callKey === null) return;
    for (const userId of new Set(await peopleToCall(tx, run)))
        await tx.execute(
            `INSERT INTO automation_calls ("runId", "userId", "pushAt", shown) VALUES ($1,$2,$3,0)
             ON CONFLICT ("runId", "userId") DO UPDATE SET "pushAt"=excluded."pushAt"
             WHERE automation_calls."pushedKey" IS NULL OR automation_calls."pushedKey"<>$4`,
            [run.id, userId, now + AUTOMATION_PUSH_DELAY_MS, run.callKey]
        );
}
