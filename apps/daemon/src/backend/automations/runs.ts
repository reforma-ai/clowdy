import { randomUUID } from 'node:crypto';
import {
    AUTOMATION_RUN_RETENTION_DAYS,
    AUTOMATION_START_WINDOW_MS,
    flattenAutomationSteps,
    isTerminalAutomationRunState,
    MAX_PARALLEL_AUTOMATION_RUNS,
} from '@clowdy/protocol';

import { type DatabaseBinding, queryAll, queryOne } from '../database';
import { BackendError } from '../errors';
import {
    automationOf,
    type BackendAutomationStore,
    grow,
    isVerified,
    type StoredVersion,
    versionOf,
} from './automations';
import { missingPlace, placesOf, shown } from './places';
import { refusal } from './refusal';
import { fire } from './schedule';
import { requestStop } from './stops';

import type {
    AutomationAuthor,
    AutomationListItem,
    AutomationRunDetail,
    AutomationRunFailure,
    AutomationRunFilter,
    AutomationRunListItem,
    AutomationRunReport,
    AutomationRunState,
    AutomationRunsList,
    AutomationRunTrigger,
    AutomationRunWait,
    AutomationScheduleTrigger,
    AutomationsRevision,
} from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { BackendStore } from '../store';
import type { AutomationRow } from './automations';

export interface RunRow {
    id: string;
    spaceId: string;
    automationId: string;
    position: number;
    name: string;
    version: number;
    machineId: string;
    folderId: string | null;
    state: AutomationRunState;
    triggerType: 'manual' | 'schedule';
    plannedAt: number;
    startedBy: string | null;
    againOf: string | null;
    stepsTotal: number;
    waitSince: number | null;
    waitReason: 'device_offline' | 'device_not_ready' | null;
    waitText: string | null;
    startUntil: number | null;
    nextTryAt: number | null;
    /** When a start first left for the device. From then on the device may have the run, whatever it answered. */
    sentAt: number | null;
    /** When the device said that it has the run. */
    takenAt: number | null;
    deviceSeq: number;
    report: string | null;
    reportedAt: number | null;
    error: string | null;
    failure: AutomationRunFailure | null;
    retryKey: string | null;
    cancelRequestedAt: number | null;
    cancelledBy: string | null;
    createdAt: number;
    startedAt: number | null;
    finishedAt: number | null;
    revision: number;
}

const DAY = 24 * 60 * 60_000;
/** Runs by hand that can stand in line for one automation. */
const MAX_RUNS_IN_LINE = 50;
/** A run that could not be tried before, because Cloud was away or others were in front, gets at least this long. Devices need a moment to come back after Cloud does. */
const SHORTEST_WINDOW_MS = 5 * 60_000;

type Changes = Partial<Omit<RunRow, 'id' | 'spaceId' | 'automationId' | 'position' | 'revision'>>;

/** Writes fields of a run and gives it a new revision. */
export async function changeRun(tx: BackendTransaction, run: Pick<RunRow, 'id' | 'spaceId'>, changes: Changes) {
    const entries = Object.entries({ ...changes, revision: await grow(tx, run.spaceId, 'runs') });
    await tx.execute(
        `UPDATE automation_runs SET ${entries.map(([name], index) => `"${name}"=$${index + 2}`).join(', ')} WHERE id=$1`,
        [run.id, ...entries.map(([, value]) => value as DatabaseBinding)]
    );
}

export const runById = (tx: BackendTransaction, id: string) =>
    queryOne<RunRow>(tx, 'SELECT * FROM automation_runs WHERE id=$1', [id]);

/** Ends a run that Cloud gives up on. A device that may have it is told to stop it, and what it reports later changes nothing. */
export async function failRun(
    tx: BackendTransaction,
    run: RunRow,
    failure: AutomationRunFailure,
    error: string,
    now: number
): Promise<void> {
    await changeRun(tx, run, { ...ENDED, state: 'failed', failure, error, finishedAt: now });
    if (run.sentAt !== null && failure !== 'run_lost') await requestStop(tx, run, error, now);
    await nextInLine(tx, run.automationId, now);
}

const ENDED = { waitSince: null, waitReason: null, waitText: null, startUntil: null, nextTryAt: null } as const;

