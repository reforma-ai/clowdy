import { type ActorContext, getChatOwner } from '../actor';
import {
    countWorkflowCalls,
    countWorkflowCallsByOrigin,
    countWorkflowCallsByState,
    countWorkflowLogs,
    countWorkflowRuns,
    getWorkflowCall,
    listWorkflowCalls,
    listWorkflowRuns,
} from '../db/workflowRuns';
import { invalid, notFound } from '../errors';
import { cut } from '../runs/tool-kit';

import type { Database } from 'bun:sqlite';
import type {
    ChatId,
    WorkflowCall,
    WorkflowCallOptions,
    WorkflowCallState,
    WorkflowNotice,
    WorkflowPhase,
    WorkflowRun,
    WorkflowRunId,
    WorkflowRunState,
} from '@clowdy/protocol';
import type { RunNotice } from './host';

/*
 * What the surfaces of the workflow service (tools, the shell command, the interface to come) read: runs and calls in the bounded forms of spec section 9, so
 * that no surface can put a whole result or prompt in front of an agent by accident. The limits are here and nowhere else.
 */

/** A run's returned value, in `workflow_status`. */
export const STATUS_RESULT_CHARS = 4000;
/** The prompt and the result of one call, in `workflow_history` with `call`. */
export const CALL_TEXT_CHARS = 20_000;
/** The preview of a call's result in a page of calls. */
export const PREVIEW_CHARS = 300;
/** The error of a run, in `workflow_status` and `workflow_list`. */
export const ERROR_CHARS = 2000;
/** The returned value in the notice the origin chat receives (spec section 4.3). */
export const NOTICE_RESULT_CHARS = 16 * 1024;
/** The most calls in a page of `workflow_history`, and how many it gives when not asked. */
export const MAX_CALL_PAGE = 100;
export const DEFAULT_CALL_PAGE = 20;
/** The most runs in a page of `workflow_list`, and how many it gives when not asked. */
export const MAX_RUN_PAGE = 100;
export const DEFAULT_RUN_PAGE = 20;

/** A text that may have been cut: what is kept, how long the whole was, and whether it was cut. */
export interface Cut {
    text: string;
    chars: number;
    truncated: boolean;
}

export function cutText(text: string, max: number): Cut {
    if (text.length <= max) {
        return { text, chars: text.length, truncated: false };
    }

    // `cut` stops before a lone surrogate, so a cut result is still text and never longer than the cap.
    const kept = max > 0 ? cut(text, max) : '';

    return { text: kept, chars: text.length, truncated: true };
}

/** The text a value shows as: a string as it is, anything else as JSON. */
export const textOf = (value: unknown): string =>
    typeof value === 'string' ? value : (JSON.stringify(value) ?? 'null');

export const clip = (text: string, max: number): string =>
    text.length > max ? `${max > 1 ? cut(text, max - 1) : ''}…` : text;

export const isFinalRun = (state: WorkflowRunState): boolean => state !== 'queued' && state !== 'running';

/** How many calls a run has, by where they stand and by where their answers came from. */
export interface CallCounts {
    total: number;
    queued: number;
    running: number;
    succeeded: number;
    failed: number;
    cancelled: number;
    interrupted: number;
    /** Answered by a worker of this run. */
    live: number;
    /** Answered from a record, not by a worker (spec sections 6.3 and 6.4). */
    replayed: number;
}

/** What the evaluation of a run in this process counted, which a restart replay cannot show in the rows. */
export interface RunStats {
    live: number;
    replayed: number;
}

export function countCalls(db: Database, runId: WorkflowRunId, stats?: RunStats): CallCounts {
    const byState = countWorkflowCallsByState(db, runId);
    const origin = stats ?? countWorkflowCallsByOrigin(db, runId);

    return { total: countWorkflowCalls(db, runId), ...byState, live: origin.live, replayed: origin.replayed };
}

export interface WorkflowStatus {
    runId: WorkflowRunId;
    name: string;
    description: string;
    state: WorkflowRunState;
    phase?: string;
    phases: WorkflowPhase[];
    originChatId: ChatId;
    projectId: string;
    folder: string;
    resumedFrom?: WorkflowRunId;
    recoveries: number;
    cancelRequestedAt?: number;
    /** Whether the origin chat was told that the run ended. */
    notice: WorkflowNotice;
    calls: CallCounts;
    /** How many lines the script logged and the run kept. */
    logLines: number;
    /** The returned value as JSON, cut at 4,000 characters, with its whole size. Present for a run that succeeded. */
    result?: Cut;
    error?: string;
    createdAt: number;
    startedAt?: number;
    finishedAt?: number;
    durationMs?: number;
}

export const durationOf = (run: WorkflowRun, now: number): number | undefined =>
    run.startedAt === undefined && run.finishedAt === undefined
        ? undefined
        : (run.finishedAt ?? now) - (run.startedAt ?? run.createdAt);

