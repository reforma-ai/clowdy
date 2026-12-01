import { isTerminalRunStatus } from '@clowdy/protocol';

import { getChat } from '../db/chats';
import { listActiveRuns } from '../db/runs';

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

/**
 * Run once when the daemon starts, after `RunService.recover()` and before `RunDriver.resumeWaiting()`: continues the workflow runs that were working (spec section 6.3).
 *
 * After `runs.recover()`, because a notice goes into a chat by the state its run is in (an orchestrator the restart interrupted holds its queue). Before `queue.resumePending()`,
 * so a notice that waits for a chat is delivered with the rest of that chat's queue. Before `driver.resumeWaiting()`, because of the workers: a worker's attempt does not outlive
 * the daemon, and the service decides what becomes of its call (it starts a new attempt where one is due). `runs.recover()` interrupts the workers that were running, but
 * one that was only waiting for a place was left to wait, and `resumeWaiting` would start it next to the attempt the service starts, so the call would be done twice. Such a
 * worker is cancelled here, as a Stop cancels it, and its chat stays as history.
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

        if (chat?.workflowRunId === undefined || isTerminalRunStatus(run.status)) {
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