/** Lets as many runs out of the line as may work at once, the oldest first. `waited`: they stood behind others, so their hour begins with their turn. */
export async function nextInLine(tx: BackendTransaction, automationId: string, now: number, waited = true) {
    const { n } = (await queryOne<{ n: number }>(
        tx,
        `SELECT COUNT(*) AS n FROM automation_runs WHERE "automationId"=$1 AND "finishedAt" IS NULL AND state<>'queued'`,
        [automationId]
    ))!;
    if (n >= MAX_PARALLEL_AUTOMATION_RUNS) return;
    const next = await queryAll<RunRow>(
        tx,
        `SELECT * FROM automation_runs WHERE "automationId"=$1 AND state='queued' ORDER BY position LIMIT ${MAX_PARALLEL_AUTOMATION_RUNS - n}`,
        [automationId]
    );
    for (const run of next)
        await changeRun(tx, run, {
            state: 'waiting_device',
            waitSince: now,
            startUntil: Math.max((waited ? now : run.plannedAt) + AUTOMATION_START_WINDOW_MS, now + SHORTEST_WINDOW_MS),
            nextTryAt: now,
        });
}

/** Ends the runs of an automation that no device has confirmed yet. */
export async function endWaitingRuns(tx: BackendTransaction, automationId: string, error: string, now: number) {
    const waiting = await queryAll<RunRow>(
        tx,
        `SELECT * FROM automation_runs WHERE "automationId"=$1 AND "finishedAt" IS NULL AND "takenAt" IS NULL ORDER BY position`,
        [automationId]
    );
    // The line goes first, so nobody steps out of it.
    for (const run of waiting.sort((a, b) => Number(b.state === 'queued') - Number(a.state === 'queued')))
        await failRun(tx, run, 'automation_changed', error, now);
}

async function createRun(
    tx: BackendTransaction,
    automation: AutomationRow,
    { document }: StoredVersion,
    trigger: AutomationRunTrigger,
    now: number
): Promise<string> {
    const id = `atr_${randomUUID()}`;
    const position = await grow(tx, automation.spaceId, 'runs');
    await tx.execute(
        `INSERT INTO automation_runs (id, "spaceId", "automationId", position, name, version, "machineId", "folderId", state, "triggerType",
            "plannedAt", "startedBy", "againOf", "stepsTotal", "deviceSeq", "createdAt", revision)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'queued',$9,$10,$11,$12,$13,0,$14,$4)`,
        [
            id,
            automation.spaceId,
            automation.id,
            position,
            automation.name,
            automation.version,
            document.where!.device!,
            document.where!.folder ?? null,
            trigger.type,
            trigger.at,
            trigger.by ? JSON.stringify(trigger.by) : null,
            trigger.againOf ?? null,
            flattenAutomationSteps(document.flow).length,
            now,
        ]
    );
    await nextInLine(tx, automation.id, now, false);
    return id;
}

/** The run made last of each automation. */
export async function lastRunsOf(
    tx: BackendTransaction,
    automationIds: readonly string[]
): Promise<Map<string, NonNullable<AutomationListItem['lastRun']>>> {
    const rows = await queryAll<Pick<RunRow, 'id' | 'automationId' | 'state' | 'createdAt' | 'finishedAt'>>(
        tx,
        `SELECT id, "automationId", state, "createdAt", "finishedAt" FROM automation_runs r
         WHERE "automationId" IN (${automationIds.map((_, index) => `$${index + 1}`).join(',')})
           AND position=(SELECT MAX(position) FROM automation_runs o WHERE o."automationId"=r."automationId")`,
        automationIds
    );
    return new Map(
        rows.map(({ id, automationId, state, createdAt, finishedAt }) => [
            automationId,
            { id, state, createdAt, ...(finishedAt !== null && { finishedAt }) },
        ])
    );
}

const FILTERS: Record<AutomationRunFilter, string> = {
    active: '"finishedAt" IS NULL',
    waiting: `"finishedAt" IS NULL AND state='waiting_user'`,
    finished: '"finishedAt" IS NOT NULL',
    failed: `state='failed'`,
};

/** The runs of automations: what people read and ask for, and what the runner decides. Nothing here talks to a device. */
export class BackendAutomationRuns {
    constructor(
        private readonly store: BackendStore,
        private readonly automations: BackendAutomationStore,
        private readonly isOnline: (machineId: string) => boolean,
        private readonly now: () => number = Date.now
    ) {}

    /* -------------------------------- Reading ------------------------------- */

    async revision(tx: BackendTransaction, spaceId: string): Promise<AutomationsRevision> {
        const counters = await queryOne<{ automations: number; runs: number }>(
            tx,
            'SELECT automations, runs FROM automation_spaces WHERE "spaceId"=$1',
            [spaceId]
        );
        const count = async (query: string) => (await queryOne<{ n: number }>(tx, query, [spaceId]))!.n;
        return {
            automations: counters?.automations ?? 0,
            runs: counters?.runs ?? 0,
            waitingRuns: await count(
                `SELECT COUNT(*) AS n FROM automation_runs WHERE "spaceId"=$1 AND ${FILTERS.waiting}`
            ),
            notVerified: await count(
                `SELECT COUNT(*) AS n FROM automations WHERE "spaceId"=$1 AND "deletedAt" IS NULL AND ("verifiedVersion" IS NULL OR "verifiedVersion"<>version)`
            ),
        };
    }

