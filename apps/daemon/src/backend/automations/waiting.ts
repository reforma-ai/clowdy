import { createHash } from 'node:crypto';

import { queryAll, queryOne } from '../database';
import { BackendError } from '../errors';
import { refusal } from './refusal';

import type {
    AutomationRunReport,
    AutomationWaitingItem,
    AutomationWaitingList,
    AutomationWaitingRevision,
} from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { BackendStore } from '../store';
import type { BackendAutomationRuns, RunRow } from './runs';

const MAX_ITEMS = 100;
/** A push that could not leave for so long is no news any more. The row stays. */
const LATEST_PUSH_MS = 60 * 60_000;

interface CallRow {
    runId: string;
    userId: string;
    pushAt: number | null;
    /** What the last push was about, also when none was sent. */
    pushedKey: string | null;
    /** Whether a phone may still show that push. */
    shown: number;
}

interface CalledRun extends RunRow {
    /** A later run of the automation succeeded. */
    isMended: number;
}

interface WaitingRow {
    kind: AutomationWaitingItem['kind'];
    since: number;
    run: CalledRun;
    /** With the earlier failures of the same schedule. */
    runs: CalledRun[];
}

/** A push to one person about one run. `show` is absent for one that is taken away. */
export interface RunPush {
    userId: string;
    run: Pick<RunRow, 'id' | 'spaceId' | 'machineId'>;
    show?: { kind: 'attention' | 'failure'; title: string; spaceName: string };
}

const kindOf = (run: RunRow): AutomationWaitingItem['kind'] =>
    run.finishedAt !== null ? 'failed' : run.questionId === null ? 'stopped' : 'question';

/** What waits for one person, across all Spaces. Who may see a run is asked again each time, so a lost access takes its rows away at once. */
export class BackendAutomationWaiting {
    constructor(
        private readonly store: BackendStore,
        private readonly runs: BackendAutomationRuns,
        private readonly isOnline: (machineId: string) => boolean,
        private readonly now: () => number = Date.now
    ) {}

    async list(tx: BackendTransaction, userId: string): Promise<AutomationWaitingList> {
        const rows = await this.rowsOf(tx, userId);
        const names = await this.spaceNames(tx, rows);
        const items: AutomationWaitingItem[] = [];
        for (const { kind, since, run, runs } of rows.slice(0, MAX_ITEMS))
            items.push({
                kind,
                spaceName: names.get(run.spaceId)!,
                since,
                run: await this.runs.item(tx, run),
                ...(runs.length > 1 && { failures: runs.length }),
            });
        return { items, ...this.revisionOf(rows, names) };
    }

    async revision(tx: BackendTransaction, userId: string): Promise<AutomationWaitingRevision> {
        const rows = await this.rowsOf(tx, userId);
        return this.revisionOf(rows, await this.spaceNames(tx, rows));
    }

    /** Takes a failed run off the list of one person, with the earlier failures its row stands for. */
    async dismiss(tx: BackendTransaction, userId: string, runId: string): Promise<AutomationWaitingRevision> {
        const row = (await this.rowsOf(tx, userId)).find(({ runs }) => runs.some(({ id }) => id === runId));
        if (!row) throw new BackendError('not_found', 'Run not found');
        if (row.kind !== 'failed') throw refusal('run_state', 'The run waits for a person and did not fail');
        for (const { id, callKey } of row.runs)
            await tx.execute('UPDATE automation_calls SET "dismissedKey"=$3 WHERE "runId"=$1 AND "userId"=$2', [
                id,
                userId,
                callKey,
            ]);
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
        return (await this.decidePushes(tx)).length > 0;
    }

    /**
     * The pushes to send now and the ones to take away, written down as done before they leave, so a stop of Cloud in between never sends one twice. A person gets a push only
     * for what is on their list at this moment.
     */
    async takePushes(tx: BackendTransaction): Promise<RunPush[]> {
        const pushes: RunPush[] = [];
        for (const { call, isShown, show, pushAt, pushedKey } of await this.decidePushes(tx)) {
            const { runId, userId } = call;
            await tx.execute(
                `UPDATE automation_calls SET shown=$3, "pushAt"=$4, "pushedKey"=$5 WHERE "runId"=$1 AND "userId"=$2`,
                [runId, userId, Number(isShown || show !== undefined), pushAt, pushedKey]
            );
            // A push about the next question takes the place of the one before.
            if (!show && (isShown || call.shown === 0)) continue;
            const run = (await queryOne<Pick<RunRow, 'id' | 'spaceId' | 'machineId'>>(
                tx,
                'SELECT id, "spaceId", "machineId" FROM automation_runs WHERE id=$1',
                [runId]
            ))!;
            pushes.push({ userId, run, ...(show && { show }) });
        }
        return pushes;
    }

