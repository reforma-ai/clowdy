import { createHash } from 'node:crypto';

import { spaceAccessSql } from '../access';
import { queryAll, queryOne } from '../database';
import { BackendError } from '../errors';
import { IS_FAILED_START, SAME_FAILURES } from './calls';
import { refusal } from './refusal';
import { runById } from './runs';

import type { AutomationWaitingItem, AutomationWaitingList, AutomationWaitingRevision } from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { BackendAutomationRuns, RunRow } from './runs';

const MAX_ITEMS = 100;
/** Failures stay until somebody does something about them, so only the newest ones are on the list. */
const MAX_FAILURES = 100;
/** A push that could not leave for so long is no news any more. The row stays. */
const LATEST_PUSH_MS = 60 * 60_000;
/** Calls one transaction decides about, so none of them holds up the writes of others. */
const PUSH_STEP = 20;
/** Pushes about runs that one person's phone keeps. An older one makes room. */
const MAX_SHOWN = 30;

/** The one rule of who may see the run of a call, for a query that names the tables `c` and `s`. It asks also whether the account is active. */
const MAY_SEE = spaceAccessSql('c."userId"', 's.id', 's."teamId"');
const CALLS = `FROM automation_calls c JOIN automation_runs r ON r.id=c."runId" JOIN spaces s ON s.id=r."spaceId"`;

interface WaitingRow {
    runId: string;
    since: number;
    failed: number;
    failures: number;
    questionId: string | null;
    revision: number;
    machineId: string;
    spaceName: string;
}

/** A push to one person about one run. `show` is absent for one that is taken away. */
export interface RunPush {
    userId: string;
    run: Pick<RunRow, 'id' | 'spaceId' | 'machineId'>;
    show?: { kind: 'attention' | 'failure'; title: string; spaceName: string };
}

interface PushedCall {
    runId: string;
    userId: string;
    spaceId: string;
    machineId: string;
}

/** What waits for one person, across all Spaces. Who may see a run is asked again each time, so a lost access takes its rows away at once. */
export class BackendAutomationWaiting {
    constructor(
        private readonly runs: BackendAutomationRuns,
        private readonly isOnline: (machineId: string) => boolean,
        private readonly now: () => number = Date.now
    ) {}

    async list(tx: BackendTransaction, userId: string): Promise<AutomationWaitingList> {
        const { waits, failures } = await this.rowsOf(tx, userId);
        const first = waits.slice(0, MAX_ITEMS);
        // With too many rows the work that stands still goes before old failures.
        const shown = [...first, ...failures.slice(0, MAX_ITEMS - first.length)].sort((a, b) => a.since - b.since);
        const items: AutomationWaitingItem[] = [];
        for (const row of shown)
            items.push({
                kind: row.failed === 1 ? 'failed' : row.questionId === null ? 'stopped' : 'question',
                spaceName: row.spaceName,
                since: row.since,
                run: await this.runs.item(tx, (await runById(tx, row.runId))!),
                ...(row.failures > 1 && { failures: row.failures }),
            });
        return { items, ...this.revisionOf([...waits, ...failures]) };
    }

    async revision(tx: BackendTransaction, userId: string): Promise<AutomationWaitingRevision> {
        const { waits, failures } = await this.rowsOf(tx, userId);
        return this.revisionOf([...waits, ...failures]);
    }

    /** Takes a failed run off the list of one person, with the earlier failures its row stands for. */
    async dismiss(tx: BackendTransaction, userId: string, runId: string): Promise<AutomationWaitingRevision> {
        const row = await queryOne<{ failed: number; since: number; automationId: string; same: string }>(
            tx,
            `SELECT c.failed, c.since, r."automationId", ${SAME_FAILURES} AS same ${CALLS} WHERE c."runId"=$1 AND c."userId"=$2 AND c.since IS NOT NULL AND ${MAY_SEE}`,
            [runId, userId]
        );
        if (!row) throw new BackendError('not_found', 'Run not found');
        if (row.failed === 0) throw refusal('run_state', 'The run waits for a person and did not fail');
        await tx.execute(
            `UPDATE automation_calls SET since=NULL, "pushAt"=NULL, "dismissedKey"=(SELECT "callKey" FROM automation_runs WHERE id="runId")
             WHERE "userId"=$1 AND failed=1 AND since<=$2
               AND "runId" IN (SELECT r.id FROM automation_runs r WHERE r."automationId"=$3 AND ${SAME_FAILURES}=$4)`,
            [userId, row.since, row.automationId, row.same]
        );
        return this.revision(tx, userId);
    }

