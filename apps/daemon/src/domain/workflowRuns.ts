import { type ActorContext, assertProjectAccess, getChatOwner, isOwnerVisible, LOCAL_OWNER_ACTOR } from '../actor';
import {
    countWorkflowCalls,
    countWorkflowRuns,
    getWorkflowCall,
    getWorkflowRun,
    insertWorkflowRun,
    listWorkflowCalls,
    listWorkflowLogs,
    listWorkflowRuns,
    updateWorkflowRun,
    upsertWorkflowCall,
} from '../db/workflowRuns';
import { invalid, notFound } from '../errors';
import { requireProject } from './projects';
import { DEFAULT_LIMIT, MAX_LIMIT } from './taskQuery';

import type { WorkflowCall, WorkflowRun, WorkflowRunDetail, WorkflowRunsPage } from '@clowdy/protocol';
import type { WorkflowRunPosition } from '../db/workflowRuns';
import type { Store } from '../store';

export function requireWorkflowRun(store: Store, runId: string): WorkflowRun {
    const run = getWorkflowRun(store.db, runId);

    if (!run) {
        throw notFound('Workflow run', runId);
    }

    return run;
}

/**
 * Writes the run and publishes it (`workflow.run.upserted`), in the caller's transaction, as it is stored now. A run that is not there yet is made and needs its
 * `source`, the script as it was when the run started; one that is there keeps the script it has, whatever is passed, since nothing rewrites it. What the run was
 * made from (its limits, arguments, folder and origin) stays too: only what changes while it lives is written (`updateWorkflowRun`).
 */
export function saveWorkflowRun(store: Store, run: WorkflowRun, source?: string): WorkflowRun {
    if (!updateWorkflowRun(store.db, run)) {
        if (source === undefined) {
            throw new Error(`Workflow run ${run.id} is not there, so it needs its script to be made`);
        }

        insertWorkflowRun(store.db, run, source);
    }

    const current = requireWorkflowRun(store, run.id);

    store.emit(current.projectId, { type: 'workflow.run.upserted', run: current });

    return current;
}

/** Writes the call of the run and publishes it (`workflow.call.upserted`), in the caller's transaction, as it is stored now. */
export function saveWorkflowCall(store: Store, runId: string, call: WorkflowCall): WorkflowCall {
    const run = requireWorkflowRun(store, runId);

    upsertWorkflowCall(store.db, runId, call);
    const current = getWorkflowCall(store.db, runId, call.index)!;

    store.emit(run.projectId, { type: 'workflow.call.upserted', runId, call: current });

    return current;
}

/* ---------------------------------- Reads --------------------------------- */

/** A cursor names the last run of a page by its place in the order, so runs made between pages neither repeat nor shift the rest. */
const encodeRunCursor = (run: WorkflowRun) => `${run.createdAt}.${run.id}`;

function decodeRunCursor(cursor: string): WorkflowRunPosition {
    const match = /^(\d+)\.(wfr_[0-9A-Z]+)$/.exec(cursor);

    if (!match) {
        throw invalid(`"${cursor}" is not a cursor: pass the nextCursor of the previous page unchanged`);
    }

    return { createdAt: Number(match[1]), id: match[2] };
}

function decodeCallCursor(cursor: string): number {
    if (!/^\d+$/.test(cursor)) {
        throw invalid(`"${cursor}" is not a cursor: pass the nextCursor of the previous page unchanged`);
    }

    return Number(cursor);
}

export interface WorkflowRunsQuery {
    /** Only the runs this chat started. */
    chatId?: string;
    /** How many runs, 1 to `MAX_LIMIT`; `DEFAULT_LIMIT` when absent. */
    limit?: number;
    /** The `nextCursor` of the previous page. */
    cursor?: string;
    actor?: ActorContext;
}

/** One page of the project's workflow runs, newest first, read in one transaction so `total` and the page agree. */
export function workflowRunsPage(store: Store, projectId: string, query: WorkflowRunsQuery = {}): WorkflowRunsPage {
    const limit = Math.min(Math.max(query.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
    const after = query.cursor === undefined ? undefined : decodeRunCursor(query.cursor);
    const actor = query.actor ?? LOCAL_OWNER_ACTOR;

    return store.read(() => {
        assertProjectAccess(actor, projectId);
        requireProject(store, projectId);

        const filter = { projectId, ...(query.chatId !== undefined && { originChatId: query.chatId }), actor };
        // One more than the page holds says whether another page follows without a second query.
        const found = listWorkflowRuns(store.db, filter, { limit: limit + 1, after });
        const runs = found.slice(0, limit);
        const last = runs.at(-1);

        return {
            runs,
            total: countWorkflowRuns(store.db, filter),
            ...(last && found.length > limit && { nextCursor: encodeRunCursor(last) }),
        };
    });
}

export interface WorkflowRunQuery {
    /** How many calls, 1 to `MAX_LIMIT`; `MAX_LIMIT` when absent. */
    limit?: number;
    /** The `nextCursor` of the previous page of calls. */
    cursor?: string;
    actor?: ActorContext;
}

/** One run with a page of its calls by number and all the lines it logged, read in one transaction. */
export function workflowRunDetail(store: Store, runId: string, query: WorkflowRunQuery = {}): WorkflowRunDetail {
    const limit = Math.min(Math.max(query.limit ?? MAX_LIMIT, 1), MAX_LIMIT);
    const after = query.cursor === undefined ? undefined : decodeCallCursor(query.cursor);
    const actor = query.actor ?? LOCAL_OWNER_ACTOR;

    return store.read(() => {
        const run = requireWorkflowRun(store, runId);
        assertProjectAccess(actor, run.projectId);
        if (!isOwnerVisible(getChatOwner(store.db, run.originChatId), actor)) {
            throw notFound('Workflow run', runId);
        }
        const found = listWorkflowCalls(store.db, run.id, { limit: limit + 1, after });
        const calls = found.slice(0, limit);
        const last = calls.at(-1);

        return {
            run,
            calls,
            totalCalls: countWorkflowCalls(store.db, run.id),
            ...(last && found.length > limit && { nextCursor: String(last.index) }),
            log: listWorkflowLogs(store.db, run.id),
        };
    });
}
