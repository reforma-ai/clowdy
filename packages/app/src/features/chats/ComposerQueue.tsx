import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { Pressable } from '@clowdy/components/Pressable';
import { Scrollable } from '@clowdy/components/Scrollable';
import { Show } from '@clowdy/components/Show';
import { SortableList } from '@clowdy/components/SortableList';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ArrowUp, Clip, Collapse, EditPen, Mcp, Message, Robot2, Trash } from '@clowdy/icons/14';
import { quoteDisplayLabel } from '@clowdy/protocol';
import { type RefObject, useEffect, useRef, useState } from 'react';

import { Unavailable } from '../../shared/Unavailable';
import { useOptionalProjectState, useProjectState, useRootStore } from '../../stores';
import { chipLabelFromPath } from '../../stream/markdown/chipPath';
import { OutcomeMark } from '../../stream/OutcomeMark';
import {
    CHAT_ID_MENTION,
    FILE_MENTION,
    INLINE_CODE_SPAN,
    type QuoteFenceState,
    resolveFileMention,
    scanQuotedFenceLine,
} from '../../stream/personMarkdown';
import {
    automationLine,
    autopilotLine,
    ciLine,
    eventLine,
    mcpAuthLine,
    workflowLine,
    worstOutcome,
} from '../../stream/threadMessages';
import { AgentMark } from '../agents/AgentMark';
import {
    ADJACENT_REFERENCE_RUN,
    ADJACENT_REFERENCE_RUN_SOURCE,
    ATTACHMENT_REFERENCE,
    COMMENT_REFERENCE,
    QUOTE_REFERENCE,
} from './attachmentReferences';
import styles from './ComposerQueue.module.css';
import { chatEngine, startedChatEngine } from './chatProvider';
import { perform } from './commands';

import type {
    Attachment,
    BrowserAnnotation,
    Chat,
    CiEndState,
    EngineId,
    MessageSource,
    QueuedMessage,
    QueuePause,
    QuoteReference,
    Run,
    ThreadNotice,
    ThreadOutcome,
    WorkflowEndState,
} from '@clowdy/protocol';

/** What a thread's row can come from: the daemon's own nudges (`autopilot`) are never queued. */
type ThreadSource = Exclude<MessageSource, { kind: 'autopilot' }>;

/** How a workflow that ended is marked in the queue, as the thread that stopped the same way. */
const WORKFLOW_OUTCOME: Record<WorkflowEndState, ThreadOutcome> = {
    succeeded: 'finished',
    failed: 'failed',
    cancelled: 'interrupted',
    interrupted: 'interrupted',
};

const CI_OUTCOME: Record<CiEndState, ThreadOutcome> = {
    passed: 'finished',
    failed: 'failed',
    cancelled: 'interrupted',
    missing: 'interrupted',
};

const filesLabel = (count: number) => m.common_file_count({ count });

const QUEUED_TOKEN = new RegExp(
    `${ADJACENT_REFERENCE_RUN_SOURCE}|${INLINE_CODE_SPAN}|${FILE_MENTION}|${CHAT_ID_MENTION}`,
    'g'
);

export interface QueuedLabelLookups {
    chatOfId?: (chatId: string) => Pick<Chat, 'id' | 'title'> | undefined;
    /** Whether the person here wrote it, whose own messages need no name. */
    isMe?: (userId: string) => boolean;
}

const chatTitle = (chat: Pick<Chat, 'title'> | undefined) => (chat?.title.trim() ? chat.title : undefined);

function resolveQueuedReference(
    token: string,
    attachments: readonly Attachment[],
    comments: readonly BrowserAnnotation[],
    quotes: readonly QuoteReference[],
    chatOfId?: QueuedLabelLookups['chatOfId']
): string | undefined {
    const commentMatch = COMMENT_REFERENCE.exec(token);

    if (commentMatch) {
        const index = comments.findIndex(comment => comment.id === commentMatch[1]);

        if (index < 0) return undefined;

        const text = comments[index]!.comment.trim().replace(/\s+/g, ' ');

        return text
            ? m.desktop_queue_comment_with_text({ number: index + 1, text })
            : m.desktop_queue_comment_number({ number: index + 1 });
    }

    const attachmentMatch = ATTACHMENT_REFERENCE.exec(token);

    if (attachmentMatch) {
        const file = attachments.find(candidate => candidate.id === attachmentMatch[1]);

        return file ? attachmentMatch[2]! : undefined;
    }

    const quoteMatch = QUOTE_REFERENCE.exec(token);

    if (quoteMatch) {
        const quote = quotes.find(candidate => candidate.id === quoteMatch[1]);

        return quote ? quoteDisplayLabel(quote) : undefined;
    }

    return chatTitle(chatOfId?.(token.trim()));
}