    /* --------------------------------- Pushes -------------------------------- */

    /** When the next push is due. */
    async nextPushAt(tx: BackendTransaction): Promise<number | undefined> {
        const next = await queryOne<{ at: number | null }>(
            tx,
            'SELECT MIN("pushAt") AS at FROM automation_calls WHERE "pushAt" IS NOT NULL'
        );
        return next?.at ?? undefined;
    }

    async hasPushes(tx: BackendTransaction): Promise<boolean> {
        const at = await this.nextPushAt(tx);
        return (at !== undefined && at <= this.now()) || (await this.overPushes(tx, 1)).length > 0;
    }

    /** Pushes that a phone may still show and that are over: nobody is wanted for that any more, or the person may not see the run. */
    private overPushes(tx: BackendTransaction, limit: number): Promise<PushedCall[]> {
        return queryAll<PushedCall>(
            tx,
            `SELECT c."runId", c."userId", r."spaceId", r."machineId" ${CALLS}
             WHERE c."shownAt" IS NOT NULL AND (c.since IS NULL OR c."pushedKey" IS DISTINCT FROM r."callKey" OR NOT ${MAY_SEE}) LIMIT ${limit}`
        );
    }

    /**
     * Some of the pushes to send now and to take away, written down as done before they leave, so a stop of Cloud in between never sends one twice. A person gets a push only
     * for what is on their list at this moment. `hasMore`: to be asked again in another transaction.
     */
    async takePushes(tx: BackendTransaction): Promise<{ pushes: RunPush[]; hasMore: boolean }> {
        const now = this.now();
        const due = await queryAll<
            PushedCall & {
                pushAt: number;
                pushedKey: string | null;
                callKey: string | null;
                failed: number;
                name: string;
                spaceName: string;
                isWanted: number;
                automationId: string;
                /** What its row is about, for a failure. */
                same: string;
                isFailedStart: number;
            }
        >(
            tx,
            `SELECT c."runId", c."userId", c."pushAt", c."pushedKey", c.failed, r."callKey", r.name, r."spaceId", r."machineId",
                    s.name AS "spaceName", CASE WHEN c.since IS NOT NULL AND ${MAY_SEE} THEN 1 ELSE 0 END AS "isWanted",
                    r."automationId", ${SAME_FAILURES} AS same,
                    CASE WHEN c.failed=1 AND ${IS_FAILED_START} THEN 1 ELSE 0 END AS "isFailedStart"
             ${CALLS} WHERE c."pushAt"<=$1 ORDER BY c."pushAt" LIMIT ${PUSH_STEP}`,
            [now]
        );
        const pushes: RunPush[] = [];
        const told = new Set<string>();
        /** Starts that fail for one reason are one row, and one push as long as it is there. */
        const isToldOf = async ({ userId, automationId, same, isFailedStart }: (typeof due)[number]) =>
            isFailedStart === 1 &&
            (await queryOne(
                tx,
                `SELECT 1 ${CALLS} WHERE c."userId"=$1 AND c.since IS NOT NULL AND c."pushedKey"=r."callKey"
                    AND r."automationId"=$2 AND ${IS_FAILED_START} AND ${SAME_FAILURES}=$3 LIMIT 1`,
                [userId, automationId, same]
            )) !== null;
        /** What the phone shows about earlier failures of the same row. The new one stands for them, as on the list. */
        const shownBefore = ({ runId, userId, automationId, same }: (typeof due)[number]) =>
            queryAll<PushedCall>(
                tx,
                `SELECT c."runId", c."userId", r."spaceId", r."machineId" ${CALLS}
                 WHERE c."userId"=$1 AND c."shownAt" IS NOT NULL AND c.failed=1 AND c."runId"<>$2 AND r."automationId"=$3 AND ${SAME_FAILURES}=$4`,
                [userId, runId, automationId, same]
            );
        const replaced: PushedCall[] = [];
        for (const call of due) {
            if (await isToldOf(call)) {
                await tx.execute('UPDATE automation_calls SET "pushAt"=NULL WHERE "runId"=$1 AND "userId"=$2', [
                    call.runId,
                    call.userId,
                ]);
                continue;
            }
            const isNews =
                call.isWanted === 1 && call.pushedKey !== call.callKey && now - call.pushAt <= LATEST_PUSH_MS;
            await tx.execute(
                `UPDATE automation_calls SET "pushAt"=NULL, "pushedKey"=$3, "shownAt"=${isNews ? '$4' : 'COALESCE("shownAt",$4)'}
                 WHERE "runId"=$1 AND "userId"=$2`,
                [call.runId, call.userId, call.isWanted === 1 ? call.callKey : call.pushedKey, isNews ? now : null]
            );
            if (!isNews) continue;
            told.add(call.userId);
            if (call.failed === 1) replaced.push(...(await shownBefore(call)));
            pushes.push({
                ...pushTo(call),
                show: {
                    kind: call.failed === 1 ? 'failure' : 'attention',
                    title: call.name,
                    spaceName: call.spaceName,
                },
            });
        }
        // After the new ones: a push about the next question takes the place of the one before.
        const over = await this.overPushes(tx, PUSH_STEP);
        const hasMore = due.length === PUSH_STEP || over.length === PUSH_STEP;
        for (const userId of told)
            over.push(
                ...(await queryAll<PushedCall>(
                    tx,
                    `SELECT c."runId", c."userId", r."spaceId", r."machineId" ${CALLS}
                     WHERE c."userId"=$1 AND c."shownAt" IS NOT NULL ORDER BY c."shownAt" DESC, c."runId" LIMIT ${PUSH_STEP} OFFSET ${MAX_SHOWN}`,
                    [userId]
                ))
            );
        const gone = new Map([...over, ...replaced].map(call => [`${call.runId} ${call.userId}`, call]));
        for (const call of gone.values()) {
            await tx.execute('UPDATE automation_calls SET "shownAt"=NULL WHERE "runId"=$1 AND "userId"=$2', [
                call.runId,
                call.userId,
            ]);
            pushes.push(pushTo(call));
        }
        return { pushes, hasMore };
    }

