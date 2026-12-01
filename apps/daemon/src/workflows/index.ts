import { isTerminalRunStatus } from '@clowdy/protocol';

import { getChat } from '../db/chats';
import { listActiveRuns } from '../db/runs';
import { getWorkflowCall } from '../db/workflowRuns';

import type { Chat, Run } from '@clowdy/protocol';
import type { ChatQueue } from '../runs/queue';
import type { RunService } from '../runs/service';
import type { Store } from '../store';
import type { RecoveryReport, WorkflowService } from './service';

export interface WorkflowRecoveryDeps {
    store: Store;
    runs: RunService;
    queue: ChatQueue;
    workflows: WorkflowService;
}

/** Why a worker that a restart left waiting is cancelled instead of started. */
export const ORPHAN_WORKER_REASON = 'The daemon restarted before this worker ran';

const FINISHED_CALL = new Set(['succeeded', 'failed', 'cancelled', 'interrupted']);

/**
 * A later turn of a worker whose attempt has already finished. `runs.recover()` leaves a queued run queued, and this one must be started: the person
 * sent it after the attempt, and the service will not start that attempt again. A queued run that never started has no `startedAt` (`createRun`); a turn
 * resumed after the run finished keeps the `startedAt` of the turn that did run.
 */
function laterTurn(store: Store, run: Run, chat: Chat): boolean {
    if (
        run.status !== 'queued' ||
        run.startedAt === undefined ||
        chat.workflowRunId === undefined ||
        chat.workflowCall === undefined
    ) {
        return false;
    }

    const call = getWorkflowCall(store.db, chat.workflowRunId, chat.workflowCall);

    return call !== undefined && FINISHED_CALL.has(call.state);
}

/**
 * Run once when the daemon starts, after `RunService.recover()` and before `RunDriver.resumeWaiting()`: continues the workflow runs that were working (spec section 6.3).
 *
 * After `runs.recover()`, because a notice goes into a chat by the state its run is in (an orchestrator the restart interrupted holds its queue). Before `queue.resumePending()`,
 * so a notice that waits for a chat is delivered with the rest of that chat's queue. Before `driver.resumeWaiting()`, because of the workers: a worker's attempt does not outlive
 * the daemon, and the service decides what becomes of its call (it starts a new attempt where one is due). `runs.recover()` interrupts the workers that were running, but
 * one that was only waiting for a place was left to wait, and `resumeWaiting` would start it next to the attempt the service starts, so the call would be done twice. Such a
 * worker is cancelled here, as a Stop cancels it, and its chat stays as history. A later turn of a worker whose call has already finished is not that attempt: it stays
 * queued, and so does any run that is not a worker.
 */
export function recoverWorkflows({
    store,
    runs,
    queue,
    workflows,
}: WorkflowRecoveryDeps): RecoveryReport & { orphans: number } {
    let orphans = 0;

    for (const run of listActiveRuns(store.db)) {
        const chat = run.chatId ? getChat(store.db, run.chatId) : undefined;

        if (
            !chat ||
            chat.workflowRunId === undefined ||
            run.origin === 'native' ||
            isTerminalRunStatus(run.status) ||
            laterTurn(store, run, chat)
        ) {
            continue;
        }

        store.tx(() => {
            runs.cancel(run.id, ORPHAN_WORKER_REASON);
            queue.pause(chat.id, 'stopped');
        });
        orphans += 1;
    }

    return { ...workflows.recover(), orphans };
}