function normalizeQueuedLine(
    line: string,
    attachments: readonly Attachment[],
    comments: readonly BrowserAnnotation[],
    quotes: readonly QuoteReference[],
    chatOfId?: QueuedLabelLookups['chatOfId']
): string {
    return line.replace(
        QUEUED_TOKEN,
        (
            match,
            multiSpan: string | undefined,
            singleInner: string | undefined,
            quoted: string | undefined,
            bare: string | undefined,
            chatId: string | undefined
        ) => {
            if (multiSpan !== undefined) return match;

            if (singleInner !== undefined) {
                return resolveQueuedReference(singleInner, attachments, comments, quotes, chatOfId) ?? match;
            }

            if (match.startsWith('`')) {
                if (!ADJACENT_REFERENCE_RUN.test(match)) return match;

                const tokens = match.slice(1, -1).split('``');
                const resolved = tokens.map(token =>
                    resolveQueuedReference(token, attachments, comments, quotes, chatOfId)
                );

                if (resolved.every(label => label === undefined)) return match;

                return resolved.map((label, index) => label ?? `\`${tokens[index]}\``).join(' ');
            }

            if (chatId !== undefined) return chatTitle(chatOfId?.(chatId)) ?? match;

            const file = resolveFileMention(quoted, bare, { allowFolderPath: true });
            const label = file && chipLabelFromPath(file.path);

            return label ? `${label}${file.trailing}` : match;
        }
    );
}

function normalizeQueuedText(item: QueuedMessage, lookups: QueuedLabelLookups): string {
    const attachments = item.attachments ?? [];
    const comments = item.annotations ?? [];
    const quotes = item.quotes ?? [];
    let fence: QuoteFenceState | undefined;

    return item.text
        .trim()
        .split('\n')
        .map(line => {
            const scanned = scanQuotedFenceLine(line, fence);
            fence = scanned.fence;

            if (scanned.inside) return line;
            if (scanned.isFence) {
                fence = { marks: scanned.marks, quoteDepth: scanned.quoteDepth };

                return line;
            }

            return normalizeQueuedLine(line, attachments, comments, quotes, lookups.chatOfId);
        })
        .join('\n');
}

/**
 * What a row says of its message: the words, or the files when there are none. A message another thread wrote starts with that thread's title, so
 * the person can tell the senders apart, and one of another person with their name (a notice's summary names its threads already).
 */
export function queuedLabel(item: QueuedMessage, lookups: QueuedLabelLookups = {}): string {
    const count = item.attachments?.length ?? 0;
    const comments = item.annotations ?? [];
    const words =
        normalizeQueuedText(item, lookups) ||
        (comments.length
            ? m.desktop_queue_browser_comment_count({ count: comments.length })
            : count > 0
              ? filesLabel(count)
              : m.desktop_conversation_queued_message());

    if (item.from?.kind === 'workflow') return workflowLine(item.from);
    if (item.from?.kind === 'automation') return automationLine(item.from);
    if (item.from?.kind === 'ci') return ciLine(item.from);
    if (item.from?.kind === 'event') return eventLine(item.from);
    if (item.from?.kind === 'mcpAuth') return mcpAuthLine(item.from);
    if (item.from?.kind === 'autopilot') return autopilotLine(item.from);

    if (item.author && !lookups.isMe?.(item.author.userId)) return `${item.author.name}: ${words}`;

    return item.from?.kind === 'thread' || item.from?.kind === 'chat' ? `${item.from.title}: ${words}` : words;
}

const PAUSED: Record<QueuePause, string> = {
    get stopped() {
        return m.desktop_queue_paused_stopped();
    },
    get failed() {
        return m.desktop_queue_paused_failed();
    },
};

