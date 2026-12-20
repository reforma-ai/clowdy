import type { MessageSource, ThreadNotice, ThreadOutcome, WorkflowEndState } from '@clowdy/protocol';

/** How a notice's title ends after the thread's name: `Fix login finished`, `… failed`, `… was interrupted`. */
export const OUTCOME_WORDS: Record<ThreadOutcome, string> = {
    finished: 'finished',
    failed: 'failed',
    interrupted: 'was interrupted',
    moved: 'moved to root chats',
};

/** What the threads of one notice ended as, said once: a failure shows over an interruption, and an interruption over a finish, so a mark for several threads never hides that one did not go well. */
export function worstOutcome(notices: readonly Pick<ThreadNotice, 'outcome'>[]): ThreadOutcome {
    if (notices.some(notice => notice.outcome === 'failed')) return 'failed';

    if (notices.some(notice => notice.outcome === 'interrupted')) return 'interrupted';
    return notices.some(notice => notice.outcome === 'moved') ? 'moved' : 'finished';
}

/** One line for a thread that stopped: `Fix login finished`. */
export function noticeLine(notice: Pick<ThreadNotice, 'title' | 'outcome'>): string {
    return `${notice.title} ${OUTCOME_WORDS[notice.outcome]}`;
}

/** How a workflow's line ends after its name: `review-change succeeded`, `… failed`, `… was cancelled`, `… was interrupted`. */
const WORKFLOW_WORDS: Record<WorkflowEndState, string> = {
    succeeded: 'succeeded',
    failed: 'failed',
    cancelled: 'was cancelled',
    interrupted: 'was interrupted',
};

/** One line for a workflow run that ended, which the chat that started it is told: `Workflow review-change succeeded`. */
export function workflowLine(from: Extract<MessageSource, { kind: 'workflow' }>): string {
    return `Workflow ${from.name} ${WORKFLOW_WORDS[from.state]}`;
}
