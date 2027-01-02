import { type ActorContext, sqlChatOwnerCondition } from '../actor';
import { clean, parseJson, toJson } from './json';

import type { Database } from 'bun:sqlite';
import type {
    ChatId,
    WorkflowCall,
    WorkflowCallOptions,
    WorkflowCallState,
    WorkflowLimits,
    WorkflowLogLine,
    WorkflowNotice,
    WorkflowPhase,
    WorkflowRun,
    WorkflowRunId,
    WorkflowRunState,
} from '@clowdy/protocol';

/*
 * Rows of workflow runs, their calls and the lines they logged. Plain reads and writes: this module opens no transaction and announces nothing (`saveWorkflowRun`
 * and `saveWorkflowCall` in `domain/workflowRuns.ts` do both), so a caller composes the writes it needs in its own `Store.tx`.
 *
 * The JSON columns are written with `toJson` and read with `parseJson` or `jsonMember`, here and nowhere else. A value that is not there is SQL NULL and is absent from
 * the object; one that can be there and be `null` (a result) is stored as the text `null` and read back as `null`, so a run that succeeded with nothing to return is
 * told apart from one that has no result yet.
 */

/** What a nullable JSON column adds to an object under `key`: nothing for NULL, so the key is absent; the value, `null` included, otherwise. */
function jsonMember<K extends string>(key: K, text: string | null): { [P in K]?: unknown } {
    return text === null ? {} : ({ [key]: JSON.parse(text) } as { [P in K]: unknown });
}

/* ---------------------------------- Runs ---------------------------------- */

interface RunRow {
    id: string;
    project_id: string;
    origin_chat_id: string;
    name: string;
    description: string;
    phases: string;
    source_hash: string;
    args: string | null;
    state: WorkflowRunState;
    phase: string | null;
    result: string | null;
    error: string | null;
    limits: string;
    folder: string;
    resumed_from: string | null;
    recoveries: number;
    cancel_requested_at: number | null;
    notice: WorkflowNotice;
    created_at: number;
    started_at: number | null;
    finished_at: number | null;
}

/** Every column but the script's `source`, which only `getWorkflowSource` reads. */
const RUN_COLUMNS = `id, project_id, origin_chat_id, name, description, phases, source_hash, args, state, phase, result, error, limits, folder, resumed_from, recoveries,
    cancel_requested_at, notice, created_at, started_at, finished_at`;

const toRun = (row: RunRow): WorkflowRun => ({
    ...(clean({
        id: row.id,
        projectId: row.project_id,
        originChatId: row.origin_chat_id,
        name: row.name,
        description: row.description,
        phases: parseJson<WorkflowPhase[]>(row.phases),
        sourceHash: row.source_hash,
        state: row.state,
        phase: row.phase,
        error: row.error,
        limits: parseJson<WorkflowLimits>(row.limits),
        folder: row.folder,
        resumedFrom: row.resumed_from,
        recoveries: row.recoveries,
        cancelRequestedAt: row.cancel_requested_at,
        notice: row.notice,
        createdAt: row.created_at,
        startedAt: row.started_at,
        finishedAt: row.finished_at,
    }) as WorkflowRun),
    // `args` is what the run was started with: none and `null` are the same thing to the script (`args` is `null`), and are stored as NULL.
    ...(row.args !== null && { args: JSON.parse(row.args) }),
    ...jsonMember('result', row.result),
});

export function getWorkflowRun(db: Database, runId: WorkflowRunId): WorkflowRun | undefined {
    const row = db.query(`SELECT ${RUN_COLUMNS} FROM workflow_runs WHERE id = ?`).get(runId) as RunRow | null;

    return row ? toRun(row) : undefined;
}

/** The script exactly as the run was started with it: stored once, never rewritten, and in no protocol type. */
export function getWorkflowSource(db: Database, runId: WorkflowRunId): string | undefined {
    const row = db.query('SELECT source FROM workflow_runs WHERE id = ?').get(runId) as { source: string } | null;

    return row?.source;
}