    /** Every call about which something has to be written down now. */
    private async decidePushes(tx: BackendTransaction) {
        const now = this.now();
        const calls = await queryAll<CallRow>(
            tx,
            'SELECT "runId", "userId", "pushAt", "pushedKey", shown FROM automation_calls WHERE shown=1 OR "pushAt"<=$1 ORDER BY "userId"',
            [now]
        );
        const decided: {
            call: CallRow;
            isShown: boolean;
            show?: RunPush['show'];
            pushAt: number | null;
            pushedKey: string | null;
        }[] = [];
        const visible = new Map<string, Map<string, CalledRun>>();
        for (const call of calls) {
            if (!visible.has(call.userId)) {
                const rows = await this.rowsOf(tx, call.userId);
                visible.set(call.userId, new Map(rows.flatMap(({ runs }) => runs.map(run => [run.id, run] as const))));
            }
            const run = visible.get(call.userId)!.get(call.runId);
            const isDue = call.pushAt !== null && call.pushAt <= now;
            const isShown = call.shown === 1 && run?.callKey === call.pushedKey;
            if (!isDue && isShown) continue;
            const isNews = isDue && now - call.pushAt! <= LATEST_PUSH_MS && run?.callKey !== call.pushedKey;
            decided.push({
                call,
                isShown,
                ...(isNews && run && { show: await this.pushOf(tx, run) }),
                pushAt: isDue ? null : call.pushAt,
                pushedKey: isDue && run ? run.callKey : call.pushedKey,
            });
        }
        return decided;
    }

    private async pushOf(tx: BackendTransaction, run: CalledRun): Promise<RunPush['show']> {
        const kind = kindOf(run);
        const space = (await queryOne<{ name: string; isPersonal: number }>(
            tx,
            `SELECT name, CASE WHEN EXISTS (SELECT 1 FROM personal_organizations p WHERE p."teamId"=s."teamId") THEN 1 ELSE 0 END AS "isPersonal"
             FROM spaces s WHERE id=$1`,
            [run.spaceId]
        ))!;
        // In a Personal organization the chats of a run are the person's own, and their device tells about a question or a failed turn by itself.
        if (space.isPersonal === 1 && (kind === 'question' || (kind === 'failed' && hasFailedInChat(run))))
            return undefined;
        return { kind: kind === 'failed' ? 'failure' : 'attention', title: run.name, spaceName: space.name };
    }

    /* ---------------------------------- Rows --------------------------------- */

    /** The longest wait first. */
    private async rowsOf(tx: BackendTransaction, userId: string): Promise<WaitingRow[]> {
        if (!(await this.store.isActiveUser(tx, userId))) return [];
        const called = await queryAll<CalledRun>(
            tx,
            `SELECT r.*, CASE WHEN r.state='failed' AND EXISTS (SELECT 1 FROM automation_runs o
                        WHERE o."automationId"=r."automationId" AND o.position>r.position AND o.state='succeeded') THEN 1 ELSE 0 END AS "isMended"
             FROM automation_calls c JOIN automation_runs r ON r.id=c."runId"
             WHERE c."userId"=$1 AND r."callKey" IS NOT NULL AND (c."dismissedKey" IS NULL OR c."dismissedKey"<>r."callKey")
             ORDER BY r.position DESC`,
            [userId]
        );
        const access = new Map<string, boolean>();
        const rows: WaitingRow[] = [];
        const failures = new Map<string, WaitingRow>();
        for (const run of called) {
            if (run.isMended === 1) continue;
            if (!access.has(run.spaceId))
                access.set(run.spaceId, await this.store.access.canUseSpace(tx, run.spaceId, userId));
            if (!access.get(run.spaceId)) continue;
            const kind = kindOf(run);
            const isRepeated = kind === 'failed' && run.triggerType === 'schedule';
            const newest = isRepeated ? failures.get(run.automationId) : undefined;
            if (newest) {
                newest.runs.push(run);
                continue;
            }
            const row = { kind, since: run.finishedAt ?? run.askedAt!, run, runs: [run] };
            if (isRepeated) failures.set(run.automationId, row);
            rows.push(row);
        }
        return rows.sort((a, b) => a.since - b.since);
    }

    private async spaceNames(tx: BackendTransaction, rows: readonly WaitingRow[]): Promise<Map<string, string>> {
        const names = new Map<string, string>();
        for (const { run } of rows)
            if (!names.has(run.spaceId)) {
                const space = await queryOne<{ name: string }>(tx, 'SELECT name FROM spaces WHERE id=$1', [
                    run.spaceId,
                ]);
                names.set(run.spaceId, space!.name);
            }
        return names;
    }

    private revisionOf(rows: readonly WaitingRow[], names: ReadonlyMap<string, string>): AutomationWaitingRevision {
        const state = rows.map(({ run, runs }) => [
            run.id,
            run.revision,
            runs.length,
            names.get(run.spaceId),
            this.isOnline(run.machineId),
        ]);
        const revision = createHash('sha256').update(JSON.stringify(state)).digest('base64url').slice(0, 22);
        return { revision, count: rows.length };
    }
}

/** Whether the run failed in the work of an agent, and not in a script. */
function hasFailedInChat(run: RunRow): boolean {
    const steps = run.report === null ? [] : (JSON.parse(run.report) as AutomationRunReport).steps;
    return steps.some(({ kind, state }) => kind === 'agent' && state === 'failed');
}
