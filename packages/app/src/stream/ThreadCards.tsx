import { Button } from '@clowdy/components/Button';
import { Collapsible, CollapsibleMotionContent, CollapsibleTrigger } from '@clowdy/components/Collapsible';
import { Shimmer } from '@clowdy/components/Shimmer';
import { Text } from '@clowdy/components/Text';
import { Tooltip } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown } from '@clowdy/icons/8';
import { Robot2 } from '@clowdy/icons/14';
import { cn } from '@clowdy/lib';
import { type ReactNode, use, useId } from 'react';

import { AgentMark } from '../features/agents/AgentMark';
import { i18nDaemon } from '../shared/i18nDaemon';
import { titleWhenCut } from '../shared/titleWhenCut';
import { Clamp } from './Clamp';
import { Markdown } from './Markdown';
import { OutcomeMark } from './OutcomeMark';
import { StreamLinksContext } from './StreamLinks';
import styles from './ThreadCards.module.css';

import type { ChatId, EngineId, ThreadNotice, ThreadOutcome } from '@clowdy/protocol';

/** The lines of a thread's message (a whole brief, often) that show until the person opens the rest, as many as of the person's own long messages. */
const MESSAGE_LINES = 16;

/** What opens a chat from a card that names it: nothing when the project no longer has that chat (or nothing opens chats here). */
function useOpenChat(chatId: ChatId): (() => void) | undefined {
    const { hasChat, onOpenChat } = use(StreamLinksContext);

    if (!onOpenChat || hasChat?.(chatId) === false) return undefined;

    return () => onOpenChat(chatId);
}

/**
 * The name a chat has now, for a card that was written when it had another: a message and a notice keep the title the chat had then, and a rename would leave the old one on its
 * cards while the header, the list and the strip say the new. Without links, or when the project no longer has the chat, it is the title the card kept.
 */
function useChatTitle(chatId: ChatId, kept: string): string {
    const { chatOfId } = use(StreamLinksContext);
    const now = chatOfId?.(chatId)?.title;

    return now !== undefined && now.trim() !== '' ? now : kept;
}

/** The started provider of a thread for its notice card when the project still has the chat. */
function useChatEngine(chatId: ChatId): EngineId | undefined {
    const { chatOfId } = use(StreamLinksContext);

    return chatOfId?.(chatId)?.engine;
}

/** A thread's name in a card: a link that opens the thread, or plain words when the project no longer has it (or nothing opens chats here). */
function ChatName({ chatId, title }: { chatId: ChatId; title: string }) {
    const open = useOpenChat(chatId);
    const shown = useChatTitle(chatId, title);

    if (!open) {
        return (
            <span className={styles.messageTitleText} onPointerEnter={titleWhenCut(shown)}>
                {shown}
            </span>
        );
    }

    return (
        <Button variant="inline" size="unset" className={styles.link} onPress={open} truncate>
            <span className={styles.messageTitleText} onPointerEnter={titleWhenCut(shown)}>
                {shown}
            </span>
        </Button>
    );
}

const NOTICE_OUTCOME_LABELS: Record<ThreadOutcome, () => string> = {
    finished: m.desktop_conversation_notice_finished,
    failed: m.desktop_status_failed,
    interrupted: m.desktop_status_interrupted,
    moved: m.desktop_conversation_notice_moved,
};

export interface AgentCardProps {
    /** Element slot attribute (`agent-card` for native sub-agents, `thread-notice` for stopped threads). */
    slot?: string;
    /** What the agent or the thread is called: what a sub-agent was asked to do, or a thread's title. */
    name: string;
    /** How it ended (`Finished`, `Failed`, `Interrupted`, `Moved to root chats`). None while it works. */
    outcome?: ThreadOutcome;
    /** Header mark when the work has its own icon (such as a thread's provider) instead of the outcome mark. */
    icon?: ReactNode;
    /** While it works: what it does now, shown beside its name. */
    activity?: string;
    /** Its last words, or why it failed: Markdown, revealed on demand. */
    report?: string;
    /** Titles of what it still has open in the background, when its report is not its final result. */
    open?: readonly string[];
    /** Opens its page or its chat from its title. Without it the title is plain text. */
    onOpen?: () => void;
}

