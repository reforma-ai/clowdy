import { isTerminalAutomationRunState } from '@clowdy/protocol';

import { type ActorContext, actorChatOwner, type ChatOwner } from '../actor';
import { getChat } from './chats';
import { lastUserItem } from './items';
import { clean, parseJson, toJson } from './json';

import type { Database } from 'bun:sqlite';
import type {
    AutomationDocument,
    AutomationGitAccess,
    AutomationProgressEvent,
    AutomationProgressEventType,
    AutomationRun,
    AutomationRunId,
    AutomationRunState,
    AutomationRunSummary,
    AutomationStepRun,
    AutomationStepState,
    AutomationTriggerData,
    AutomationUsage,
    Chat,
    MessageSource,
} from '@clowdy/protocol';
import type { RunProcess } from './runs';

export interface AutomationAgentChatRef {
    chatId: string;
    folderPath: string;
    workspaceId?: string;
    isThread: boolean;
}

export interface AutomationScriptFailureOutcome {
    exitCode: number | null;
    timedOut: boolean;
    reason?: string;
    failureMessage: string;
    outputTail: string;
    logPath?: string;
}

export interface AutomationActiveStepState {
    stepId: string;
    kind: 'agent' | 'script';
    phase: 'starting' | 'running' | 'waiting_user' | 'retrying' | 'telling_agent';
    chatId?: string;
    targetAgentId?: string;
    /** Stream seq on `chatId` before this step's message was sent (or queued message ID). */
    afterSeq?: number;
    queuedMessageId?: string;
    /** What a thread said at the end of the last turn of its work. */
    report?: string;
    /** What a thread answered its parent or a person after its report. */
    answers?: string[];
    /** Accepted result when `done` was called while the turn is still closing. */
    acceptedResult?: string;
    /** Whether the step requested a run stop via `automation stop`. */
    stopRequested?: { reason: string; failed: boolean };
    /** Folder/worktree context of this step's lane. */
    folderPath?: string;
    workspaceId?: string;
    /** Persisted script failure outcome recorded BEFORE waiting for the target chat lock (survives restart). */
    scriptOutcome?: AutomationScriptFailureOutcome;
    /** True once a script command ended and its failure was handed off to an agent chat (survives waiting/retrying). */
    scriptHandedOff?: boolean;
    /** Per-step waiting reason (used to derive run-level waiting fields without one lane clobbering another). */
    waitingReason?: string;
    /** The chat that asks the person, when it is a thread the step's agent opened. */
    waitingChatId?: string;
    /** Epoch ms when this step began to wait for a person, good while it does. */
    waitingSince?: number;
    /** Epoch ms when this step first entered `waiting_background` (so background commands expire after `script_minutes`). */
    backgroundSince?: number;
    /** Recorded OS process identity of a running script so restart recovery can stop survivors safely. */
    process?: RunProcess;
}

export interface AutomationPendingStop {
    chatId: string;
    stepId: string;
    reason: string;
    failed: boolean;
    requestedAt: number;
}

export interface AutomationRuntimeState {
    agentChats: Record<string, AutomationAgentChatRef>;
    activeSteps: Record<string, AutomationActiveStepState>;
    roleIds?: Record<string, string>;
    git?: AutomationGitAccess;
    checkout?: AutomationRun['checkout'];
    /** Epoch ms when this run first entered `stopping` (persisted across restarts for the >1 min explicit cancel escape hatch). */
    stoppingStartedAt?: number;
    /** Persisted cancel reason written alongside `cancelRequestedAt` before stopping work. */
    cancelReason?: string;
    /** Persisted `automation stop` intention written immediately before stopping lanes and calling turn. */
    pendingStop?: AutomationPendingStop;
    /** Persisted work time limit breach recorded before stopping work. */
    timedOutReason?: string;
    /** True when this run ended via explicit force-cancel while something could still be running (chat/worktree abandoned). */
    abandonedOnForceCancel?: boolean;
    /** What an agent gave as the reason when it stopped the run as failed: words for people, unlike an error of the device. */
    statedFailure?: string;
    /** Thread steps that failed for good. The flow goes on past them, so a restart does not run them again. */
    failedThreads?: string[];
    /** Those of `failedThreads` that a later step was told of, so a retry of the run does not run them again either. */
    toldFailures?: string[];
    /** Workflow run IDs started by this automation run's agents (cancels/stops only these, leaving person-started workflows alone). */
    ownedWorkflowRunIds?: string[];
}

