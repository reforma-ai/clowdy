import { ACTIVE_RUN_STATUSES, shownRunStatus } from '@clowdy/protocol';

import { type ActorContext, sqlChatOwnerCondition } from '../actor';
import { clean, parseJson, toJson } from './json';

import type { Database } from 'bun:sqlite';
import type {
    AutoAnswerCountdown,
    BackgroundItem,
    Run,
    RunContext,
    RunOrigin,
    RunRole,
    RunUsage,
    WorkPlan,
} from '@clowdy/protocol';

interface RunRow {
    id: string;
    project_id: string;
    parent_run_id: string | null;
    root_run_id: string;
    chat_id: string | null;
    role: RunRole;
    origin: RunOrigin | null;
    parent_tool_call_id: string | null;
    can_stop_alone: number | null;
    awaiting_user: number | null;
    auto_answer: string | null;
    name: string;
    summary: string;
    status: Run['status'];
    status_reason: string | null;
    usage_limit_until: number | null;
    engine: Run['engine'];
    model: string | null;
    effort: string | null;
    fast: number | null;
    session_id: string | null;
    worktree: string | null;
    result: string | null;
    error: string | null;
    failure_code: string | null;
    usage: string | null;
    context: string | null;
    background: string | null;
    work_plan: string | null;
    archived_at: number | null;
    created_at: number;
    started_at: number | null;
    active_since: number | null;
    finished_at: number | null;
}

/** Derive the same descriptors for persisted runs and live status updates. */
export function refreshRunMessages(run: Run): Run {
    if (run.usageLimitUntil !== undefined) {
        const delimiter = ' is at its usage limit; retrying at ';
        const index = run.statusReason?.lastIndexOf(delimiter) ?? -1;
        const engine = index > 0 ? run.statusReason!.slice(0, index) : run.engine;
        run.statusReasonMessage = { key: 'daemon_usage_limit', values: { engine, until: run.usageLimitUntil } };
    } else if (run.statusReason === 'Daemon restarted') {
        run.statusReasonMessage = { key: 'daemon_restart_reason' };
    } else {
        delete run.statusReasonMessage;
    }
    if (run.error === 'The sub-agent failed') run.errorMessage = { key: 'daemon_subagent_failed' };
    else delete run.errorMessage;
    return run;
}

const toRun = (row: RunRow): Run =>
    refreshRunMessages(
        clean({
            id: row.id,
            projectId: row.project_id,
            parentRunId: row.parent_run_id,
            rootRunId: row.root_run_id,
            chatId: row.chat_id,
            role: row.role,
            origin: row.origin,
            parentToolCallId: row.parent_tool_call_id,
            canStopAlone: row.can_stop_alone === 1 ? true : null,
            awaitingUser: row.awaiting_user === 1 ? true : null,
            autoAnswer: parseJson<AutoAnswerCountdown>(row.auto_answer),
            name: row.name,
            summary: row.summary,
            status: row.status,
            statusReason: row.status_reason,
            usageLimitUntil: row.usage_limit_until,
            engine: row.engine,
            model: row.model,
            effort: row.effort,
            fast: row.fast === 1 ? true : null,
            sessionId: row.session_id,
            worktree: parseJson(row.worktree),
            result: row.result,
            error: row.error,
            failureCode: row.failure_code,
            usage: parseJson<RunUsage>(row.usage),
            context: parseJson<RunContext>(row.context),
            background: parseJson<BackgroundItem[]>(row.background),
            workPlan: parseJson<WorkPlan>(row.work_plan),
            archivedAt: row.archived_at,
            createdAt: row.created_at,
            startedAt: row.started_at,
            activeSince: row.active_since,
            finishedAt: row.finished_at,
        }) as Run
    );

const ACTIVE = ACTIVE_RUN_STATUSES.map(status => `'${status}'`).join(', ');