/** Which runs: those of a project, those a chat started, those in one of the states, those whose completion notice is in one of the notice states; every one given must hold. */
export interface WorkflowRunFilter {
    projectId?: string;
    originChatId?: ChatId;
    states?: readonly WorkflowRunState[];
    notices?: readonly WorkflowNotice[];
    actor?: ActorContext;
}

/** The place of a run in the newest-first order, to start a page after it. */
export interface WorkflowRunPosition {
    createdAt: number;
    id: WorkflowRunId;
}

function whereOf(
    filter: WorkflowRunFilter,
    after?: WorkflowRunPosition
): { where: string; params: (string | number | null)[] } {
    const conditions: string[] = [];
    const params: (string | number | null)[] = [];

    if (filter.projectId !== undefined) {
        conditions.push('project_id = ?');
        params.push(filter.projectId);
    }

    if (filter.originChatId !== undefined) {
        conditions.push('origin_chat_id = ?');
        params.push(filter.originChatId);
    }

    if (filter.states !== undefined) {
        conditions.push(`state IN (${filter.states.map(() => '?').join(', ')})`);
        params.push(...filter.states);
    }

    if (filter.notices !== undefined) {
        conditions.push(`notice IN (${filter.notices.map(() => '?').join(', ')})`);
        params.push(...filter.notices);
    }

    if (filter.actor !== undefined) {
        const owner = sqlChatOwnerCondition(filter.actor, 'c');
        conditions.push(`EXISTS (SELECT 1 FROM chats c WHERE c.id = workflow_runs.origin_chat_id AND ${owner.sql})`);
        params.push(...owner.params);

        if (!filter.actor.owner) {
            const visible = [...(filter.actor.visibleProjectIds ?? [])];
            conditions.push(visible.length > 0 ? `project_id IN (${visible.map(() => '?').join(', ')})` : '0');
            params.push(...visible);
        }
    }

    if (after) {
        conditions.push('(created_at, id) < (?, ?)');
        params.push(after.createdAt, after.id);
    }

    return { where: conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '', params };
}

/** The runs that match, newest first (ties by id, so a page never repeats or skips one). `limit` and `after` cut a page out of them. */
export function listWorkflowRuns(
    db: Database,
    filter: WorkflowRunFilter,
    page: { limit?: number; after?: WorkflowRunPosition } = {}
): WorkflowRun[] {
    const { where, params } = whereOf(filter, page.after);
    const limit = page.limit === undefined ? '' : 'LIMIT ?';

    return (
        db
            .query(`SELECT ${RUN_COLUMNS} FROM workflow_runs ${where} ORDER BY created_at DESC, id DESC ${limit}`)
            .all(...params, ...(page.limit === undefined ? [] : [page.limit])) as RunRow[]
    ).map(toRun);
}

export function countWorkflowRuns(db: Database, filter: WorkflowRunFilter): number {
    const { where, params } = whereOf(filter);

    return (db.query(`SELECT COUNT(*) AS n FROM workflow_runs ${where}`).get(...params) as { n: number }).n;
}