export interface StoredAutomationRun {
    run: AutomationRun;
    /** Monotonic SQLite insertion order (`rowid`) for deterministic overlap tie-breaking. */
    createdOrder: number;
    actAs?: ChatOwner;
    replacesRunId?: string;
    runtimeState: AutomationRuntimeState;
}

interface RunRow {
    created_order?: number;
    id: string;
    project_id: string;
    automation_name: string;
    subject: string;
    state: AutomationRunState;
    snapshot: string;
    trigger_data: string;
    folder_id: string;
    folder_path: string;
    workspace_id: string | null;
    worktree_path: string | null;
    root_chat_id: string | null;
    actor_backend_id: string | null;
    actor_user_id: string | null;
    actor_space_id: string | null;
    work_ms: number;
    work_started_at: number | null;
    waiting_reason: string | null;
    waiting_chat_id: string | null;
    waiting_step_id: string | null;
    result: string | null;
    error: string | null;
    cancel_requested_at: number | null;
    replaces_run_id: string | null;
    runtime_state: string | null;
    seq: number;
    created_at: number;
    started_at: number | null;
    finished_at: number | null;
}

interface StepRow {
    run_id: string;
    step_id: string;
    idx: number;
    kind: 'agent' | 'script';
    name: string | null;
    state: AutomationStepState;
    chat_id: string | null;
    target_agent_id: string | null;
    folder_path: string | null;
    workspace_id: string | null;
    attempts: number;
    reminders: number;
    exit_code: number | null;
    result: string | null;
    error: string | null;
    log_path: string | null;
    output_tail: string | null;
    usage: string | null;
    started_at: number | null;
    finished_at: number | null;
}

interface EventRow {
    run_id: string;
    seq: number;
    type: AutomationProgressEventType;
    payload: string;
    at: number;
}

const EMPTY_RUNTIME: AutomationRuntimeState = { agentChats: {}, activeSteps: {} };

const toStep = (row: StepRow): AutomationStepRun =>
    clean({
        stepId: row.step_id,
        kind: row.kind,
        name: row.name,
        state: row.state,
        chatId: row.chat_id,
        targetAgentId: row.target_agent_id,
        folderPath: row.folder_path,
        workspaceId: row.workspace_id,
        attempts: row.attempts,
        reminders: row.reminders,
        exitCode: row.exit_code,
        result: row.result,
        error: row.error,
        logPath: row.log_path,
        outputTail: row.output_tail,
        usage: parseJson<AutomationUsage>(row.usage),
        startedAt: row.started_at,
        finishedAt: row.finished_at,
    }) as AutomationStepRun;

const toRun = (row: RunRow, steps: AutomationStepRun[]): AutomationRun =>
    clean({
        id: row.id,
        projectId: row.project_id,
        automationName: row.automation_name,
        subject: row.subject,
        state: row.state,
        snapshot: parseJson<AutomationDocument>(row.snapshot),
        trigger: parseJson<AutomationTriggerData>(row.trigger_data),
        folderId: row.folder_id,
        folderPath: row.folder_path,
        workspaceId: row.workspace_id,
        worktreePath: row.worktree_path,
        rootChatId: row.root_chat_id,
        workMs: row.work_ms,
        workStartedAt: row.work_started_at,
        waitingReason: row.waiting_reason,
        waitingChatId: row.waiting_chat_id,
        waitingStepId: row.waiting_step_id,
        result: row.result,
        error: row.error,
        cancelRequestedAt: row.cancel_requested_at,
        seq: row.seq,
        steps,
        createdAt: row.created_at,
        startedAt: row.started_at,
        finishedAt: row.finished_at,
    }) as AutomationRun;

const toStored = (row: RunRow, steps: AutomationStepRun[]): StoredAutomationRun => {
    const runtimeState = parseJson<AutomationRuntimeState>(row.runtime_state) ?? { ...EMPTY_RUNTIME };
    return {
        run: {
            ...toRun(row, steps),
            ...(runtimeState.git && { git: runtimeState.git }),
            ...(runtimeState.checkout && { checkout: runtimeState.checkout }),
        },
        createdOrder: row.created_order ?? 0,
        ...(row.actor_backend_id && row.actor_user_id
            ? {
                  actAs: {
                      backendId: row.actor_backend_id,
                      userId: row.actor_user_id,
                      ...(row.actor_space_id !== null && { spaceId: row.actor_space_id }),
                  },
              }
            : {}),
        ...(row.replaces_run_id ? { replacesRunId: row.replaces_run_id } : {}),
        runtimeState,
    };
};