/** Only waiting runs inspect the stream through the existing (run_id, seq) index. */
export function withRunAttentionSeq<T extends Pick<Run, 'id' | 'status' | 'awaitingUser' | 'attentionSeq'>>(
    db: Database,
    run: T
): Omit<T, 'attentionSeq'> & Pick<Run, 'attentionSeq'> {
    const { attentionSeq: _previous, ...rest } = run;
    if (shownRunStatus(run) !== 'waiting_user') return rest;
    const latest = db
        .query(`SELECT seq FROM stream_items
            WHERE run_id = ? AND json_extract(body, '$.kind') IN ('question', 'approval')
                AND COALESCE(json_extract(body, '$.state'), '') <> 'preparing'
        ORDER BY seq DESC LIMIT 1`)
        .get(run.id) as { seq: number } | null;
    return latest ? { ...rest, attentionSeq: latest.seq } : rest;
}

export function getRun(db: Database, id: string): Run | undefined {
    const row = db.query('SELECT * FROM runs WHERE id = ?').get(id) as RunRow | null;

    return row ? withRunAttentionSeq(db, toRun(row)) : undefined;
}

/** A run's status alone, for the checks that read nothing else of it (the turn's hot path asks for every chunk); `undefined` when there is no such run. */
export function getRunStatus(db: Database, id: string): Run['status'] | undefined {
    return (db.query('SELECT status FROM runs WHERE id = ?').get(id) as Pick<RunRow, 'status'> | null)?.status;
}

/** What writing to a run's stream needs of it: where its events go and what its items may offer (`role`, `chatId`, `engine`). */
export type StreamOwner = Pick<Run, 'id' | 'projectId' | 'role' | 'chatId' | 'engine'>;

export function getStreamOwner(
    db: Database,
    id: string
): (StreamOwner & { stoppedPendingEditItemId?: string }) | undefined {
    const row = db
        .query(
            "SELECT id, project_id, role, chat_id, engine, CASE WHEN status = 'cancelled' THEN pending_edit_item_id END AS stopped_pending_edit_item_id FROM runs WHERE id = ?"
        )
        .get(id) as
        | (Pick<RunRow, 'id' | 'project_id' | 'role' | 'chat_id' | 'engine'> & {
              stopped_pending_edit_item_id: string | null;
          })
        | null;

    return row
        ? {
              id: row.id,
              projectId: row.project_id,
              role: row.role,
              engine: row.engine,
              ...(row.chat_id !== null && { chatId: row.chat_id }),
              ...(row.stopped_pending_edit_item_id !== null && {
                  stoppedPendingEditItemId: row.stopped_pending_edit_item_id,
              }),
          }
        : undefined;
}

export function listRuns(db: Database, projectId: string, actor?: ActorContext): Run[] {
    if (!actor) {
        return (
            db.query('SELECT * FROM runs WHERE project_id = ? ORDER BY created_at, id').all(projectId) as RunRow[]
        ).map(row => withRunAttentionSeq(db, toRun(row)));
    }

    const owner = sqlChatOwnerCondition(actor, 'c');
    const cond = actor.owner ? `(c.id IS NULL OR ${owner.sql})` : owner.sql;
    return (
        db
            .query(`
            SELECT runs.* FROM runs
            LEFT JOIN runs root ON root.id = runs.root_run_id
            LEFT JOIN chats c ON c.id = COALESCE(runs.chat_id, root.chat_id)
            WHERE runs.project_id = ? AND ${cond}
            ORDER BY runs.created_at, runs.id
        `)
            .all(projectId, ...owner.params) as RunRow[]
    ).map(row => withRunAttentionSeq(db, toRun(row)));
}

/** What the sub-agents this run started reported, by their ids. */
export function childResults(db: Database, parentRunId: string): Record<string, string> {
    const rows = db
        .query('SELECT id, result FROM runs WHERE parent_run_id = ? AND result IS NOT NULL')
        .all(parentRunId) as Array<{ id: string; result: string }>;

    return Object.fromEntries(rows.map(row => [row.id, row.result]));
}

