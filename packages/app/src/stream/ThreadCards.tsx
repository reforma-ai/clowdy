import { Button } from '@clowdy/components/Button';
import { Shimmer } from '@clowdy/components/Shimmer';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Robot2 } from '@clowdy/icons/14';
import { ProgressLoader } from '@clowdy/icons/assets';
import { type ReactNode, use, useId } from 'react';

import { AgentMark } from '../features/agents/AgentMark';
import { i18nDaemon } from '../shared/i18nDaemon';
import { Clamp } from './Clamp';
import { Markdown } from './Markdown';
import { OutcomeMark } from './OutcomeMark';
import { StreamCard } from './StreamCard';
import { StreamLinksContext } from './StreamLinks';
import styles from './ThreadCards.module.css';
import { OUTCOME_WORDS } from './threadMessages';

import type { ChatId, EngineId, ThreadNotice, ThreadOutcome } from '@clowdy/protocol';

/** The lines of a report that show until the person opens the rest. */
const REPORT_LINES = 4;
/** The lines of a thread's message (a whole brief, often) that show until the person opens the rest, as many as of the person's own long messages. */
const MESSAGE_LINES = 16;
/** What opens the rest of a long text in a card, as it does on the person's own long messages. */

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

    if (!open) return <span>{shown}</span>;

    return (
        <Button variant="inline" className={styles.link} onPress={open}>
            {shown}
        </Button>
    );
}

export interface AgentCardProps {
    /** What the agent or the thread is called: what a sub-agent was asked to do, or a thread's title. */
    name: string;
    /** How it ended, said after its name (`finished`, `failed`, `was interrupted`). None while it works. */
    outcome?: ThreadOutcome;
    /** Header mark when the work has its own icon (such as a thread's provider) instead of the outcome mark. */
    icon?: ReactNode;
    /** While it works: what it does now, under its name. */
    activity?: string;
    /** Its last words, or why it failed: Markdown, clamped when long. */
    report?: string;
    /** Titles of what it still has open in the background, when its report is not its final result. */
    open?: readonly string[];
    /** Opens its page or its chat: the card is pressable (the title is the button, and the card around it takes the press; the report's words are left to be selected). Without it the card is not pressable. */
    onOpen?: () => void;
}

/**
 * The card of other work in a stream, for a sub-agent and for a thread alike: a loader and the name shimmering while it works, with what it does now; once it has
 * stopped an icon for how it ended, the name and how it ended (`Fix login finished`), its report clamped under them, and what it still has open in the background.
 */
export function AgentCard({ name, outcome, icon, activity, report, open = [], onOpen }: AgentCardProps) {
    const running = outcome === undefined;
    const activityId = useId();
    const text = report?.trim() ?? '';
    const title = running ? <Shimmer duration={1}>{name}</Shimmer> : `${name} ${OUTCOME_WORDS[outcome]}`;
    const stillRunning = open.length > 0 ? `Still running: ${open.join(', ')}` : undefined;

    return (
        <StreamCard
            slot="agent-card"
            icon={icon ?? (running ? <ProgressLoader size={14} /> : <OutcomeMark outcome={outcome} />)}
            title={title}
            trailing={
                stillRunning !== undefined && (
                    <Text variant="sm" color="secondary" className={styles.open} title={stillRunning}>
                        {stillRunning}
                    </Text>
                )
            }
            outcome={outcome}
            onPress={onOpen}
            aria-describedby={activity ? activityId : undefined}
            busy={running}
        >
            {activity && (
                <Text id={activityId} variant="sm" color="secondary" truncate>
                    {activity}
                </Text>
            )}
            {text !== '' && (
                <div className={styles.report}>
                    {open.length > 0 && (
                        <Text variant="xs" color="secondary">
                            {m.desktop_not_final_result()}
                        </Text>
                    )}
                    <Clamp lines={REPORT_LINES} moreLabel={m.desktop_conversation_show_full_message()} align="full">
                        <Markdown text={text} allowRecap />
                    </Clamp>
                </div>
            )}
        </StreamCard>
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
 * A message another chat of the thread tree wrote (`clowdy thread tell`, or the first message of a thread or of a sub-agent from its parent): an agent wrote it, not the
 * person, so it is a card in the family of the agent cards and not a bubble, marked with the agent icon, as a sub-agent is in the list. The sender's name opens it; the words are Markdown as an agent's are, clamped when long.
 */
export function ThreadMessageCard({ chatId, title, text, turn }: ThreadMessageCardProps) {
    return (
        <StreamCard
            slot="thread-message"
            icon={<Robot2 />}
            title={
                <>
                    {m.desktop_message_from()} <ChatName chatId={chatId} title={title} />
                </>
            }
            turn={turn}
        >
            {text.trim() !== '' && (
                <Clamp lines={MESSAGE_LINES} moreLabel={m.desktop_conversation_show_full_message()} align="full">
                    <Markdown text={text} allowRecap />
                </Clamp>
            )}
        </StreamCard>
    );
}

/** One thread that stopped, as an agent's card: its name, how it ended, its last words. */
function NoticeCard({ notice }: { notice: ThreadNotice }) {
    const open = useOpenChat(notice.chatId);
    const title = useChatTitle(notice.chatId, notice.title);
    const engine = useChatEngine(notice.chatId);

    return (
        <AgentCard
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