function AgentCardHeader({
    icon,
    name,
    outcome,
    activity,
    activityId,
    onOpen,
    hasBody,
    expanded = false,
}: {
    icon: ReactNode;
    name: string;
    outcome?: ThreadOutcome;
    activity?: string;
    activityId: string;
    onOpen?: () => void;
    hasBody: boolean;
    expanded?: boolean;
}) {
    const running = outcome === undefined;
    const toggleLabel = expanded ? m.desktop_conversation_hide_message() : m.desktop_conversation_show_message();
    const titleContent = running ? (
        <Shimmer duration={1} className={styles.noticeShimmer}>
            {name}
        </Shimmer>
    ) : (
        name
    );

    return (
        <div className={styles.noticeHead}>
            <span className={styles.noticeIcon} aria-hidden>
                {icon}
            </span>
            <span className={styles.noticeMain}>
                {onOpen ? (
                    <Button
                        variant="inline"
                        size="unset"
                        className={styles.noticeTitleButton}
                        onPress={onOpen}
                        aria-describedby={running && activity ? activityId : undefined}
                        truncate
                    >
                        <span className={styles.noticeTitleText} onPointerEnter={titleWhenCut(name)}>
                            {titleContent}
                        </span>
                    </Button>
                ) : (
                    <span className={styles.noticeTitle} onPointerEnter={titleWhenCut(name)}>
                        {titleContent}
                    </span>
                )}
                {running ? (
                    activity && (
                        <span id={activityId} className={styles.noticeActivity} onPointerEnter={titleWhenCut(activity)}>
                            {activity}
                        </span>
                    )
                ) : (
                    <span className={styles.noticeStatus} data-outcome={outcome}>
                        {NOTICE_OUTCOME_LABELS[outcome]()}
                    </span>
                )}
            </span>
            {hasBody && (
                <Tooltip content={toggleLabel}>
                    <CollapsibleTrigger asChild>
                        <Button
                            type="button"
                            iconOnly
                            size="unset"
                            variant="inline"
                            color="secondary"
                            className={styles.noticeToggle}
                            aria-label={toggleLabel}
                        >
                            <ChevronDown className={cn('chevron', 'next')} aria-expanded={expanded} aria-hidden />
                        </Button>
                    </CollapsibleTrigger>
                </Tooltip>
            )}
        </div>
    );
}

/**
 * The compact row for other work in a stream, shared by native sub-agents and stopped subthreads: a provider mark, shimmering name, and live activity while running;
 * once stopped, the outcome or provider icon, title, outcome status, and an optional `Show message` disclosure for the full report.
 */
export function AgentCard({
    slot = 'agent-card',
    name,
    outcome,
    icon,
    activity,
    report,
    open = [],
    onOpen,
}: AgentCardProps) {
    const running = outcome === undefined;
    const activityId = useId();
    const text = report?.trim() ?? '';
    const hasBody = !running && (text !== '' || open.length > 0);
    const headerIcon = icon ?? (outcome ? <OutcomeMark outcome={outcome} /> : <Robot2 />);

    if (!hasBody) {
        return (
            <div className={styles.notice} data-slot={slot} data-outcome={outcome} aria-busy={running || undefined}>
                <AgentCardHeader
                    icon={headerIcon}
                    name={name}
                    outcome={outcome}
                    activity={activity}
                    activityId={activityId}
                    onOpen={onOpen}
                    hasBody={false}
                />
            </div>
        );
    }

    return (
        <Collapsible className={styles.notice} defaultOpen={false} data-slot={slot} data-outcome={outcome}>
            {({ state }) => (
                <>
                    <AgentCardHeader
                        icon={headerIcon}
                        name={name}
                        outcome={outcome}
                        activity={activity}
                        activityId={activityId}
                        onOpen={onOpen}
                        hasBody
                        expanded={state.isExpanded}
                    />
                    <CollapsibleMotionContent className={styles.noticeCollapse}>
                        <div className={styles.noticeBody}>
                            {open.length > 0 && (
                                <div className={styles.noticeMeta}>
                                    <Text variant="xs" color="secondary">
                                        {m.desktop_not_final_result()}
                                    </Text>
                                    <Text variant="xs" color="secondary">
                                        {`Still running: ${open.join(', ')}`}
                                    </Text>
                                </div>
                            )}
                            {text !== '' && <Markdown text={text} allowRecap />}
                        </div>
                    </CollapsibleMotionContent>
                </>
            )}
        </Collapsible>
    );
}