/** Writes the run. `archivedAt` goes in with a new row only: a run saved again, from a copy that may be older than the archive, keeps the flag the row has (`setRunArchivedAt`). */
export function upsertRun(db: Database, run: Run): void {
    db.query(`
        INSERT INTO runs (id, project_id, parent_run_id, root_run_id, chat_id, role, origin, parent_tool_call_id, can_stop_alone, awaiting_user, name, summary, status,
            status_reason, usage_limit_until, engine, model, effort, fast, session_id, worktree, result, error, failure_code, usage, context, background, archived_at, created_at, started_at, active_since,
            finished_at, work_plan, auto_answer)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET summary = excluded.summary, status = excluded.status, status_reason = excluded.status_reason, usage_limit_until = excluded.usage_limit_until,
            engine = excluded.engine, model = excluded.model, effort = excluded.effort, fast = excluded.fast, session_id = excluded.session_id, worktree = excluded.worktree, result = excluded.result,
            error = excluded.error, failure_code = excluded.failure_code, usage = excluded.usage, context = excluded.context, background = excluded.background,
            awaiting_user = excluded.awaiting_user, started_at = excluded.started_at, active_since = excluded.active_since, finished_at = excluded.finished_at,
            work_plan = excluded.work_plan, auto_answer = excluded.auto_answer
    `).run(
        run.id,
        run.projectId,
        run.parentRunId ?? null,
        run.rootRunId,
        run.chatId ?? null,
        run.role,
        run.origin ?? null,
        run.parentToolCallId ?? null,
        run.canStopAlone ? 1 : null,
        run.awaitingUser ? 1 : null,
        run.name,
        run.summary,
        run.status,
        run.statusReason ?? null,
        run.usageLimitUntil ?? null,
        run.engine,
        run.model ?? null,
        run.effort ?? null,
        run.fast ? 1 : null,
        run.sessionId ?? null,
        toJson(run.worktree),
        run.result ?? null,
        run.error ?? null,
        run.failureCode ?? null,
        toJson(run.usage),
        toJson(run.context),
        toJson(run.background),
        run.archivedAt ?? null,
        run.createdAt,
        run.startedAt ?? null,
        run.activeSince ?? null,
        run.finishedAt ?? null,
        toJson(run.workPlan),
        toJson(run.autoAnswer)
    );
}

/**
 * Deletes runs by id in one statement, which SQLite checks at its end, so a parent and its children may go together. Their streams and run-task links go
 * with them; an artifact keeps its row and loses the run.
 */
export function deleteRuns(db: Database, ids: readonly string[]): void {
    if (ids.length > 0) {
        db.query('DELETE FROM runs WHERE id IN (SELECT value FROM json_each(?))').run(JSON.stringify(ids));
    }
}

/**
 * The sub-agent runs a rewrite of `runId`'s stream cuts off, with every sub-agent they started: those whose parent call is one of `toolCallIds` (the calls
 * of the items that go), and those no call is recorded for that began at or after `since` (epoch ms, the time of the first item that goes), since an
 * engine may leave the call out and a sub-agent only starts inside a turn, after the message that began it.
 */
export function runsStartedAfter(db: Database, runId: string, toolCallIds: readonly string[], since: number): string[] {
    const rows = db
        .query(`
        WITH RECURSIVE tree(id) AS (
            SELECT id FROM runs WHERE parent_run_id = ?1 AND (parent_tool_call_id IN (SELECT value FROM json_each(?2)) OR (parent_tool_call_id IS NULL AND created_at >= ?3))
            UNION ALL
            SELECT r.id FROM runs r JOIN tree ON r.parent_run_id = tree.id
        )
        SELECT id FROM tree
    `)
        .all(runId, JSON.stringify(toolCallIds), since) as { id: string }[];

    return rows.map(row => row.id);
}

/** Clears what the runs had open to the person: at startup nothing is, since the sessions that asked are gone. */
export function clearAwaitingUser(db: Database): void {
    db.run('UPDATE runs SET awaiting_user = NULL, auto_answer = NULL WHERE awaiting_user IS NOT NULL');
}

export function listActiveRuns(db: Database): Run[] {
    return (db.query(`SELECT * FROM runs WHERE status IN (${ACTIVE}) ORDER BY created_at, id`).all() as RunRow[]).map(
        row => withRunAttentionSeq(db, toRun(row))
    );
}

/** Sets or clears (`undefined`) the time a native sub-agent was put away; the one place that changes it after the row is made. */
export function setRunArchivedAt(db: Database, runId: string, archivedAt: number | undefined): void {
    db.query('UPDATE runs SET archived_at = ? WHERE id = ?').run(archivedAt ?? null, runId);
}

