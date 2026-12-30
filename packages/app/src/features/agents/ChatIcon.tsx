import * as m from '@clowdy/i18n/messages';
import { BoltBordered, Edit } from '@clowdy/icons/12';
import { shownRunStatus } from '@clowdy/protocol';

import {
    AutoAnswerDot,
    RUN_STATUS_VIEW,
    StatusDot,
    showsWorkProgressForTone,
    WorkProgressPill,
    WorkProgressTooltip,
    workPlanProgress,
    workProgressLabel,
} from '../../shared';
import { startedChatProvider } from '../chats/chatProvider';
import { chatRunStatus } from '../chats/chatRun';
import { AgentMark } from './AgentMark';
import { chatDotTone, type ThreadsActivity } from './agentTree';
import styles from './ChatIcon.module.css';

import type { AutoAnswerCountdown, Chat, Run } from '@clowdy/protocol';

/**
 * The provider's mark once the chat has started, or a speech bubble. The status goes on the icon unless the row shows it separately.
 */
export function ChatIcon({
    chat,
    run,
    threads,
    showStatus = true,
    unread = false,
    size = 14,
}: {
    chat: Pick<Chat, 'engine' | 'orchestratorRunId'>;
    run?: Run;
    threads?: ThreadsActivity;
    showStatus?: boolean;
    unread?: boolean;
    size?: number;
}) {
    const icon = <AgentMark engine={startedChatProvider(chat, run)} size={size} />;
    if (!showStatus || !chatDotTone(run, threads, false, unread)) return icon;

    return (
        <span className={styles.icon}>
            {icon}
            <ChatStatus run={run} threads={threads} unread={unread} countdown={false} className={styles.dot} />
        </span>
    );
}

export function ChatStatus({
    run,
    threads,
    threadsAutoAnswer,
    countdown = true,
    className,
    draft = false,
    unread = false,
    agentsInside,
    showWorkProgress = false,
}: {
    run: Run | undefined;
    threads?: ThreadsActivity;
    /** The countdown of a thread's question, for a chat that asks nothing itself. */
    threadsAutoAnswer?: AutoAnswerCountdown;
    /** Whether a question that will answer itself shows the time it has left. */
    countdown?: boolean;
    /** How many agents work inside the chat, for the icon's label when `threads` says some do (`agentsWorkingInside`). */
    agentsInside?: number;
    className?: string;
    draft?: boolean;
    unread?: boolean;
    /** Show a compact work-progress pill around the status dot when a checklist is present. */
    showWorkProgress?: boolean;
}) {
    const tone = chatDotTone(run, threads, draft, unread);

    if (!tone) return null;

    // A thread's question takes priority over a completed or working run.
    const own =
        run !== undefined &&
        chatDotTone(run, undefined, false, unread) === tone &&
        (threads !== 'asking' || tone !== 'accent' || shownRunStatus(run) === 'waiting_user')
            ? run
            : undefined;
    const ownStatus = own && chatRunStatus(own);
    // The chat's own work takes priority; otherwise show the agents working inside it.
    const showAgents = threads === 'working' && tone === 'success' && ownStatus !== 'running';
    const showDraft = draft && tone === 'neutral' && ownStatus === undefined;
    const showBackground = ownStatus === 'waiting_background';
    const progress =
        showWorkProgress && !showDraft && showsWorkProgressForTone(tone) ? workPlanProgress(run?.workPlan) : undefined;
    const baseLabel = showAgents
        ? agentsInside
            ? `${agentsInside} ${agentsInside === 1 ? 'agent works' : 'agents work'} inside`
            : m.desktop_conversation_agents_work_inside()
        : showBackground
          ? m.desktop_conversation_waiting_for_background_work()
          : ownStatus === 'waiting_user'
            ? m.desktop_conversation_waiting_for_you()
            : ownStatus
              ? RUN_STATUS_VIEW[ownStatus].label
              : showDraft
                ? m.desktop_conversation_unsent_draft()
                : 'A thread is waiting for you';
    const preferCurrentStep = tone === 'success' && !showAgents;
    const label = progress ? workProgressLabel(baseLabel, progress, preferCurrentStep) : baseLabel;
    const autoAnswer = countdown && tone === 'accent' ? (own ? own.autoAnswer : threadsAutoAnswer) : undefined;

    if (autoAnswer)
        return <AutoAnswerDot autoAnswer={autoAnswer} label={label} placement="right" className={className} />;

    return (
        <WorkProgressTooltip label={label} plan={progress ? run?.workPlan : undefined} placement="right">
            <span className={className} role="img" aria-label={label} tabIndex={-1}>
                {progress ? (
                    <WorkProgressPill
                        completed={progress.completed}
                        total={progress.total}
                        tone={tone}
                        live={ownStatus === 'running'}
                        ring={showAgents}
                    />
                ) : showAgents ? (
                    <StatusDot tone="success" className={styles.agents} />
                ) : showDraft ? (
                    <Edit className={styles.draft} aria-hidden />
                ) : showBackground ? (
                    <BoltBordered className={styles.command} aria-hidden />
                ) : (
                    <StatusDot status={ownStatus} tone={tone} />
                )}
            </span>
        </WorkProgressTooltip>
    );
}