    async list(
        tx: BackendTransaction,
        spaceId: string,
        query: { automation?: string; filter?: AutomationRunFilter; cursor?: string; limit: number }
    ): Promise<AutomationRunsList> {
        const before = query.cursor === undefined ? Number.MAX_SAFE_INTEGER : Number(query.cursor);
        if (!Number.isSafeInteger(before) || before < 0) throw new BackendError('invalid', 'The cursor is not valid');
        const rows = await queryAll<RunRow>(
            tx,
            `SELECT * FROM automation_runs WHERE "spaceId"=$1 AND position<$2
                ${query.automation === undefined ? '' : 'AND "automationId"=$3'} ${query.filter ? `AND ${FILTERS[query.filter]}` : ''}
             ORDER BY position DESC LIMIT ${query.limit + 1}`,
            [spaceId, before, ...(query.automation === undefined ? [] : [query.automation])]
        );
        const page = rows.slice(0, query.limit);
        const runs: AutomationRunListItem[] = [];
        for (const row of page) runs.push(await this.item(tx, row));
        return { runs, nextCursor: rows.length > query.limit ? String(page.at(-1)!.position) : null };
    }

    async require(tx: BackendTransaction, spaceId: string, id: string): Promise<RunRow> {
        const run = await runById(tx, id);
        if (run?.spaceId !== spaceId) throw new BackendError('not_found', 'Run not found');
        return run;
    }

    async item(tx: BackendTransaction, run: RunRow): Promise<AutomationRunListItem> {
        const known = await queryOne<{ machineName: string; deletedAt: number | null }>(
            tx,
            'SELECT m.name AS "machineName", a."deletedAt" FROM automations a JOIN machines m ON m.id=$2 WHERE a.id=$1',
            [run.automationId, run.machineId]
        );
        const report = run.report === null ? undefined : (JSON.parse(run.report) as AutomationRunReport);
        const by = run.startedBy === null ? undefined : (JSON.parse(run.startedBy) as AutomationAuthor);
        const wait = await this.waitOf(tx, run, report);
        const error = run.error ?? report?.error;
        const steps = report?.steps ?? [];
        return {
            id: run.id,
            spaceId: run.spaceId,
            automation: {
                id: run.automationId,
                name: run.name,
                version: run.version,
                ...(known?.deletedAt != null && { deleted: true }),
            },
            state: run.state,
            trigger: {
                type: run.triggerType,
                at: run.plannedAt,
                ...(by && { by }),
                ...(run.againOf !== null && { againOf: run.againOf }),
            },
            ...(wait && { wait }),
            device: {
                machineId: run.machineId,
                name: known?.machineName ?? '',
                online: this.isOnline(run.machineId),
            },
            stepsTotal: run.stepsTotal,
            stepsDone: steps.filter(({ state }) => state === 'succeeded' || state === 'failed' || state === 'skipped')
                .length,
            currentSteps:
                run.finishedAt !== null
                    ? []
                    : steps.flatMap(({ stepId, name, state }, index) =>
                          state === 'running' || state === 'waiting_user' || state === 'retrying'
                              ? [{ stepId, ...(name && { name }), index }]
                              : []
                      ),
            ...(report?.result && run.state === 'succeeded' && { result: report.result }),
            ...(error && run.finishedAt !== null && { error }),
            ...(run.failure && { failure: run.failure }),
            ...(run.cancelRequestedAt !== null && { cancelRequestedAt: run.cancelRequestedAt }),
            ...(run.cancelledBy !== null && { cancelledBy: JSON.parse(run.cancelledBy) as AutomationAuthor }),
            pullRequests: report?.pullRequests ?? [],
            ...(report?.usage && { usage: report.usage }),
            workMs: report?.workMs ?? 0,
            createdAt: run.createdAt,
            ...(run.startedAt !== null && { startedAt: run.startedAt }),
            ...(run.finishedAt !== null && { finishedAt: run.finishedAt }),
            ...(run.reportedAt !== null && { reportedAt: run.reportedAt }),
            revision: run.revision,
        };
    }