/** The runs below `runId` by their parent, at any depth, oldest first; the run itself is not in the list. */
export function runDescendants(db: Database, runId: string): Run[] {
    const rows = db
        .query(`
        WITH RECURSIVE tree(id) AS (
            SELECT id FROM runs WHERE parent_run_id = ?
            UNION
            SELECT r.id FROM runs r JOIN tree ON r.parent_run_id = tree.id
        )
        SELECT runs.* FROM runs JOIN tree ON runs.id = tree.id ORDER BY runs.created_at, runs.id
    `)
        .all(runId) as RunRow[];

    return rows.map(toRun);
}

/** The run and its descendants that are still active, deepest first, so children come before their parents. */
export function activeSubtree(db: Database, runId: string): string[] {
    const rows = db
        .query(`
        WITH RECURSIVE tree(id, depth) AS (
            SELECT id, 0 FROM runs WHERE id = ?
            UNION ALL
            SELECT r.id, tree.depth + 1 FROM runs r JOIN tree ON r.parent_run_id = tree.id
        )
        SELECT runs.id FROM tree JOIN runs ON runs.id = tree.id WHERE runs.status IN (${ACTIVE}) ORDER BY tree.depth DESC, runs.created_at DESC
    `)
        .all(runId) as { id: string }[];

    return rows.map(row => row.id);
}

/** Runs holding a slot, by engine and project. Sub-agents inside a session (`native`) never hold one. */
export function runningCounts(db: Database): { engine: string; projectId: string; count: number }[] {
    return db
        .query(`
        SELECT engine, project_id AS projectId, COUNT(*) AS count FROM runs
        WHERE status = 'running' AND origin IS NOT 'native' GROUP BY engine, project_id
    `)
        .all() as { engine: string; projectId: string; count: number }[];
}

/** Runs a client would call work in progress; sub-agents inside a session do not count. */
export function countActiveRuns(db: Database): number {
    return (
        db.query(`SELECT COUNT(*) AS n FROM runs WHERE status IN (${ACTIVE}) AND origin IS NOT 'native'`).get() as {
            n: number;
        }
    ).n;
}

export function countRunsWithRole(db: Database, projectId: string, role: RunRole): number {
    return (
        db
            .query("SELECT COUNT(*) AS n FROM runs WHERE project_id = ? AND role = ? AND origin IS NOT 'native'")
            .get(projectId, role) as { n: number }
    ).n;
}

/* ---------------------- Details the protocol does not show ---------------------- */

export interface RunProcess {
    pid: number;
    pgid?: number;
    startedAt?: number;
}

/** What the runtime keeps about a run besides the entity clients see. */
export interface RunWork {
    strictModel?: boolean;
    /** Working directory the run's engine starts in; absent, the folder its chat works in, else the project's main folder (`workingFolder` in `domain/places.ts`). */
    cwd?: string;
    /** The user message or assignment of the turn that has not started yet. */
    nextPrompt?: string;
    /** The single own message queued for a turn on an existing session, when the previous turn left no rewind point. */
    pendingEditItemId?: string;
    /** Attachment IDs for the pending prompt, kept across restarts. */
    nextAttachments?: string[];
    process?: RunProcess;
    /** What the run had open in the background when a restart ended its session: the next turn's message names it, then the record is cleared. */
    lostBackground?: BackgroundItem[];
    /** The chat's Autopilot settings the agent was last told: the next turn's message says when they changed. */
    toldPolicy?: ToldPolicy;
    /** What the agent says one session has cost so far: a later turn of that session costs what is added to it. */
    sessionCost?: { sessionId: string; usd: number };
}

/** `key` is `autopilotPolicyKey`; `notice` says that a message of this session told them, not only the system prompt it started with. */
export interface ToldPolicy {
    key: string;
    notice: boolean;
}

/** What is still told in a copy of a session cut at an earlier point: the cut may have dropped the notice, so the next turn repeats it. */
export function toldPolicyAfterCut(told: ToldPolicy | undefined): ToldPolicy | undefined {
    return told?.notice ? { key: '', notice: true } : told;
}

interface WorkRow {
    strict_model: number | null;
    cwd: string | null;
    next_prompt: string | null;
    pending_edit_item_id: string | null;
    next_attachments: string | null;
    pid: number | null;
    pgid: number | null;
    process_started_at: number | null;
    lost_background: string | null;
    told_policy: string | null;
    session_cost: string | null;
}