/** The order a drop made, held until the daemon publishes the chat again, so the list does not jump back meanwhile. */
interface DroppedOrder {
    /** The queue the order was made from; the next one replaces it. */
    base: readonly QueuedMessage[];
    items: QueuedMessage[];
}

export interface ComposerQueueProps {
    chat: Chat;
    /** The up arrow steers the current turn while busy and starts the next turn at rest. */
    busy: boolean;
    /** The orchestrator has not finished: a compact item cannot go yet. */
    running: boolean;
    /** Edit: the message has left the queue, and its words and files go back into the message box. */
    onEdit: (item: QueuedMessage) => void;
}

/**
 * The composer's queue shows one line per item, with a leading icon for attachments, thread messages or compaction.
 * The up arrow steers or sends an item, and a steer says `Steering…` until the agent takes it. The head shows
 * actions at rest, and the other rows show them on hover or focus. Dragging reorders items of the same kind.
 */
export function ComposerQueue({ chat, busy, running, onEdit }: ComposerQueueProps) {
    const root = useRootStore();
    const project = useOptionalProjectState();
    const [dropped, setDropped] = useState<DroppedOrder>();
    // Rows with an in-flight send read `Steering…` while the daemon responds.
    const [sending, setSending] = useState<ReadonlySet<string>>(() => new Set());
    const draggedRef = useRef(false);
    const queue = chat.queue;
    const items = dropped && dropped.base === queue ? dropped.items : (queue ?? []);

    if (items.length === 0) return null;

    const lookups: QueuedLabelLookups = {
        isMe: userId => project?.source?.personOf(userId).isMe === true,
        chatOfId: project?.chats ? chatId => project.chats.get(chatId) : undefined,
    };

    // Compaction can only start once the orchestrator finishes.
    const compactWaits = running
        ? chat.queuePaused
            ? m.desktop_conversation_send_it_once_the_agent_finishes()
            : m.desktop_conversation_runs_when_the_agent_finishes()
        : undefined;

    const reorder = async (next: QueuedMessage[], moved: QueuedMessage) => {
        const base = queue ?? [];

        setDropped({ base, items: next });

        // The daemon takes the place among the messages of the same kind.
        const index = next.filter(item => item.mode === moved.mode).findIndex(item => item.id === moved.id);
        const result = await perform(root, { type: 'chat.moveQueued', chatId: chat.id, itemId: moved.id, index });

        if (!result.ok) setDropped(current => (current?.base === base ? undefined : current));
    };

    const sendNow = async (item: QueuedMessage) => {
        setSending(current => new Set(current).add(item.id));
        await perform(root, { type: 'chat.sendQueued', chatId: chat.id, itemId: item.id });
        setSending(current => {
            const next = new Set(current);

            next.delete(item.id);

            return next;
        });
    };

    const edit = (item: QueuedMessage) => onEdit(item);

    const remove = (item: QueuedMessage) =>
        void perform(root, { type: 'chat.removeQueued', chatId: chat.id, itemId: item.id });

    const renderRow = (item: QueuedMessage, isFirst: boolean, isDragging: boolean) => {
        const steering = item.mode === 'steer' || sending.has(item.id);
        const label = queuedLabel(item, lookups);

        if (item.command === 'compact') {
            return (
                <CompactRow
                    label={label}
                    isFirst={isFirst}
                    sending={sending.has(item.id)}
                    waits={compactWaits}
                    onSendNow={() => void sendNow(item)}
                    onRemove={() => remove(item)}
                />
            );
        }

        if (item.from && item.from.kind !== 'autopilot') {
            return (
                <ThreadItemRow
                    from={item.from}
                    label={label}
                    isFirst={isFirst}
                    steering={steering}
                    busy={busy}
                    onSendNow={() => void sendNow(item)}
                    onRemove={() => remove(item)}
                />
            );
        }

        return (
            <QueuedRow
                item={item}
                label={label}
                isFirst={isFirst}
                isDragging={isDragging}
                steering={steering}
                busy={busy}
                draggedRef={draggedRef}
                onSendNow={() => void sendNow(item)}
                onEdit={() => void edit(item)}
                onRemove={() => remove(item)}
            />
        );
    };

    return (
        <Scrollable vertical edgeFade className={styles.queue}>
            <Show when={chat.queuePaused}>
                {pause => (
                    <Text role="status" variant="xs" color="secondary" className={styles.paused}>
                        {PAUSED[pause]}
                    </Text>
                )}
            </Show>

            <SortableList
                aria-label={m.desktop_conversation_queued_messages()}
                items={items}
                handle={false}
                gap="sm"
                className={styles.list}
                getKey={item => item.id}
                getTextValue={item => queuedLabel(item, lookups)}
                // Steers and next turns do not mix.
                canDrop={({ items: [moving], target }) =>
                    moving !== undefined && (!target || target.mode === moving.mode)
                }
                onChange={(next, { item }) => void reorder(next, item)}
            >
                {(item, { isFirst, isDragging }) => renderRow(item, isFirst, isDragging)}
            </SortableList>
        </Scrollable>
    );
}