export interface ThreadMessageCardProps {
    /** The chat that wrote: a thread of the same tree, or the parent that started this thread (or this sub-agent). */
    chatId: ChatId;
    title: string;
    text: string;
    /** The stream item this message is, so the turn rail can scroll to it. */
    turn?: string;
}

/**
 * A message another chat of the thread tree wrote (`clowdy thread tell`, or the first message of a thread or of a sub-agent from its parent): styled
 * like a `UserBubble` speech bubble on the right with the sender chat's provider mark (`AgentMark`, falling back to `Robot2`) and clickable name below it.
 */
export function ThreadMessageCard({ chatId, title, text, turn }: ThreadMessageCardProps) {
    const engine = useChatEngine(chatId);

    return (
        <div className={styles.messageRow} data-slot="thread-message" data-turn={turn}>
            {text.trim() !== '' && (
                <div className={styles.messageBubble}>
                    <Clamp lines={MESSAGE_LINES} moreLabel={m.desktop_conversation_show_full_message()}>
                        <Markdown text={text} allowRecap />
                    </Clamp>
                </div>
            )}
            <div className={styles.messageHead}>
                <span className={styles.messageIcon} aria-hidden>
                    {engine !== undefined ? <AgentMark engine={engine} size={12} /> : <Robot2 width={12} height={12} />}
                </span>
                <span className={styles.messageTitle}>
                    <span className={styles.messagePrefix}>{`${m.desktop_message_from()} `}</span>
                    <ChatName chatId={chatId} title={title} />
                </span>
            </div>
        </div>
    );
}

/** One thread that stopped: rendered through the unified `AgentCard` with the thread's provider mark. */
export function NoticeCard({ notice }: { notice: ThreadNotice }) {
    const open = useOpenChat(notice.chatId);
    const title = useChatTitle(notice.chatId, notice.title);
    const engine = useChatEngine(notice.chatId);

    return (
        <AgentCard
            slot="thread-notice"
            name={title}
            outcome={notice.outcome}
            icon={engine !== undefined ? <AgentMark engine={engine} /> : undefined}
            report={notice.text === undefined ? undefined : i18nDaemon(notice.text, notice.textMessage)}
            open={notice.background}
            onOpen={open}
        />
    );
}

export interface ThreadNoticeCardsProps {
    /** One entry per thread that stopped, as the parent was told in one message. */
    threads: readonly ThreadNotice[];
    /** The stream item the notice is, so the turn rail can scroll to it. */
    turn?: string;
}

/** What a chat is told when threads below it stop: a card per thread, together as one group in the stream. */
export function ThreadNoticeCards({ threads, turn }: ThreadNoticeCardsProps) {
    return (
        <div
            role="group"
            aria-label={m.desktop_conversation_threads_that_stopped()}
            className={styles.group}
            data-turn={turn}
        >
            {threads.map(notice => (
                <NoticeCard key={notice.chatId} notice={notice} />
            ))}
        </div>
    );
}