export function getRunWork(db: Database, runId: string): RunWork {
    const row = db
        .query(
            'SELECT cwd, next_prompt, pending_edit_item_id, next_attachments, pid, pgid, process_started_at, lost_background, strict_model, told_policy, session_cost FROM runs WHERE id = ?'
        )
        .get(runId) as WorkRow | null;

    if (!row) {
        return {};
    }

    return clean({
        cwd: row.cwd,
        strictModel: row.strict_model === 1 || undefined,
        nextPrompt: row.next_prompt,
        pendingEditItemId: row.pending_edit_item_id,
        nextAttachments: parseJson<string[]>(row.next_attachments),
        process:
            row.pid === null ? undefined : clean({ pid: row.pid, pgid: row.pgid, startedAt: row.process_started_at }),
        lostBackground: parseJson<BackgroundItem[]>(row.lost_background),
        toldPolicy: parseJson<ToldPolicy>(row.told_policy),
        sessionCost: parseJson<RunWork['sessionCost']>(row.session_cost),
    }) as RunWork;
}

type WorkPatch = { [K in keyof RunWork]?: RunWork[K] | null };

/** Sets the given details; `null` clears one, a missing key leaves it. */
export function setRunWork(db: Database, runId: string, work: WorkPatch): void {
    const columns: [string, string | number | null][] = [];

    for (const [key, column] of [
        ['cwd', 'cwd'],
        ['nextPrompt', 'next_prompt'],
        ['pendingEditItemId', 'pending_edit_item_id'],
    ] as const) {
        if (work[key] !== undefined) {
            columns.push([column, work[key]]);
        }
    }

    if (work.strictModel !== undefined) {
        columns.push(['strict_model', work.strictModel ? 1 : null]);
    }

    if (work.process !== undefined) {
        columns.push(
            ['pid', work.process?.pid ?? null],
            ['pgid', work.process?.pgid ?? null],
            ['process_started_at', work.process?.startedAt ?? null]
        );
    }

    if (work.lostBackground !== undefined) {
        columns.push(['lost_background', work.lostBackground === null ? null : toJson(work.lostBackground)]);
    }

    if (work.toldPolicy !== undefined) {
        columns.push(['told_policy', work.toldPolicy === null ? null : toJson(work.toldPolicy)]);
    }

    if (work.sessionCost !== undefined) {
        columns.push(['session_cost', work.sessionCost === null ? null : toJson(work.sessionCost)]);
    }

    if (work.nextAttachments !== undefined) {
        columns.push(['next_attachments', work.nextAttachments === null ? null : toJson(work.nextAttachments)]);
    }

    if (columns.length > 0) {
        db.query(`UPDATE runs SET ${columns.map(([column]) => `${column} = ?`).join(', ')} WHERE id = ?`).run(
            ...columns.map(([, value]) => value),
            runId
        );
    }
}

/** Runs with a recorded engine process, for cleaning up after a crash. */
export function listRunsWithProcess(db: Database): { runId: string; process: RunProcess }[] {
    const rows = db.query('SELECT id, pid, pgid, process_started_at FROM runs WHERE pid IS NOT NULL').all() as {
        id: string;
        pid: number;
        pgid: number | null;
        process_started_at: number | null;
    }[];

    return rows.map(row => ({
        runId: row.id,
        process: clean({ pid: row.pid, pgid: row.pgid, startedAt: row.process_started_at }) as RunProcess,
    }));
}

/* ------------------------------- Engine pauses -------------------------------- */

export function listEnginePauses(db: Database): { engine: string; until: number }[] {
    return db.query('SELECT engine, until FROM engine_pauses').all() as { engine: string; until: number }[];
}

/** Remembers that an engine accepts no work until `until` (epoch ms); `undefined` removes the pause. */
export function saveEnginePause(db: Database, engine: string, until: number | undefined): void {
    if (until === undefined) {
        db.query('DELETE FROM engine_pauses WHERE engine = ?').run(engine);
    } else {
        db.query(
            'INSERT INTO engine_pauses (engine, until) VALUES (?, ?) ON CONFLICT(engine) DO UPDATE SET until = excluded.until'
        ).run(engine, until);
    }
}