/** Writes a new run with its script. The script is never written again: `updateWorkflowRun` does not touch it. */
export function insertWorkflowRun(db: Database, run: WorkflowRun, source: string): void {
    db.query(`
        INSERT INTO workflow_runs (id, project_id, origin_chat_id, name, description, phases, source, source_hash, args, state, phase, result, error, limits, folder,
            resumed_from, recoveries, cancel_requested_at, notice, created_at, started_at, finished_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
        run.id,
        run.projectId,
        run.originChatId,
        run.name,
        run.description,
        toJson(run.phases),
        source,
        run.sourceHash,
        run.args == null ? null : toJson(run.args),
        run.state,
        run.phase ?? null,
        toJson(run.result),
        run.error ?? null,
        toJson(run.limits),
        run.folder,
        run.resumedFrom ?? null,
        run.recoveries,
        run.cancelRequestedAt ?? null,
        run.notice,
        run.createdAt,
        run.startedAt ?? null,
        run.finishedAt ?? null
    );
}

/**
 * Writes what changes while a run lives: its state, phase, result, error, restart count, stop request, notice and times. What it was made from (the script and its
 * hash, the arguments, the limits, the folder, the origin, the name and the phases it declared) is fixed when made and left alone. Returns false when there is no such run.
 * Whether a change is allowed (a final run does not change its state again) is the service's to decide; this writes what it is given.
 */
export function updateWorkflowRun(db: Database, run: WorkflowRun): boolean {
    return (
        db
            .query(`
        UPDATE workflow_runs SET state = ?, phase = ?, result = ?, error = ?, recoveries = ?, cancel_requested_at = ?, notice = ?, started_at = ?, finished_at = ?
        WHERE id = ?
    `)
            .run(
                run.state,
                run.phase ?? null,
                toJson(run.result),
                run.error ?? null,
                run.recoveries,
                run.cancelRequestedAt ?? null,
                run.notice,
                run.startedAt ?? null,
                run.finishedAt ?? null,
                run.id
            ).changes > 0
    );
}

/* ---------------------------------- Calls --------------------------------- */

interface CallRow {
    run_id: string;
    idx: number;
    cache_key: string;
    label: string | null;
    phase: string | null;
    prompt: string;
    options: string;
    state: WorkflowCallState;
    attempts: number;
    chats: string;
    result: string | null;
    error: string | null;
    replayed_from_run: string | null;
    replayed_from_idx: number | null;
    created_at: number;
    started_at: number | null;
    finished_at: number | null;
}

const toCall = (row: CallRow): WorkflowCall => ({
    ...(clean({
        index: row.idx,
        key: row.cache_key,
        label: row.label,
        phase: row.phase,
        prompt: row.prompt,
        options: parseJson<WorkflowCallOptions>(row.options),
        state: row.state,
        attempts: row.attempts,
        chats: parseJson<ChatId[]>(row.chats),
        error: row.error,
        replayedFrom:
            row.replayed_from_run !== null && row.replayed_from_idx !== null
                ? { runId: row.replayed_from_run, index: row.replayed_from_idx }
                : null,
        createdAt: row.created_at,
        startedAt: row.started_at,
        finishedAt: row.finished_at,
    }) as WorkflowCall),
    ...jsonMember('result', row.result),
});

export function getWorkflowCall(db: Database, runId: WorkflowRunId, index: number): WorkflowCall | undefined {
    const row = db
        .query('SELECT * FROM workflow_calls WHERE run_id = ? AND idx = ?')
        .get(runId, index) as CallRow | null;

    return row ? toCall(row) : undefined;
}

/** The calls of a run by number, `limit` of them after number `after` (all when no limit is given). */
export function listWorkflowCalls(
    db: Database,
    runId: WorkflowRunId,
    page: { limit?: number; after?: number } = {}
): WorkflowCall[] {
    return (
        db
            .query(
                `SELECT * FROM workflow_calls WHERE run_id = ? AND idx > ? ORDER BY idx ${page.limit === undefined ? '' : 'LIMIT ?'}`
            )
            .all(runId, page.after ?? -1, ...(page.limit === undefined ? [] : [page.limit])) as CallRow[]
    ).map(toCall);
}

/** The calls of the run that are not over: waiting, running or cut off by a restart, by number. */
export function listUnfinishedWorkflowCalls(db: Database, runId: WorkflowRunId): WorkflowCall[] {
    return (
        db
            .query(
                "SELECT * FROM workflow_calls WHERE run_id = ? AND state IN ('queued', 'running', 'interrupted') ORDER BY idx"
            )
            .all(runId) as CallRow[]
    ).map(toCall);
}

/** How many calls of the run were copied from an earlier run (`replayed`) and how many were carried out by workers of their own (`live`: at least one attempt). */
export function countWorkflowCallsByOrigin(db: Database, runId: WorkflowRunId): { replayed: number; live: number } {
    const row = db
        .query(`
        SELECT COALESCE(SUM(replayed_from_run IS NOT NULL), 0) AS replayed, COALESCE(SUM(replayed_from_run IS NULL AND attempts > 0), 0) AS live
        FROM workflow_calls WHERE run_id = ?
    `)
        .get(runId) as { replayed: number; live: number };

    return { replayed: row.replayed, live: row.live };
}

export function countWorkflowCalls(db: Database, runId: WorkflowRunId): number {
    return (db.query('SELECT COUNT(*) AS n FROM workflow_calls WHERE run_id = ?').get(runId) as { n: number }).n;
}

/** How many calls the run has in each state, a state with none counted as 0. */
export function countWorkflowCallsByState(db: Database, runId: WorkflowRunId): Record<WorkflowCallState, number> {
    const counts: Record<WorkflowCallState, number> = {
        queued: 0,
        running: 0,
        succeeded: 0,
        failed: 0,
        cancelled: 0,
        interrupted: 0,
    };

    for (const row of db
        .query('SELECT state, COUNT(*) AS n FROM workflow_calls WHERE run_id = ? GROUP BY state')
        .all(runId) as { state: WorkflowCallState; n: number }[]) {
        counts[row.state] = row.n;
    }

    return counts;
}

/**
 * Writes the call at its number, replacing what was there: a call that a restart or a divergence made live again is a new request at the same number, so
 * its key, prompt and options are rewritten with the rest. Only the time it was made stays.
 */
export function upsertWorkflowCall(db: Database, runId: WorkflowRunId, call: WorkflowCall): void {
    db.query(`
        INSERT INTO workflow_calls (run_id, idx, cache_key, label, phase, prompt, options, state, attempts, chats, result, error, replayed_from_run, replayed_from_idx,
            created_at, started_at, finished_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id, idx) DO UPDATE SET cache_key = excluded.cache_key, label = excluded.label, phase = excluded.phase, prompt = excluded.prompt,
            options = excluded.options, state = excluded.state, attempts = excluded.attempts, chats = excluded.chats, result = excluded.result, error = excluded.error,
            replayed_from_run = excluded.replayed_from_run, replayed_from_idx = excluded.replayed_from_idx, started_at = excluded.started_at,
            finished_at = excluded.finished_at
    `).run(
        runId,
        call.index,
        call.key,
        call.label ?? null,
        call.phase ?? null,
        call.prompt,
        toJson(call.options),
        call.state,
        call.attempts,
        toJson(call.chats),
        toJson(call.result),
        call.error ?? null,
        call.replayedFrom?.runId ?? null,
        call.replayedFrom?.index ?? null,
        call.createdAt,
        call.startedAt ?? null,
        call.finishedAt ?? null
    );
}

/* ---------------------------------- Logs ---------------------------------- */

interface LogRow {
    seq: number;
    phase: string | null;
    message: string;
    at: number;
}

const toLogLine = (row: LogRow): WorkflowLogLine =>
    clean({ seq: row.seq, phase: row.phase, message: row.message, at: row.at }) as WorkflowLogLine;

/**
 * Adds a line to the run's log, numbered after the last one (the first is 0), and returns it. The cap on a run's lines is the service's: nothing here
 * refuses a line.
 */
export function appendWorkflowLog(
    db: Database,
    runId: WorkflowRunId,
    line: { phase?: string; message: string; at: number }
): WorkflowLogLine {
    const row = db
        .query(`
        INSERT INTO workflow_logs (run_id, seq, phase, message, at)
        VALUES (?1, (SELECT COALESCE(MAX(seq), -1) + 1 FROM workflow_logs WHERE run_id = ?1), ?2, ?3, ?4)
        RETURNING seq, phase, message, at
    `)
        .get(runId, line.phase ?? null, line.message, line.at) as LogRow;

    return toLogLine(row);
}

/** The lines the run logged, in the order they were written. */
export function listWorkflowLogs(db: Database, runId: WorkflowRunId): WorkflowLogLine[] {
    return (
        db
            .query('SELECT seq, phase, message, at FROM workflow_logs WHERE run_id = ? ORDER BY seq')
            .all(runId) as LogRow[]
    ).map(toLogLine);
}

export function countWorkflowLogs(db: Database, runId: WorkflowRunId): number {
    return (db.query('SELECT COUNT(*) AS n FROM workflow_logs WHERE run_id = ?').get(runId) as { n: number }).n;
}