    /* ---------------------------------- Rows --------------------------------- */

    private async rowsOf(tx: BackendTransaction, userId: string): Promise<Record<'waits' | 'failures', WaitingRow[]>> {
        const fields = `c."runId", c.since, c.failed, r."questionId", r.revision, r."machineId", r.position, s.name AS "spaceName"`;
        const open = `${CALLS} WHERE c."userId"=$1 AND c.since IS NOT NULL AND ${MAY_SEE}`;
        const same = `PARTITION BY r."automationId", ${SAME_FAILURES}`;
        return {
            waits: await queryAll<WaitingRow>(
                tx,
                `SELECT ${fields}, 1 AS failures ${open} AND c.failed=0 ORDER BY c.since, c."runId"`,
                [userId]
            ),
            // The newest of the same failures stands for the others, and counts them.
            failures: await queryAll<WaitingRow>(
                tx,
                `SELECT * FROM (
                    SELECT ${fields}, COUNT(*) OVER (${same}) AS failures,
                        ROW_NUMBER() OVER (${same} ORDER BY c.since DESC, r.position DESC) AS place ${open} AND c.failed=1
                 ) AS f WHERE place=1 ORDER BY since DESC, position DESC LIMIT ${MAX_FAILURES}`,
                [userId]
            ),
        };
    }

    private revisionOf(rows: readonly WaitingRow[]): AutomationWaitingRevision {
        const state = rows.map(({ runId, revision, failures, spaceName, machineId }) => [
            runId,
            revision,
            failures,
            spaceName,
            this.isOnline(machineId),
        ]);
        const revision = createHash('sha256').update(JSON.stringify(state)).digest('base64url').slice(0, 22);
        return { revision, count: rows.length };
    }
}

const pushTo = ({ runId, userId, spaceId, machineId }: PushedCall): RunPush => ({
    userId,
    run: { id: runId, spaceId, machineId },
});