export function statusOf(db: Database, run: WorkflowRun, now: number, stats?: RunStats): WorkflowStatus {
    const duration = durationOf(run, now);

    return {
        runId: run.id,
        name: run.name,
        description: run.description,
        state: run.state,
        ...(run.phase !== undefined && { phase: run.phase }),
        phases: run.phases,
        originChatId: run.originChatId,
        projectId: run.projectId,
        folder: run.folder,
        ...(run.resumedFrom !== undefined && { resumedFrom: run.resumedFrom }),
        recoveries: run.recoveries,
        ...(run.cancelRequestedAt !== undefined && { cancelRequestedAt: run.cancelRequestedAt }),
        notice: run.notice,
        calls: countCalls(db, run.id, stats),
        logLines: countWorkflowLogs(db, run.id),
        ...('result' in run && { result: cutText(JSON.stringify(run.result ?? null), STATUS_RESULT_CHARS) }),
        ...(run.error !== undefined && { error: clip(run.error, ERROR_CHARS) }),
        createdAt: run.createdAt,
        ...(run.startedAt !== undefined && { startedAt: run.startedAt }),
        ...(run.finishedAt !== undefined && { finishedAt: run.finishedAt }),
        ...(duration !== undefined && { durationMs: duration }),
    };
}

/** One call in a page of `workflow_history`. */
export interface CallSummary {
    index: number;
    label?: string;
    phase?: string;
    state: WorkflowCallState;
    /** Copied from an earlier run (`replayedFrom` names it). */
    replayed: boolean;
    attempts: number;
    chats: ChatId[];
    error?: string;
    /** The first 300 characters of the result. */
    preview?: string;
    startedAt?: number;
    finishedAt?: number;
}

export interface CallsPage {
    runId: WorkflowRunId;
    calls: CallSummary[];
    total: number;
    nextCursor?: string;
}

const summaryOf = (call: WorkflowCall): CallSummary => ({
    index: call.index,
    ...(call.label !== undefined && { label: call.label }),
    ...(call.phase !== undefined && { phase: call.phase }),
    state: call.state,
    replayed: call.replayedFrom !== undefined,
    attempts: call.attempts,
    chats: call.chats,
    ...(call.error !== undefined && { error: clip(call.error, ERROR_CHARS) }),
    ...('result' in call && { preview: clip(textOf(call.result), PREVIEW_CHARS) }),
    ...(call.startedAt !== undefined && { startedAt: call.startedAt }),
    ...(call.finishedAt !== undefined && { finishedAt: call.finishedAt }),
});

/** The calls of a run a page at a time, by number. `cursor` is the `nextCursor` of the page before. */
export function callsPage(db: Database, run: WorkflowRun, query: { cursor?: string; limit?: number } = {}): CallsPage {
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? DEFAULT_CALL_PAGE), 1), MAX_CALL_PAGE);

    if (query.cursor !== undefined && !/^\d+$/.test(query.cursor)) {
        throw invalid(`"${query.cursor}" is not a cursor: pass the nextCursor of the previous page unchanged`);
    }

    const found = listWorkflowCalls(db, run.id, {
        limit: limit + 1,
        ...(query.cursor !== undefined && { after: Number(query.cursor) }),
    });
    const calls = found.slice(0, limit);
    const last = calls.at(-1);

    return {
        runId: run.id,
        calls: calls.map(summaryOf),
        total: countWorkflowCalls(db, run.id),
        ...(last && found.length > limit && { nextCursor: String(last.index) }),
    };
}

/** One call in full, its prompt and its result cut at 20,000 characters. */
export interface CallDetail {
    runId: WorkflowRunId;
    index: number;
    key: string;
    label?: string;
    phase?: string;
    state: WorkflowCallState;
    options: WorkflowCallOptions;
    attempts: number;
    chats: ChatId[];
    prompt: Cut;
    /** A text result as it is, a structured one as JSON (`resultKind` says which). */
    result?: Cut;
    resultKind?: 'text' | 'json';
    error?: string;
    replayedFrom?: { runId: WorkflowRunId; index: number };
    createdAt: number;
    startedAt?: number;
    finishedAt?: number;
}