function SendQueuedButton({
    steer = false,
    waits,
    sending,
    onPress,
}: {
    steer?: boolean;
    waits?: string;
    sending?: boolean;
    onPress: () => void;
}) {
    const label = steer ? m.desktop_conversation_steer() : m.desktop_conversation_send_now();

    return (
        <Unavailable label={label} hint={waits}>
            <Button
                iconOnly
                size="xs"
                variant="filling"
                color="secondary"
                aria-label={label}
                tooltip={waits ? undefined : label}
                isDisabled={waits !== undefined}
                isPending={sending}
                onPress={onPress}
            >
                <ArrowUp />
            </Button>
        </Unavailable>
    );
}

interface QueuedRowProps {
    item: QueuedMessage;
    label: string;
    isFirst: boolean;
    isDragging: boolean;
    /** The message waits for the agent's next step, or its send is in flight. */
    steering: boolean;
    busy: boolean;
    /** Set while a drag runs from this gesture, so the drop does not also open the message for editing. */
    draggedRef: RefObject<boolean>;
    onSendNow: () => void;
    onEdit: () => void;
    onRemove: () => void;
}

function QueuedRow({
    item,
    label,
    isFirst,
    isDragging,
    steering,
    busy,
    draggedRef,
    onSendNow,
    onEdit,
    onRemove,
}: QueuedRowProps) {
    const files = item.attachments?.length ?? 0;
    const hasText = item.text.trim() !== '';
    const hasComments = !!item.annotations?.length;

    useEffect(() => {
        if (isDragging) draggedRef.current = true;
    }, [isDragging, draggedRef]);

    return (
        <div className={styles.item} data-first={isFirst || undefined}>
            <Pressable
                onPress={() => {
                    if (!draggedRef.current) onEdit();
                }}
            >
                <div
                    role="button"
                    tabIndex={0}
                    aria-label={`Edit: ${label}`}
                    aria-description={hasText && files > 0 ? `${filesLabel(files)} attached` : undefined}
                    className={styles.preview}
                    onPointerDown={() => {
                        draggedRef.current = false;
                    }}
                >
                    {hasComments ? (
                        <Message className={styles.mark} aria-hidden />
                    ) : (
                        files > 0 && <Clip className={styles.mark} aria-hidden />
                    )}
                    {(hasText || hasComments) && <span className={styles.text}>{label}</span>}
                </div>
            </Pressable>

            <Show when={steering}>
                <span role="status" className={styles.status}>
                    {m.desktop_steering()}
                </span>
            </Show>

            <Box direction="row" className={styles.actions}>
                {!steering && <SendQueuedButton steer={busy} onPress={onSendNow} />}
                <Button
                    iconOnly
                    size="xs"
                    variant="filling"
                    color="secondary"
                    aria-label={m.desktop_conversation_edit()}
                    tooltip={m.desktop_conversation_edit()}
                    onPress={onEdit}
                >
                    <EditPen />
                </Button>
                <Button
                    iconOnly
                    size="xs"
                    variant="filling"
                    color="secondary"
                    aria-label={m.desktop_conversation_remove()}
                    tooltip={m.desktop_conversation_remove()}
                    onPress={onRemove}
                >
                    <Trash />
                </Button>
            </Box>
        </div>
    );
}

interface ThreadItemRowProps {
    from: ThreadSource;
    label: string;
    isFirst: boolean;
    /** It waits for the agent's next step, or its send is in flight. */
    steering: boolean;
    busy: boolean;
    onSendNow: () => void;
    onRemove: () => void;
}