    private async waitOf(
        tx: BackendTransaction,
        run: RunRow,
        report: AutomationRunReport | undefined
    ): Promise<AutomationRunWait | undefined> {
        if (run.state === 'queued') {
            const { n } = (await queryOne<{ n: number }>(
                tx,
                `SELECT COUNT(*) AS n FROM automation_runs WHERE "automationId"=$1 AND state='queued' AND position<$2`,
                [run.automationId, run.position]
            ))!;
            return { for: 'line', since: run.createdAt, ahead: n };
        }
        if (run.state === 'waiting_device' && run.waitReason)
            return {
                for: 'device',
                since: run.waitSince!,
                until: run.startUntil!,
                reason: run.waitReason,
                ...(run.waitText && { text: run.waitText }),
            };
        return run.state === 'waiting_user' && report?.wait ? { for: 'person', ...report.wait } : undefined;
    }

    async detail(tx: BackendTransaction, spaceId: string, id: string): Promise<AutomationRunDetail> {
        const run = await this.require(tx, spaceId, id);
        const { document, names } = await versionOf(tx, run.automationId, run.version);
        const report = run.report === null ? undefined : (JSON.parse(run.report) as AutomationRunReport);
        return {
            ...(await this.item(tx, run)),
            document: shown(document, await placesOf(tx, this.store, spaceId), names),
            steps:
                report?.steps ??
                flattenAutomationSteps(document.flow).map(({ id: stepId, kind, name }) => ({
                    stepId,
                    kind,
                    ...(name && { name }),
                    state: 'pending',
                    attempts: 0,
                })),
            ...(report && { projectId: report.projectId }),
        };
    }

    /* ------------------------------- By people ------------------------------ */

    async start(
        tx: BackendTransaction,
        by: AutomationAuthor,
        spaceId: string,
        automationId: string,
        againOf?: string
    ): Promise<AutomationRunListItem> {
        const automation = await automationOf(tx, spaceId, automationId);
        const version = await this.automations.assertReady(tx, automation);
        const { n } = (await queryOne<{ n: number }>(
            tx,
            `SELECT COUNT(*) AS n FROM automation_runs WHERE "automationId"=$1 AND state='queued'`,
            [automationId]
        ))!;
        if (n >= MAX_RUNS_IN_LINE) throw refusal('too_many', 'Too many runs of this automation are in line');
        const now = this.now();
        const trigger: AutomationRunTrigger = { type: 'manual', at: now, by, ...(againOf && { againOf }) };
        const id = await createRun(tx, automation, version, trigger, now);
        return this.item(tx, (await runById(tx, id))!);
    }

    async again(tx: BackendTransaction, by: AutomationAuthor, spaceId: string, id: string) {
        const run = await this.require(tx, spaceId, id);
        return this.start(tx, by, spaceId, run.automationId, run.id);
    }

    /** What no device was sent ends now. Otherwise the device is told, now or when it is back, and it says when the run has stopped. */
    async cancel(
        tx: BackendTransaction,
        by: AutomationAuthor,
        spaceId: string,
        id: string
    ): Promise<AutomationRunListItem> {
        const run = await this.require(tx, spaceId, id);
        if (run.finishedAt !== null) throw refusal('run_state', 'The run has ended');
        const now = this.now();
        const cancelled: Changes = {
            cancelRequestedAt: run.cancelRequestedAt ?? now,
            cancelledBy: run.cancelledBy ?? JSON.stringify(by),
        };
        if (run.sentAt !== null) await requestStop(tx, run, `Cancelled by ${by.name}`, now);
        if (run.takenAt === null) {
            await changeRun(tx, run, { ...ENDED, ...cancelled, state: 'cancelled', finishedAt: now });
            await nextInLine(tx, run.automationId, now);
        } else if (run.cancelRequestedAt === null) await changeRun(tx, run, cancelled);
        return this.item(tx, (await runById(tx, id))!);
    }

    /* ------------------------------- Schedules ------------------------------ */

    async dueAutomations(tx: BackendTransaction): Promise<string[]> {
        return (
            await queryAll<{ id: string }>(
                tx,
                'SELECT DISTINCT "automationId" AS id FROM automation_schedules WHERE "nextAt"<=$1',
                [this.now()]
            )
        ).map(({ id }) => id);
    }