export function callDetail(db: Database, run: WorkflowRun, index: number): CallDetail {
    const call = getWorkflowCall(db, run.id, index);

    if (!call) {
        throw notFound('Call', `${index} of workflow run ${run.id}`);
    }

    // Instructions on the recorded selection are for the worker, not the history reader.
    const selection = call.options.selection;
    const options = selection?.profile
        ? { ...call.options, selection: { ...selection, profile: { id: selection.profile.id } } }
        : call.options;
    return {
        runId: run.id,
        index: call.index,
        key: call.key,
        ...(call.label !== undefined && { label: call.label }),
        ...(call.phase !== undefined && { phase: call.phase }),
        state: call.state,
        options,
        attempts: call.attempts,
        chats: call.chats,
        prompt: cutText(call.prompt, CALL_TEXT_CHARS),
        ...('result' in call && {
            result: cutText(textOf(call.result), CALL_TEXT_CHARS),
            resultKind: typeof call.result === 'string' ? ('text' as const) : ('json' as const),
        }),
        ...(call.error !== undefined && { error: call.error }),
        ...(call.replayedFrom !== undefined && { replayedFrom: call.replayedFrom }),
        createdAt: call.createdAt,
        ...(call.startedAt !== undefined && { startedAt: call.startedAt }),
        ...(call.finishedAt !== undefined && { finishedAt: call.finishedAt }),
    };
}

/** One run in `workflow_list`. */
export interface RunSummary {
    runId: WorkflowRunId;
    name: string;
    state: WorkflowRunState;
    phase?: string;
    originChatId: ChatId;
    resumedFrom?: WorkflowRunId;
    calls: { total: number; failed: number };
    error?: string;
    createdAt: number;
    startedAt?: number;
    finishedAt?: number;
}

export interface RunsPage {
    runs: RunSummary[];
    total: number;
    nextCursor?: string;
}

const encodeRunCursor = (run: WorkflowRun) => `${run.createdAt}.${run.id}`;

function decodeRunCursor(cursor: string): { createdAt: number; id: string } {
    const match = /^(\d+)\.(wfr_[0-9A-Z]+)$/.exec(cursor);

    if (!match) {
        throw invalid(`"${cursor}" is not a cursor: pass the nextCursor of the previous page unchanged`);
    }

    return { createdAt: Number(match[1]), id: match[2] };
}

/** The runs a chat started, or those of a project, newest first, compact. */
export function runsPage(
    db: Database,
    query: { chatId?: ChatId; projectId?: string; actor?: ActorContext; limit?: number; cursor?: string }
): RunsPage {
    if (query.chatId === undefined && query.projectId === undefined) {
        throw invalid('Say whose runs to list: the chat that started them or the project');
    }

    const limit = Math.min(Math.max(Math.trunc(query.limit ?? DEFAULT_RUN_PAGE), 1), MAX_RUN_PAGE);
    const filter = {
        ...(query.chatId !== undefined && { originChatId: query.chatId }),
        ...(query.projectId !== undefined && { projectId: query.projectId }),
        ...(query.actor !== undefined && { actor: query.actor }),
    };
    const found = listWorkflowRuns(db, filter, {
        limit: limit + 1,
        ...(query.cursor !== undefined && { after: decodeRunCursor(query.cursor) }),
    });
    const runs = found.slice(0, limit);
    const last = runs.at(-1);

    return {
        runs: runs.map(run => ({
            runId: run.id,
            name: run.name,
            state: run.state,
            ...(run.phase !== undefined && { phase: run.phase }),
            originChatId: run.originChatId,
            ...(run.resumedFrom !== undefined && { resumedFrom: run.resumedFrom }),
            calls: { total: countWorkflowCalls(db, run.id), failed: countWorkflowCallsByState(db, run.id).failed },
            ...(run.error !== undefined && { error: clip(run.error, PREVIEW_CHARS) }),
            createdAt: run.createdAt,
            ...(run.startedAt !== undefined && { startedAt: run.startedAt }),
            ...(run.finishedAt !== undefined && { finishedAt: run.finishedAt }),
        })),
        total: countWorkflowRuns(db, filter),
        ...(last && found.length > limit && { nextCursor: encodeRunCursor(last) }),
    };
}

/** What the origin chat is told when the run ended (spec section 4.3). */
export function noticeOf(db: Database, run: WorkflowRun, now: number, stats?: RunStats): RunNotice {
    const counts = countCalls(db, run.id, stats);
    const state = run.state as RunNotice['state'];
    const text = 'result' in run ? JSON.stringify(run.result === undefined ? null : run.result) : undefined;

    return {
        runId: run.id,
        name: run.name,
        state,
        durationMs: durationOf(run, now) ?? 0,
        calls: { total: counts.total, live: counts.live, replayed: counts.replayed, failed: counts.failed },
        ...(text !== undefined && { result: noticeResult(text) }),
        ...(run.error !== undefined && { error: clip(run.error, ERROR_CHARS) }),
    };
}

/**
 * The value in the notice, at most `NOTICE_RESULT_CHARS` characters including the note that it was cut. The host cuts again at the same cap, so a note
 * hung on past it would be cut a second time.
 */
function noticeResult(text: string): string {
    if (text.length <= NOTICE_RESULT_CHARS) {
        return text;
    }

    const note = `… (cut, ${text.length} characters in all)`;
    const room = NOTICE_RESULT_CHARS - note.length;

    return `${room > 0 ? cut(text, room) : ''}${note}`;
}