/**
 * An item a thread sent while the orchestrator worked: threads that stopped (its one-line summary, `Thread "Fix login" finished`) or a thread's message.
 * The mark and the line, with the up arrow and Remove.
 */
function ThreadItemRow({ from, label, isFirst, steering, busy, onSendNow, onRemove }: ThreadItemRowProps) {
    return (
        <div className={styles.item} data-first={isFirst || undefined} data-thread>
            <div className={styles.preview} data-command>
                <span className={styles.mark} aria-hidden>
                    <ThreadRowMark from={from} />
                </span>
                <span className={styles.text}>{label}</span>
            </div>

            <Show when={steering}>
                <span role="status" className={styles.status}>
                    {m.desktop_steering()}
                </span>
            </Show>

            <Box direction="row" className={styles.actions}>
                {!steering && <SendQueuedButton steer={busy} onPress={onSendNow} />}
                <Button
                    iconOnly
                    size="xs"
                    variant="filling"
                    color="secondary"
                    aria-label={m.desktop_conversation_remove()}
                    tooltip={m.desktop_conversation_remove()}
                    onPress={onRemove}
                >
                    <Trash />
                </Button>
            </Box>
        </div>
    );
}

/**
 * The started provider shared by every thread in a notice, or none when the threads ran on different providers or a chat is unstarted or no longer in the project.
 */
function noticeEngine(
    chats: { get(id: string): Chat | undefined },
    runs: { get(id: string): Run | undefined },
    threads: readonly ThreadNotice[]
): EngineId | undefined {
    if (threads.length === 0) return undefined;

    const first = startedChatEngine(chats, runs, threads[0]!.chatId);

    if (first === undefined) return undefined;

    return threads.every(thread => startedChatEngine(chats, runs, thread.chatId) === first) ? first : undefined;
}

/**
 * The mark that opens a thread's row, the same as on its card in the stream: the provider of the thread (or shared provider of the threads) that stopped,
 * falling back to the worst outcome when unknown or mixed; the outcome of a workflow that ended; or the agent of the chat that wrote the message.
 */
function ThreadRowMark({ from }: { from: ThreadSource }) {
    const project = useProjectState();

    if (from.kind === 'threadNotice') {
        const engine = noticeEngine(project.chats, project.runs, from.threads);

        return engine !== undefined ? (
            <AgentMark engine={engine} />
        ) : (
            <OutcomeMark outcome={worstOutcome(from.threads)} />
        );
    }

    if (from.kind === 'workflow') return <OutcomeMark outcome={WORKFLOW_OUTCOME[from.state]} />;
    if (from.kind === 'automation' || from.kind === 'event') return <Robot2 />;
    if (from.kind === 'ci') {
        const isPlainMerge = from.merged && from.state === 'missing';

        return <OutcomeMark outcome={isPlainMerge ? 'finished' : CI_OUTCOME[from.state]} />;
    }
    if (from.kind === 'mcpAuth') return <Mcp className={styles.mark} aria-hidden />;

    return <AgentMark engine={chatEngine(project.chats, project.runs, from.chatId)} />;
}

interface CompactRowProps {
    label: string;
    isFirst: boolean;
    /** Its Send now is with the daemon. */
    sending: boolean;
    /** Why Send now is off while the orchestrator has not finished: when the item will go. None once it can go now. */
    waits: string | undefined;
    onSendNow: () => void;
    onRemove: () => void;
}

/** A compact item: what it does, Send now once the orchestrator has finished (it cannot steer a turn), and Remove; there are no words to edit. */
function CompactRow({ label, isFirst, sending, waits, onSendNow, onRemove }: CompactRowProps) {
    return (
        <div className={styles.item} data-first={isFirst || undefined}>
            <div className={styles.preview} data-command>
                <Collapse className={styles.mark} aria-hidden />
                <span className={styles.text}>{label}</span>
            </div>

            <Box direction="row" className={styles.actions}>
                <SendQueuedButton waits={waits} sending={sending} onPress={onSendNow} />
                <Button
                    iconOnly
                    size="xs"
                    variant="filling"
                    color="secondary"
                    aria-label={m.desktop_conversation_remove()}
                    tooltip={m.desktop_conversation_remove()}
                    onPress={onRemove}
                >
                    <Trash />
                </Button>
            </Box>
        </div>
    );
}