export function listAutomationSteps(db: Database, runId: AutomationRunId): AutomationStepRun[] {
    return (db.query('SELECT * FROM automation_steps WHERE run_id = ? ORDER BY idx').all(runId) as StepRow[]).map(
        toStep
    );
}

export function getAutomationStep(db: Database, runId: AutomationRunId, stepId: string): AutomationStepRun | undefined {
    const row = db
        .query('SELECT * FROM automation_steps WHERE run_id = ? AND step_id = ?')
        .get(runId, stepId) as StepRow | null;
    return row ? toStep(row) : undefined;
}

export function getStoredAutomationRun(db: Database, runId: AutomationRunId): StoredAutomationRun | undefined {
    const row = db
        .query('SELECT rowid AS created_order, * FROM automation_runs WHERE id = ?')
        .get(runId) as RunRow | null;
    if (!row) return undefined;
    return toStored(row, listAutomationSteps(db, runId));
}

export function getAutomationRun(db: Database, runId: AutomationRunId): AutomationRun | undefined {
    return getStoredAutomationRun(db, runId)?.run;
}

export function insertAutomationRun(db: Database, stored: StoredAutomationRun): void {
    const { run, actAs, replacesRunId, runtimeState } = stored;
    db.query(`
        INSERT INTO automation_runs (
            id, project_id, automation_name, subject, state, snapshot, trigger_data,
            folder_id, folder_path, workspace_id, worktree_path, root_chat_id,
            actor_backend_id, actor_user_id, actor_space_id, work_ms, work_started_at,
            waiting_reason, waiting_chat_id, waiting_step_id,
            result, error, cancel_requested_at, replaces_run_id, runtime_state,
            seq, created_at, started_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
        run.id,
        run.projectId,
        run.automationName,
        run.subject,
        run.state,
        toJson(run.snapshot),
        toJson(run.trigger),
        run.folderId,
        run.folderPath,
        run.workspaceId ?? null,
        run.worktreePath ?? null,
        run.rootChatId ?? null,
        actAs?.backendId ?? null,
        actAs?.userId ?? null,
        actAs?.spaceId ?? null,
        run.workMs,
        run.workStartedAt ?? null,
        run.waitingReason ?? null,
        run.waitingChatId ?? null,
        run.waitingStepId ?? null,
        run.result ?? null,
        run.error ?? null,
        run.cancelRequestedAt ?? null,
        replacesRunId ?? null,
        toJson(runtimeState),
        run.seq,
        run.createdAt,
        run.startedAt ?? null,
        run.finishedAt ?? null
    );

    const insertStep = db.query(`
        INSERT INTO automation_steps (
            run_id, step_id, idx, kind, name, state, chat_id, target_agent_id,
            folder_path, workspace_id, attempts, reminders, exit_code,
            result, error, log_path, output_tail, started_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (let idx = 0; idx < run.steps.length; idx++) {
        const step = run.steps[idx]!;
        insertStep.run(
            run.id,
            step.stepId,
            idx,
            step.kind,
            step.name ?? null,
            step.state,
            step.chatId ?? null,
            step.targetAgentId ?? null,
            step.folderPath ?? null,
            step.workspaceId ?? null,
            step.attempts,
            step.reminders,
            step.exitCode ?? null,
            step.result ?? null,
            step.error ?? null,
            step.logPath ?? null,
            step.outputTail ?? null,
            step.startedAt ?? null,
            step.finishedAt ?? null
        );
    }
}

export function updateAutomationRun(db: Database, stored: StoredAutomationRun): boolean {
    const { run, replacesRunId, runtimeState } = stored;
    return (
        db
            .query(`
        UPDATE automation_runs SET
            state = ?,
            workspace_id = ?,
            worktree_path = ?,
            root_chat_id = ?,
            work_ms = ?,
            work_started_at = ?,
            waiting_reason = ?,
            waiting_chat_id = ?,
            waiting_step_id = ?,
            result = ?,
            error = ?,
            cancel_requested_at = ?,
            replaces_run_id = ?,
            runtime_state = ?,
            seq = ?,
            started_at = ?,
            finished_at = ?
        WHERE id = ?
    `)
            .run(
                run.state,
                run.workspaceId ?? null,
                run.worktreePath ?? null,
                run.rootChatId ?? null,
                run.workMs,
                run.workStartedAt ?? null,
                run.waitingReason ?? null,
                run.waitingChatId ?? null,
                run.waitingStepId ?? null,
                run.result ?? null,
                run.error ?? null,
                run.cancelRequestedAt ?? null,
                replacesRunId ?? null,
                toJson(runtimeState),
                run.seq,
                run.startedAt ?? null,
                run.finishedAt ?? null,
                run.id
            ).changes > 0
    );
}

export function updateAutomationStep(db: Database, runId: AutomationRunId, step: AutomationStepRun): boolean {
    return (
        db
            .query(`
        UPDATE automation_steps SET
            state = ?,
            chat_id = ?,
            target_agent_id = ?,
            folder_path = ?,
            workspace_id = ?,
            attempts = ?,
            reminders = ?,
            exit_code = ?,
            result = ?,
            error = ?,
            log_path = ?,
            output_tail = ?,
            started_at = ?,
            finished_at = ?
        WHERE run_id = ? AND step_id = ?
    `)
            .run(
                step.state,
                step.chatId ?? null,
                step.targetAgentId ?? null,
                step.folderPath ?? null,
                step.workspaceId ?? null,
                step.attempts,
                step.reminders,
                step.exitCode ?? null,
                step.result ?? null,
                step.error ?? null,
                step.logPath ?? null,
                step.outputTail ?? null,
                step.startedAt ?? null,
                step.finishedAt ?? null,
                runId,
                step.stepId
            ).changes > 0
    );
}

/** Only this writes the usage of a step: the engine keeps a copy of the other fields while it works, and would put an old number back. */
export function setAutomationStepUsage(
    db: Database,
    runId: AutomationRunId,
    stepId: string,
    usage: AutomationUsage
): void {
    db.query('UPDATE automation_steps SET usage = ? WHERE run_id = ? AND step_id = ?').run(
        toJson(usage),
        runId,
        stepId
    );
}

/** When the run last began to wait for a person. */
export function automationRunWaitingSince(db: Database, runId: AutomationRunId): number | undefined {
    const row = db
        .query(
            `SELECT at FROM automation_run_events WHERE run_id = ? AND type = 'run.waiting' ORDER BY seq DESC LIMIT 1`
        )
        .get(runId) as { at: number } | null;
    return row?.at;
}

/** Ended runs that still have logs to remove: the ones that ended before a time. */
export function automationRunsEndedBefore(db: Database, before: number): AutomationRunId[] {
    return (
        db.query('SELECT id FROM automation_runs WHERE finished_at < ?').all(before) as { id: AutomationRunId }[]
    ).map(({ id }) => id);
}

export function appendAutomationRunEvent(
    db: Database,
    runId: AutomationRunId,
    type: AutomationProgressEventType,
    run: AutomationRun,
    at: number,
    step?: AutomationStepRun
): AutomationProgressEvent {
    const nextSeq =
        ((
            db.query('SELECT COALESCE(MAX(seq), 0) AS n FROM automation_run_events WHERE run_id = ?').get(runId) as {
                n: number;
            }
        )?.n ?? 0) + 1;
    const stampedRun: AutomationRun = { ...run, seq: nextSeq };
    const event: AutomationProgressEvent = {
        runId,
        seq: nextSeq,
        at,
        type,
        run: stampedRun,
        ...(step && { step }),
    };
    db.query('UPDATE automation_runs SET seq = ? WHERE id = ?').run(nextSeq, runId);
    db.query('INSERT INTO automation_run_events (run_id, seq, type, payload, at) VALUES (?, ?, ?, ?, ?)').run(
        runId,
        nextSeq,
        type,
        JSON.stringify(event),
        at
    );
    return event;
}

export function listAutomationRunEventsSince(
    db: Database,
    runId: AutomationRunId,
    afterSeq: number
): AutomationProgressEvent[] {
    const rows = db
        .query(
            'SELECT run_id, seq, type, payload, at FROM automation_run_events WHERE run_id = ? AND seq > ? ORDER BY seq'
        )
        .all(runId, afterSeq) as EventRow[];
    return rows.map(row => JSON.parse(row.payload) as AutomationProgressEvent);
}

/** Timestamp (`at`) of the most recent persisted progress event for `runId`, if any. */
export interface AutomationRunQuery {
    projectId?: string;
    subject?: string;
    automationName?: string;
    states?: readonly AutomationRunState[];
    /** When given, restricts results to runs whose `actAs` matches `actor` under the same rule as chats. */
    actor?: ActorContext;
}

export interface AutomationRunPosition {
    createdAt: number;
    id: AutomationRunId;
}

function sqlActAsCondition(actAs?: ChatOwner, alias = 'automation_runs'): { sql: string; params: (string | null)[] } {
    if (!actAs) {
        return { sql: `(${alias}.actor_backend_id IS NULL AND ${alias}.actor_user_id IS NULL)`, params: [] };
    }
    return {
        sql: `(${alias}.actor_backend_id = ? AND ${alias}.actor_user_id = ? AND ${alias}.actor_space_id IS ?)`,
        params: [actAs.backendId, actAs.userId, actAs.spaceId ?? null],
    };
}

function whereClause(
    filter: AutomationRunQuery,
    after?: AutomationRunPosition
): { where: string; params: (string | number | null)[] } {
    const conditions: string[] = [];
    const params: (string | number | null)[] = [];

    if (filter.projectId !== undefined) {
        conditions.push('project_id = ?');
        params.push(filter.projectId);
    }
    if (filter.subject !== undefined) {
        conditions.push('subject = ?');
        params.push(filter.subject);
    }
    if (filter.automationName !== undefined) {
        conditions.push('automation_name = ?');
        params.push(filter.automationName);
    }
    if (filter.states !== undefined && filter.states.length > 0) {
        conditions.push(`state IN (${filter.states.map(() => '?').join(', ')})`);
        params.push(...filter.states);
    }
    if (filter.actor !== undefined) {
        if (!filter.actor.owner && (!filter.actor.backendId || !filter.actor.userId)) {
            conditions.push('0');
        } else {
            const cond = sqlActAsCondition(actorChatOwner(filter.actor));
            conditions.push(cond.sql);
            params.push(...cond.params);
        }
    }
    if (after) {
        conditions.push('(created_at, id) < (?, ?)');
        params.push(after.createdAt, after.id);
    }

    return { where: conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '', params };
}

export function listAutomationRuns(
    db: Database,
    filter: AutomationRunQuery = {},
    page: { limit?: number; after?: AutomationRunPosition } = {}
): AutomationRunSummary[] {
    const { where, params } = whereClause(filter, page.after);
    const limit = page.limit === undefined ? '' : 'LIMIT ?';
    const rows = db
        .query(`SELECT * FROM automation_runs ${where} ORDER BY created_at DESC, id DESC ${limit}`)
        .all(...params, ...(page.limit === undefined ? [] : [page.limit])) as RunRow[];

    return rows.map(row => {
        const counts = db
            .query(
                "SELECT COUNT(*) AS total, COALESCE(SUM(state = 'succeeded'), 0) AS done FROM automation_steps WHERE run_id = ?"
            )
            .get(row.id) as { total: number; done: number };
        return clean({
            id: row.id,
            projectId: row.project_id,
            automationName: row.automation_name,
            subject: row.subject,
            state: row.state,
            waitingReason: row.waiting_reason,
            waitingChatId: row.waiting_chat_id,
            waitingStepId: row.waiting_step_id,
            result: row.result,
            error: row.error,
            workMs: row.work_ms,
            stepsTotal: counts.total,
            stepsDone: counts.done,
            createdAt: row.created_at,
            startedAt: row.started_at,
            finishedAt: row.finished_at,
        }) as AutomationRunSummary;
    });
}

export function countAutomationRuns(db: Database, filter: AutomationRunQuery = {}): number {
    const { where, params } = whereClause(filter);
    return (db.query(`SELECT COUNT(*) AS n FROM automation_runs ${where}`).get(...params) as { n: number }).n;
}

export function listActiveAutomationRuns(
    db: Database,
    filter?: { projectId?: string; subject?: string; actAs?: ChatOwner; matchActAs?: boolean }
): StoredAutomationRun[] {
    const conditions = ["state NOT IN ('succeeded', 'failed', 'cancelled')"];
    const params: (string | null)[] = [];
    if (filter?.projectId !== undefined) {
        conditions.push('project_id = ?');
        params.push(filter.projectId);
    }
    if (filter?.subject !== undefined) {
        conditions.push('subject = ?');
        params.push(filter.subject);
    }
    if (filter?.matchActAs) {
        const cond = sqlActAsCondition(filter.actAs);
        conditions.push(cond.sql);
        params.push(...cond.params);
    }
    const rows = db
        .query(`SELECT rowid AS created_order, * FROM automation_runs WHERE ${conditions.join(' AND ')} ORDER BY rowid`)
        .all(...params) as RunRow[];
    return rows.map(row => toStored(row, listAutomationSteps(db, row.id)));
}

/**
 * Most recent earlier run for a `(projectId, subject, actAs)` that actually created or used a chat, strictly
 * older than `beforeOrder`. Returns `undefined` if that run was abandoned on force-cancel so the next run takes
 * a fresh chat and worktree instead of waiting on or reusing the abandoned ones.
 */
export function latestSubjectRunWithChat(
    db: Database,
    projectId: string,
    subject: string,
    actAs: ChatOwner | undefined,
    excludeRunId: string,
    beforeOrder: number
): StoredAutomationRun | undefined {
    const act = sqlActAsCondition(actAs);
    const row = db
        .query(`
            SELECT rowid AS created_order, *
            FROM automation_runs
            WHERE project_id = ? AND subject = ? AND ${act.sql} AND id <> ? AND rowid < ?
              AND (
                root_chat_id IS NOT NULL
                OR EXISTS (SELECT 1 FROM automation_steps s WHERE s.run_id = automation_runs.id AND s.chat_id IS NOT NULL)
              )
            ORDER BY rowid DESC
            LIMIT 1
        `)
        .get(projectId, subject, ...act.params, excludeRunId, beforeOrder) as RunRow | null;
    if (!row) return undefined;
    const stored = toStored(row, listAutomationSteps(db, row.id));
    if (stored.runtimeState.abandonedOnForceCancel) return undefined;
    return stored;
}

/**
 * Most recent run for a `(projectId, subject, actAs)` that established a root chat, excluding `excludeRunId`.
 * Returns `undefined` if that latest run was abandoned on force-cancel so the next run starts fresh.
 */
export function latestSubjectRootChat(
    db: Database,
    projectId: string,
    subject: string,
    actAs: ChatOwner | undefined,
    excludeRunId?: string,
    beforeOrder?: number
): { runId: string; rootChatId: string; workspaceId?: string; worktreePath?: string } | undefined {
    const act = sqlActAsCondition(actAs);
    const row = db
        .query(`
            SELECT id, root_chat_id, workspace_id, worktree_path, runtime_state
            FROM automation_runs
            WHERE project_id = ? AND subject = ? AND ${act.sql} AND root_chat_id IS NOT NULL
              AND (? IS NULL OR id <> ?)
              AND (? IS NULL OR rowid < ?)
            ORDER BY rowid DESC
            LIMIT 1
        `)
        .get(
            projectId,
            subject,
            ...act.params,
            excludeRunId ?? null,
            excludeRunId ?? null,
            beforeOrder ?? null,
            beforeOrder ?? null
        ) as {
        id: string;
        root_chat_id: string;
        workspace_id: string | null;
        worktree_path: string | null;
        runtime_state: string | null;
    } | null;
    if (!row) return undefined;
    const runtimeState = parseJson<AutomationRuntimeState>(row.runtime_state);
    if (runtimeState?.abandonedOnForceCancel) return undefined;
    return {
        runId: row.id,
        rootChatId: row.root_chat_id,
        ...(row.workspace_id && { workspaceId: row.workspace_id }),
        ...(row.worktree_path && { worktreePath: row.worktree_path }),
    };
}

/**
 * Single ownership rule for threads (spawned or messaged via `thread_tell`) and workflows started from `chat`:
 * - While a step of an active automation run is open in `chat`, everything its agent starts or writes to belongs
 *   to that run, whatever woke the agent (automation prompt, CI, workflow, thread notice, or person message).
 * - For a thread already owned by an active automation run, nested threads and workflows inherit that run.
 * - Between steps (no step open in `chat`), only work woken by the run itself belongs to it; work a person's own
 *   message asked for stays outside the run.
 */
export function activeAutomationRunForChat(db: Database, chat: Chat): AutomationRunId | undefined {
    const rid = chat.automationRunId;
    if (!rid) return undefined;
    const stored = getStoredAutomationRun(db, rid);
    if (!stored || isTerminalAutomationRunState(stored.run.state)) return undefined;

    if (chat.parentChatId !== undefined) return rid;

    const hasOpenStepHere = Object.values(stored.runtimeState.activeSteps).some(
        step => step.chatId === chat.id && step.phase !== 'starting'
    );
    if (hasOpenStepHere) return rid;

    if (chat.orchestratorRunId) {
        const lastUser = lastUserItem(db, chat.orchestratorRunId);
        if (lastUser?.body.kind === 'user') {
            const from = lastUser.body.from;
            if (from === undefined) return undefined;
            if (from.kind === 'automation' && from.runId === rid) return rid;
            if (from.kind === 'threadNotice') {
                return from.threads.some(entry => getChat(db, entry.chatId)?.automationRunId === rid) ? rid : undefined;
            }
            if (from.kind === 'workflow') {
                return stored.runtimeState.ownedWorkflowRunIds?.includes(from.runId) ? rid : undefined;
            }
        }
    }
    return undefined;
}

/** Whether the turn of a chat answers what its parent's agent asked it, and not what brought the chat its work. */
export const isAskedByParent = (chat: Chat, from: MessageSource | undefined): boolean =>
    from?.kind === 'thread' && from.chatId === chat.parentChatId;

/**
 * Whether the turn a chat has now, or had last, works on a step of a flow: the engine waits for it and passes its result on, so nobody else has to hear of it. A chat keeps
 * its step after the step is over, so what counts is that the step is open.
 */
export function isFlowTurn(db: Database, chat: Chat): boolean {
    const stored = chat.automationRunId ? getStoredAutomationRun(db, chat.automationRunId) : undefined;
    const isOpen = Object.values(stored?.runtimeState.activeSteps ?? {}).some(
        step => step.chatId === chat.id && step.phase !== 'starting'
    );
    if (!isOpen) return false;
    const last = chat.orchestratorRunId ? lastUserItem(db, chat.orchestratorRunId) : undefined;
    return !isAskedByParent(chat, last?.body.kind === 'user' ? last.body.from : undefined);
}

/**
 * Automation run ID for a newly spawned thread under `chat`:
 * - While `chat`'s run is active, follows `activeAutomationRunForChat` so person-started threads between steps stay outside the run.
 * - Once `chat`'s run has ended, threads under that chat still inherit `chat.automationRunId` so the app keeps them hidden with the run.
 */
export function threadAutomationRunForChat(db: Database, chat: Chat): AutomationRunId | undefined {
    const rid = chat.automationRunId;
    if (!rid) return undefined;
    const stored = getStoredAutomationRun(db, rid);
    if (!stored || isTerminalAutomationRunState(stored.run.state)) return rid;
    return activeAutomationRunForChat(db, chat);
}

/** The automation run a chat belongs to, or the nearest chat above it that has one. Also after that run has ended, and for a thread a person opened between its steps. */
export function automationRunOfChat(db: Database, chatId: string): AutomationRunId | undefined {
    const seen = new Set<string>();
    for (let id: string | undefined = chatId; id !== undefined && !seen.has(id); ) {
        seen.add(id);
        const chat = getChat(db, id);
        if (chat?.automationRunId) return chat.automationRunId;
        id = chat?.parentChatId;
    }
    return undefined;
}

/**
 * The chat whose run a backend knows an agent's work by: the chat itself when it has a step of the run, else the nearest chat above it that has. A thread that was opened after
 * the run ended is in no report of it.
 */
export function reportedChatOf(db: Database, chatId: string): { chatId: string; automationRunId?: AutomationRunId } {
    const automationRunId = automationRunOfChat(db, chatId);
    if (!automationRunId) return { chatId };
    const steps = new Set(getAutomationRun(db, automationRunId)?.steps.map(step => step.chatId));
    const seen = new Set<string>();
    for (let id: string | undefined = chatId; id !== undefined && !seen.has(id); id = getChat(db, id)?.parentChatId) {
        if (steps.has(id)) return { chatId: id, automationRunId };
        seen.add(id);
    }
    return { chatId, automationRunId };
}

/** Records that `workflowRunId` was started by automation run `runId`. */
export function recordAutomationWorkflow(db: Database, runId: AutomationRunId, workflowRunId: string): void {
    const stored = getStoredAutomationRun(db, runId);
    if (!stored) return;
    const existing = stored.runtimeState.ownedWorkflowRunIds ?? [];
    if (existing.includes(workflowRunId)) return;
    stored.runtimeState.ownedWorkflowRunIds = [...existing, workflowRunId];
    updateAutomationRun(db, stored);
}

/** Returns the active automation run that owns `workflowRunId`, if any. */
export function automationRunOfWorkflow(db: Database, workflowRunId: string): AutomationRunId | undefined {
    const rows = db
        .query('SELECT id, runtime_state FROM automation_runs WHERE runtime_state LIKE ?')
        .all(`%${workflowRunId}%`) as { id: string; runtime_state: string | null }[];
    for (const row of rows) {
        const state = parseJson<AutomationRuntimeState>(row.runtime_state);
        if (state?.ownedWorkflowRunIds?.includes(workflowRunId)) return row.id;
    }
    return undefined;
}

/** Returns whether `chatId` was abandoned by any force-cancelled automation run (so retry must not reuse it). */
export function isChatAbandonedByForceCancel(db: Database, chatId: string): boolean {
    const rows = db
        .query(
            'SELECT id, root_chat_id, runtime_state FROM automation_runs WHERE runtime_state LIKE \'%"abandonedOnForceCancel":true%\''
        )
        .all() as { id: string; root_chat_id: string | null; runtime_state: string | null }[];
    for (const row of rows) {
        const state = parseJson<AutomationRuntimeState>(row.runtime_state);
        if (!state?.abandonedOnForceCancel) continue;
        if (row.root_chat_id === chatId) return true;
        if (Object.values(state.agentChats ?? {}).some(ref => ref.chatId === chatId)) return true;
        const hasStep = db
            .query('SELECT 1 FROM automation_steps WHERE run_id = ? AND chat_id = ? LIMIT 1')
            .get(row.id, chatId);
        if (hasStep) return true;
    }
    return false;
}

/** Walks `chatId` and its parent chain to find the nearest owning automation run (including threads of a run). */
export function automationRunForChatChain(db: Database, chatId: string | undefined): AutomationRun | undefined {
    const seen = new Set<string>();
    for (let id = chatId; id !== undefined && !seen.has(id); ) {
        seen.add(id);
        const chat = getChat(db, id);
        if (!chat) return undefined;
        if (chat.automationRunId) {
            const run = getAutomationRun(db, chat.automationRunId);
            if (run) return run;
        }
        id = chat.parentChatId;
    }
    return undefined;
}

const isLocalOnlyResult = (result: AutomationDocument['work']): boolean => {
    const kind = result?.result ?? 'nothing';
    return kind === 'nothing' || kind === 'commit';
};

/**
 * True when `chatId` (or an ancestor chat) belongs to an automation run whose `work.result` keeps branches local
 * (`commit` or `nothing`). Automatic push/Sync must stay off for these runs and their threads.
 */
export function automationBlocksAutoPush(db: Database, chatId: string | undefined): boolean {
    const run = automationRunForChatChain(db, chatId);
    return run !== undefined && isLocalOnlyResult(run.snapshot.work);
}

/**
 * True while a run whose `work.result` keeps branches local (`commit` or `nothing`) works in this place, so Sync on the timer does not push its
 * commits. A finished run blocks nothing: the place may belong to an ordinary chat, and the timer pushes only a branch that is on origin already.
 */
export function placeHasLocalOnlyAutomation(db: Database, workspaceId: string | undefined, path: string): boolean {
    const rows = db
        .query(
            `SELECT snapshot FROM automation_runs
             WHERE state NOT IN ('succeeded', 'failed', 'cancelled')
               AND (workspace_id = ?1 OR worktree_path = ?2 OR (folder_path = ?2 AND worktree_path IS NULL))`
        )
        .all(workspaceId ?? null, path) as { snapshot: string }[];
    return rows.some(row => isLocalOnlyResult(parseJson<AutomationDocument>(row.snapshot)?.work));
}