    /**
     * Moves the schedules of one automation whose time has come and makes their run, in the one transaction of the caller, so a crash between the two leaves neither.
     * Times that came together, or that were missed, make one run. None is made while an earlier one has not reached a device yet.
     */
    async fireSchedules(tx: BackendTransaction, automationId: string): Promise<string | undefined> {
        const now = this.now();
        const due = await queryAll<{ position: number; schedule: string; nextAt: number }>(
            tx,
            'SELECT position, schedule, "nextAt" FROM automation_schedules WHERE "automationId"=$1 AND "nextAt"<=$2',
            [automationId, now]
        );
        if (due.length === 0) return undefined;
        let at = 0;
        for (const { position, schedule, nextAt } of due) {
            const { plannedAt, next } = fire(JSON.parse(schedule) as AutomationScheduleTrigger, nextAt, now);
            at = Math.max(at, plannedAt);
            if (next === null)
                await tx.execute('DELETE FROM automation_schedules WHERE "automationId"=$1 AND position=$2', [
                    automationId,
                    position,
                ]);
            else
                await tx.execute(
                    'UPDATE automation_schedules SET "nextAt"=$3 WHERE "automationId"=$1 AND position=$2',
                    [automationId, position, next]
                );
        }
        const automation = (await queryOne<AutomationRow>(tx, 'SELECT * FROM automations WHERE id=$1', [
            automationId,
        ]))!;
        await grow(tx, automation.spaceId, 'automations');
        if (!automation.enabled || automation.deletedAt !== null || !isVerified(automation)) return undefined;
        const version = await versionOf(tx, automationId, automation.version);
        if (missingPlace(version.document, await placesOf(tx, this.store, automation.spaceId))) return undefined;
        const earlier = await queryOne(
            tx,
            `SELECT 1 FROM automation_runs WHERE "automationId"=$1 AND "triggerType"='schedule' AND "finishedAt" IS NULL AND "takenAt" IS NULL`,
            [automationId]
        );
        if (earlier) return undefined;
        return createRun(tx, automation, version, { type: 'schedule', at }, now);
    }

    /* -------------------------------- Reports ------------------------------- */

    /**
     * Takes what a device said about a run. It counts only from the device the run was sent to, for a run that is still open and when it is newer than what is known:
     * anything late, repeated or out of order changes nothing. Answers whether it counted.
     */
    async report(tx: BackendTransaction, machineId: string, report: AutomationRunReport): Promise<boolean> {
        const run = await runById(tx, report.runId);
        if (!run || run.machineId !== machineId || run.takenAt === null || run.finishedAt !== null) return false;
        if (report.seq <= run.deviceSeq) return false;
        // These two are Cloud's own words for a run that no device has.
        if (report.state === 'queued' || report.state === 'waiting_device') return false;
        const now = this.now();
        const ended = isTerminalAutomationRunState(report.state);
        // The clock of a device can be wrong, and how long a run is kept must not hang on it.
        const within = (time: number) => Math.min(now, Math.max(run.createdAt, time));
        // A script that broke off with the restart of its device fails there before the stop arrives. Somebody had cancelled the run by then, and that is how it ended.
        const isCancelled = report.state === 'failed' && run.cancelRequestedAt !== null;
        await changeRun(tx, run, {
            state: isCancelled ? 'cancelled' : report.state,
            deviceSeq: report.seq,
            report: JSON.stringify(report),
            reportedAt: now,
            startedAt: within(report.startedAt ?? run.startedAt ?? run.takenAt),
            finishedAt: ended ? within(report.finishedAt ?? now) : null,
        });
        if (ended) await nextInLine(tx, run.automationId, now);
        return true;
    }

    /* -------------------------------- Cleanup ------------------------------- */

    /** Removes what is past its time: finished runs, then deleted automations without any. */
    async cleanUp(tx: BackendTransaction): Promise<void> {
        const before = this.now() - AUTOMATION_RUN_RETENTION_DAYS * DAY;
        const spaces = await queryAll<{ spaceId: string }>(
            tx,
            'SELECT DISTINCT "spaceId" FROM automation_runs WHERE "finishedAt"<$1',
            [before]
        );
        await tx.execute('DELETE FROM automation_runs WHERE "finishedAt"<$1', [before]);
        for (const { spaceId } of spaces) await grow(tx, spaceId, 'runs');
        const gone = `SELECT a.id FROM automations a WHERE a."deletedAt"<$1 AND NOT EXISTS (SELECT 1 FROM automation_runs r WHERE r."automationId"=a.id)`;
        await tx.execute(`DELETE FROM automation_versions WHERE "automationId" IN (${gone})`, [before]);
        await tx.execute(`DELETE FROM automations WHERE id IN (${gone})`, [before]);
        await tx.execute(
            'DELETE FROM automation_stops WHERE "requestedAt"<$1 OR "machineId" IN (SELECT id FROM machines WHERE "revokedAt" IS NOT NULL)',
            [before]
        );
    }
}
