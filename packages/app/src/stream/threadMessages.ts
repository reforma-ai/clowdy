import * as m from '@clowdy/i18n/messages';

import { pullRequestNumber } from '../features/changes/forgeWords';

import type { CiEndState, MessageSource, ThreadNotice, ThreadOutcome, WorkflowEndState } from '@clowdy/protocol';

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

const CI_WORDS: Record<CiEndState, (inputs: { title: string }) => string> = {
    passed: m.desktop_ci_line_passed,
    failed: m.desktop_ci_line_failed,
    cancelled: m.desktop_ci_line_cancelled,
    missing: m.desktop_ci_line_missing,
};

const MERGED_WORDS: typeof CI_WORDS = {
    passed: m.desktop_ci_line_merged_passed,
    failed: m.desktop_ci_line_merged_failed,
    cancelled: m.desktop_ci_line_merged_cancelled,
    missing: m.desktop_ci_line_merged,
};

/** One line for CI that ended, which the chat that follows it is told: `CI passed: Release 1.4.0`, or `Merged, CI passed: #12 Fix login`. */
export function ciLine({ state, title, merged }: Extract<MessageSource, { kind: 'ci' }>): string {
    return (merged ? MERGED_WORDS : CI_WORDS)[state]({ title });
}

/** One line for what somebody wrote in a connected service: `octocat wrote in “Fix login”`. */
export const eventLine = ({ by, title }: Extract<MessageSource, { kind: 'event' }>): string =>
    by === undefined ? title : m.chat_event_message({ name: by, title });

/** One line for what Autopilot told the agent: why it wrote, since the words are for the agent. */
export function autopilotLine({ reason }: Extract<MessageSource, { kind: 'autopilot' }>): string {
    if (reason?.kind === 'tasks') return m.desktop_autopilot_line_tasks({ tasks: reason.keys.join(', ') });
    if (reason?.kind !== 'merge' && reason?.kind !== 'triage') return m.desktop_autopilot_line_continue();

    const request = pullRequestNumber(reason.number, reason.provider);

    if (reason.kind === 'merge') return m.desktop_autopilot_line_merge({ request });
    if (!reason.conflicts) return m.desktop_autopilot_line_comments({ request });

    return reason.comments
        ? m.desktop_autopilot_line_conflicts_and_comments({ request })
        : m.desktop_autopilot_line_conflicts({ request });
}

/** One line for a workflow run that ended, which the chat that started it is told: `Workflow review-change succeeded`. */
export function workflowLine(from: Extract<MessageSource, { kind: 'workflow' }>): string {
    return `Workflow ${from.name} ${WORKFLOW_WORDS[from.state]}`;
}

/** One line for a message an automation sent to a chat: `Automation Deploy, step test`. */
export function automationLine(from: Extract<MessageSource, { kind: 'automation' }>): string {
    return m.desktop_automation_line({ name: from.automationName, step: from.stepId });
}

/** One line for an MCP server OAuth sign-in that automatically continued the chat: `Signed in to reforma`. */
export function mcpAuthLine(from: Extract<MessageSource, { kind: 'mcpAuth' }>): string {
    return m.desktop_conversation_mcp_signed_in_line({ name: from.serverName });
}
