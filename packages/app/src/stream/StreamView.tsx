import { Alert, AlertAction, AlertDescription } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { ContentColumn } from '@clowdy/components/ContentColumn';
import { useStickToBottom } from '@clowdy/components/hooks';
import { LightboxHost, type LightboxImage } from '@clowdy/components/Lightbox';
import { Marker, MarkerContent } from '@clowdy/components/Marker';
import { Show } from '@clowdy/components/Show';
import { getLocale } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import { ArrowDown } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import {
    Fragment,
    useCallback,
    useEffect,
    useImperativeHandle,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
} from 'react';

import { useOptionalPlaceTransport } from '../daemon/usePlaceTransport';
import { AutomationCard } from '../features/automations/AutomationCard';
import { canDownloadRemoteFile, downloadImageBlob, loadShownImage } from '../features/files/downloadFile';
import { useOptionalProjectState } from '../stores/hooks';
import { RevokeBlobUrlContext } from './blobUrlRetention';
import { COMPACT_TOOL } from './compaction';
import { ForkDivider, type ForkOrigin } from './ForkDivider';
import { IdleNotice } from './IdleNotice';
import { openQuestion } from './questionParts';
import { SelectionReply } from './SelectionReply';
import { SharedImages } from './SharedImages';
import { ImageAttachmentsContext, NO_LINKS, type StreamLinks, StreamLinksContext } from './StreamLinks';
import { StreamRow, type StreamRowContext, WorkedRow } from './StreamRow';
import styles from './StreamView.module.css';
import {
    captureScrollPosition,
    captureVisibleScrollPosition,
    LATEST_THRESHOLD,
    restoreScrollPosition,
    type ScrollMemory,
} from './scrollPosition';
import { ToolGroup } from './ToolGroup';
import { TurnRail } from './TurnRail';
import { classifyTool } from './toolView';
import { scrollStreamToTurn, turnMarks } from './turnMarks';
import { forkPointId, hasMessageActions, type StreamBlock, streamBlocks } from './turns';
import { ViewedImages } from './ViewedImages';
import { WorkingLine } from './WorkingLine';
import { isWorkspaceSetup } from './workspaceSetup';

import type { ApprovalDecision, StreamItem } from '@clowdy/protocol';
import type { CSSProperties, ReactNode, Ref, UIEvent } from 'react';
import type { MessageActionsConfig, ReplyMessage } from './MessageActions';

const OLDER_HISTORY_THRESHOLD = 160;
const SCROLL_INPUT_TIMEOUT = 250;

/**
 * What `StreamView` is given for the row under a message: `MessageActionsConfig`, except that a reply names who wrote the message and a fork and an edit are told
 * by the item they are made at.
 */
export interface StreamMessageActions
    extends Omit<
        MessageActionsConfig,
        'show' | 'onReply' | 'onSideChat' | 'onFork' | 'forkState' | 'onHandoff' | 'onEdit'
    > {
    /** Reply to a whole message, from its row or by swiping it: called with who wrote it and its source Markdown. */
    onReply?: (message: ReplyMessage) => void;
    /** Quote the words selected inside one message (the floating Reply button of `SelectionReply`): called with them as they are drawn. Not drawn without it. */
    onQuote?: (text: string) => void;
    onSideChat?: (itemId: string, text: string) => void;
    /** Fork the chat at an answer (the id of its item): drawn under an answer that the daemon marked `canFork`. */
    onFork?: (itemId: string) => void;
    /**
     * The agent the chat runs on (its id). Under a final answer the daemon did not mark `canFork` (the agent has no `session/fork`, or the answer holds no rewind point), clicking the
     * action directly opens a hand-off draft to this agent (`onHandoff`) without showing a choice menu. Without it such answers have no branch action.
     */
    ownAgent?: string;
    /** The answer a fork is being made at: its button spins and the others of the stream wait. */
    forkingId?: string;
    /** Open an unsent handoff draft through the answer identified by its item id. */
    onHandoff?: (itemId: string) => void;
    /** Edit a message of the person's (the id of its item): drawn under one that the daemon marked `canEdit`, and under none while a message is being edited (`StreamView` `editing`). */
    onEdit?: (itemId: string) => void;
    /** The agent is working: Edit is not drawn at all, since the chat can be rewritten only at rest. */
    editBusy?: boolean;
}

/** A message of the person's that is being edited in place: its bubble is replaced by the `Editing message` frame around the message box of the edit. */
export interface StreamEditing {
    /** The stream item that is edited. A stream that does not have it draws nothing for the edit. */
    itemId: string;
    /** The message box of the edit, which the stream draws in the frame. The caller makes it: it knows the draft, the files and what Enter sends. */
    editor: ReactNode;
    /** The X of the frame. */
    onCancel: () => void;
}

/** An explicit request to follow new messages, for example when the person sends one. */
export interface StreamViewHandle {
    followLatest: () => void;
    scrollToLastPrompt: () => void;
}

export interface StreamViewProps {
    ref?: Ref<StreamViewHandle>;
    items: StreamItem[];
    history?: { loading: boolean; error?: string; load: () => Promise<void> };
    /** Reveal a referenced message after the stream and any collapsed work have mounted. */
    revealMessage?: string;
    onMessageRevealed?: (found: boolean) => void;
    /** Reports whether the person's latest prompt has scrolled above the top of the stream. */
    onCanJumpToLastPromptChange?: (canJump: boolean) => void;
    /** Live user messages which should animate once when shown. */
    entranceIds?: readonly string[];
    onEntrancesShown?: (ids: readonly string[]) => void;
    /** Reading position for a chat that may be unmounted while the person reads another. */
    scrollMemory?: ScrollMemory;
    /** Height in pixels occupied by a composer overlaid on the bottom of the stream. */
    composerInset?: number;
    /** Distance from the stream's bottom to the top of the message box, excluding the banners above it. */
    composerSurfaceInset?: number;
    /** An open question occupies the end of the stream. */
    questionOpen?: boolean;
    /** The run is going, or waits for the person: its latest turn stays open. Once it is over, that turn folds its work too. */
    active?: boolean;
    /**
     * The run is going: ends the stream with a live line. A string replaces the default "Working…", and says the run waits for something else (a free slot, background
     * work) instead of working. With `true`, the live line can preview a running tool in the last group or a command still running after the agent wrote.
     */
    working?: boolean | string;
    /** Hide generic working feedback when a live checklist is visible. Running commands can still be previewed. */
    showWorkingPlaceholder?: boolean;
    /** A usage limit that will resume: shown in the conversation until the run continues. */
    waitingNotice?: string;
    waitingUntil?: number;
    /** The person answered a `question` item, with the files that go with the answer when it has any. */
    onAnswer?: StreamRowContext['onAnswer'];
    /** The person answered a multi-question `question` item, keyed by sub-question id. */
    onAnswerQuestions?: StreamRowContext['onAnswerQuestions'];
    /** The person decided an `approval` item that is `open`. A card is read-only without it, and so is one that is not open. */
    onDecide?: (approvalId: string, decision: ApprovalDecision) => void | Promise<void>;
    /** Starts desktop browser OAuth for a pending `mcp_auth` card against the chat's daemon transport. */
    onMcpSignIn?: StreamRowContext['onMcpSignIn'];
    /** Shown while there are no items. */
    emptyState?: ReactNode;
    /** Rendered right after the stream blocks (before any idle or waiting notice); hidden while an open question owns the bottom of the stream. */
    afterBlocks?: ReactNode;
    /** Rendered right after an item, in the stream's own flow. */
    /** What the text may point at in the app: a task key becomes a chip that opens the task. */
    links?: StreamLinks;
    /** A button at the end of an error, for what fixes it: a chat whose context overflowed offers Compact on its failure. */
    errorAction?: (item: StreamItem) => ReactNode;
    /** The buttons of a worktree setup that failed, in its card. */
    setupActions?: (item: StreamItem) => ReactNode;
    /**
     * Draws a row of actions and the time under the person's own messages and under the answer of each turn that is over, shown on the pointer
     * or the focus and always under the last one. Off for a page that only reads a run. Copy comes with the row; the other actions are drawn
     * when their handler is here: `onReply` adds Reply (and, with `swipeToReply`, the swipe that does the same), `onQuote` gives a selection inside one
     * message a Reply button (`SelectionReply`), `onFork` adds Fork to an answer that carries `canFork`, and `onEdit` adds Edit to a message of the
     * person's that carries `canEdit`.
     */
    messageActions?: StreamMessageActions;
    /** A message is being edited in place: the frame stands where its bubble was, and no other message offers Edit meanwhile. The rest of the stream stays as it is. */
    editing?: StreamEditing;
    /** The chat is a fork: draws the divider where the history it inherited ends, which stays for the life of the chat. Off for a page that only reads a run. */
    forkedFrom?: ForkOrigin;
    /**
     * Ends the stream of a chat at rest with a line that says how long it has been idle and that the agent's prompt cache has likely expired (`IdleNotice`), once its last item is older than this
     * many milliseconds: how long the agent's provider keeps the cache. Left out, the line is not drawn: a page that only reads a run, a sub-agent, an agent whose provider says nothing.
     */
    idleNoticeAfter?: number;
}

/** Find a running command the agent has written past in this turn. Interrupted tools in history stay out of the live line. */
function commandBeforeReply(items: readonly StreamItem[]) {
    let sawReply = false;

    for (let index = items.length - 1; index >= 0; index--) {
        const { body } = items[index];
        if (body.kind === 'user') return undefined;
        if (body.kind === 'assistant') sawReply = true;
        if (
            sawReply &&
            body.kind === 'tool' &&
            body.state === 'running' &&
            classifyTool(body.name, body.input).activity === 'command'
        )
            return body;
    }
}

/**
 * A run's stream: the person's messages, the agent's, tool calls, notes, questions, requests for permission and errors, and the cards of other threads (a message from one,
 * threads that stopped), kept scrolled to the end
 * while it is there. A turn that is over shows what was asked and the answer, and the work between them under one
 * "Worked for" line.
 */
export const StreamView = observer(function StreamView({
    items,
    history,
    entranceIds,
    onEntrancesShown,
    scrollMemory,
    composerInset = 0,
    composerSurfaceInset = composerInset,
    questionOpen = false,
    active = false,
    working,
    showWorkingPlaceholder = true,
    waitingNotice,
    waitingUntil,
    onAnswer,
    onAnswerQuestions,
    onDecide,
    onMcpSignIn,
    emptyState,
    links = NO_LINKS,
    errorAction,
    setupActions,
    afterBlocks,
    messageActions,
    editing,
    forkedFrom,
    idleNoticeAfter,
    revealMessage,
    onMessageRevealed,
    onCanJumpToLastPromptChange,
    ref,
}: StreamViewProps) {
    const scroller = useRef<HTMLDivElement>(null);
    const lastScrollTop = useRef(0);
    const scrollInputUntil = useRef(0);
    const inset = Number.isFinite(composerInset) ? Math.max(0, composerInset) : 0;
    const surfaceInset = Number.isFinite(composerSurfaceInset)
        ? Math.min(inset, Math.max(0, composerSurfaceInset))
        : inset;
    const surfaceInsetRef = useRef(surfaceInset);
    surfaceInsetRef.current = surfaceInset;
    const [initialPosition] = useState(() => scrollMemory?.read());
    const readingPosition = useRef(initialPosition);
    const readingPositionRecorded = useRef(false);
    useEffect(() => {
        const scroll = scroller.current;
        if (!scroll || !scrollMemory) return;
        const remember = () => {
            readingPosition.current = captureScrollPosition(scroll, surfaceInsetRef.current);
            readingPositionRecorded.current = true;
        };
        scroll.addEventListener('scroll', remember, { passive: true });
        return () => scroll.removeEventListener('scroll', remember);
    }, [scrollMemory]);
    const openQuestionId = openQuestion(items)?.questionId;
    const hasOpenQuestion = Boolean(
        questionOpen || (openQuestionId !== undefined && (onAnswer !== undefined || onAnswerQuestions !== undefined))
    );
    useEffect(() => {
        if (!entranceIds?.length) return;
        const visible = entranceIds.filter(id => id !== editing?.itemId && items.some(item => item.id === id));
        if (visible.length) onEntrancesShown?.(visible);
    }, [entranceIds, onEntrancesShown, editing?.itemId, items]);
    const {
        scrollRef: stickScrollRef,
        contentRef,
        isAtBottom,
        scrollToBottom,
        stopScroll,
    } = useStickToBottom({
        enabled: !hasOpenQuestion,
        initial: initialPosition || hasOpenQuestion ? false : 'instant',
        threshold: LATEST_THRESHOLD,
    });
    const wasFollowingRef = useRef(!initialPosition);
    const anchoredQuestionRef = useRef<string | undefined>(initialPosition ? openQuestionId : undefined);
    const prevOpenQuestionRef = useRef(hasOpenQuestion);

    if (!hasOpenQuestion) {
        wasFollowingRef.current = isAtBottom;
    }

    useLayoutEffect(() => {
        const wasOpen = prevOpenQuestionRef.current;
        prevOpenQuestionRef.current = hasOpenQuestion;

        if (wasOpen && !hasOpenQuestion) {
            anchoredQuestionRef.current = undefined;
            scrollToBottom({ animation: 'smooth' });
            return;
        }

        if (!hasOpenQuestion || !openQuestionId || anchoredQuestionRef.current === openQuestionId) return;
        anchoredQuestionRef.current = openQuestionId;

        if (!wasFollowingRef.current) return;
        stopScroll();
    }, [hasOpenQuestion, openQuestionId, scrollToBottom, stopScroll]);

    useEffect(() => {
        if (!hasOpenQuestion || !openQuestionId || !wasFollowingRef.current) return;
        const scroll = scroller.current;
        if (!scroll) return;

        let cancelled = false;
        let frame = 0;
        let settleTimer = 0;
        const cancelOnUserGesture = () => {
            cancelled = true;
            cancelAnimationFrame(frame);
            clearTimeout(settleTimer);
        };

        const alignFirstQuestion = () => {
            frame = 0;
            if (cancelled) return;
            const target = scroll.querySelector<HTMLElement>(`[data-open-question="${CSS.escape(openQuestionId)}"]`);
            if (!target || !target.getClientRects().length) return;
            const scrollRect = scroll.getBoundingClientRect();
            const targetRect = target.getBoundingClientRect();
            const topClearance = Number.parseFloat(getComputedStyle(scroll).fontSize) * 1.5 || 24;
            const desiredTop = scroll.scrollTop + targetRect.top - scrollRect.top - topClearance;
            const maxTop = Math.max(0, scroll.scrollHeight - scroll.clientHeight);
            scroll.scrollTop = Math.max(0, Math.min(desiredTop, maxTop));
        };

        const schedule = () => {
            if (!cancelled) frame ||= requestAnimationFrame(alignFirstQuestion);
        };

        const observer = new ResizeObserver(schedule);
        observer.observe(scroll);
        if (scroll.firstElementChild) observer.observe(scroll.firstElementChild);
        scroll.addEventListener('wheel', cancelOnUserGesture, { passive: true, once: true });
        scroll.addEventListener('touchstart', cancelOnUserGesture, { passive: true, once: true });
        scroll.addEventListener('pointerdown', cancelOnUserGesture, { passive: true, once: true });

        alignFirstQuestion();
        schedule();
        // Stop re-aligning once initial layout/editor mount settles so user or field-focus scrolls stay free.
        settleTimer = window.setTimeout(() => {
            observer.disconnect();
        }, 300);

        return () => {
            cancelled = true;
            cancelAnimationFrame(frame);
            clearTimeout(settleTimer);
            observer.disconnect();
            scroll.removeEventListener('wheel', cancelOnUserGesture);
            scroll.removeEventListener('touchstart', cancelOnUserGesture);
            scroll.removeEventListener('pointerdown', cancelOnUserGesture);
        };
    }, [hasOpenQuestion, openQuestionId]);
    const latestPromptId = useMemo(
        () => items.findLast(item => item.body.kind === 'user' && !item.body.from)?.id,
        [items]
    );
    const lastCanJumpRef = useRef(false);
    const onCanJumpChangeRef = useRef(onCanJumpToLastPromptChange);
    onCanJumpChangeRef.current = onCanJumpToLastPromptChange;

    const reportCanJump = useCallback((next: boolean) => {
        if (lastCanJumpRef.current === next) return;
        lastCanJumpRef.current = next;
        onCanJumpChangeRef.current?.(next);
    }, []);

    useEffect(() => () => reportCanJump(false), [reportCanJump]);

    const scrollToLastPrompt = useCallback(() => {
        const scroll = scroller.current;
        if (!scroll || !latestPromptId) return;
        scrollInputUntil.current = 0;
        stopScroll();
        scrollStreamToTurn(scroll, latestPromptId);
    }, [latestPromptId, stopScroll]);

    useImperativeHandle(
        ref,
        () => ({
            followLatest: () => scrollToBottom({ animation: 'instant' }),
            scrollToLastPrompt,
        }),
        [scrollToBottom, scrollToLastPrompt]
    );
    const scrollRef = useCallback(
        (node: HTMLDivElement | null) => {
            const previous = scroller.current;

            if (previous && !node && previous.clientHeight > 0) {
                // React may already have removed code/text descendants when the container ref detaches.
                // Use the last intact layout rather than measuring that partially dismantled conversation.
                scrollMemory?.write(
                    readingPositionRecorded.current
                        ? readingPosition.current
                        : captureScrollPosition(previous, surfaceInsetRef.current)
                );
            }
            if (node && initialPosition) restoreScrollPosition(node, initialPosition);
            scroller.current = node;
            stickScrollRef(node);
            lastScrollTop.current = node?.scrollTop ?? 0;
        },
        [initialPosition, scrollMemory, stickScrollRef]
    );
    useLayoutEffect(() => {
        const scroll = scroller.current;
        if (!scroll || !initialPosition) return;
        let cancelled = false;
        let timer: number | undefined;
        let left: { top: number; height: number; view: number } | undefined;
        const cancel = () => {
            cancelled = true;
            observer.disconnect();
            window.clearTimeout(timer);
        };
        const align = () => {
            if (cancelled) return;
            restoreScrollPosition(scroll, initialPosition);
            lastScrollTop.current = scroll.scrollTop;
            left = { top: scroll.scrollTop, height: scroll.scrollHeight, view: scroll.clientHeight };
        };
        // A jump (to a prompt, a search result, the latest message) moves the conversation while its size stays. A move that comes with another size is the browser's, which keeps
        // what is on the screen in place as the content above it grows.
        const jumped = () => {
            if (!left || scroll.scrollHeight !== left.height || scroll.clientHeight !== left.view) return;
            if (Math.abs(scroll.scrollTop - left.top) > 1) cancel();
        };
        const observer = new ResizeObserver(align);
        // Lazy syntax highlighting can change earlier code heights after the container ref first restores its anchor.
        // Keep that anchor through initial layout, and hand control back immediately on any user gesture.
        observer.observe(scroll);
        if (scroll.firstElementChild) observer.observe(scroll.firstElementChild);
        scroll.addEventListener('wheel', cancel, { passive: true });
        scroll.addEventListener('touchstart', cancel, { passive: true });
        scroll.addEventListener('pointerdown', cancel, { passive: true });
        window.addEventListener('keydown', cancel);
        scroll.addEventListener('scroll', jumped, { passive: true });
        align();
        timer = window.setTimeout(cancel, 300);
        return () => {
            cancel();
            scroll.removeEventListener('wheel', cancel);
            scroll.removeEventListener('touchstart', cancel);
            scroll.removeEventListener('pointerdown', cancel);
            window.removeEventListener('keydown', cancel);
            scroll.removeEventListener('scroll', jumped);
        };
    }, [initialPosition]);
    const olderPosition = useRef<ReturnType<typeof captureScrollPosition>>(undefined);
    useLayoutEffect(() => {
        if (!history?.loading && olderPosition.current && scroller.current) {
            restoreScrollPosition(scroller.current, olderPosition.current);
            lastScrollTop.current = scroller.current.scrollTop;
            olderPosition.current = undefined;
        }
    }, [items, history?.loading]);

    const loadOlderHistory = () => {
        const scroll = scroller.current;
        if (!history || history.loading || !scroll) return;
        olderPosition.current = captureVisibleScrollPosition(scroll, surfaceInsetRef.current);
        void history.load();
    };
    const noteScrollInput = () => {
        scrollInputUntil.current = performance.now() + SCROLL_INPUT_TIMEOUT;
    };
    const onScroll = (event: UIEvent<HTMLDivElement>) => {
        const scroll = event.currentTarget;
        const top = Math.max(0, scroll.scrollTop);
        const moved = top !== lastScrollTop.current;
        const movedUp = top < lastScrollTop.current;
        lastScrollTop.current = top;
        const fromInput = performance.now() < scrollInputUntil.current;
        // Touch and trackpad momentum can keep scrolling after the input events end.
        if (fromInput) noteScrollInput();

        if (history?.loading && moved) {
            // Keep the position the reader reached while the older page was in flight.
            olderPosition.current = movedUp
                ? captureVisibleScrollPosition(scroll, surfaceInsetRef.current)
                : captureScrollPosition(scroll, surfaceInsetRef.current);
        } else if (
            history &&
            !history.error &&
            fromInput &&
            movedUp &&
            top <= OLDER_HISTORY_THRESHOLD &&
            // A resize can clamp the offset to a new bottom, which also looks like upward movement.
            top < scroll.scrollHeight - scroll.clientHeight
        ) {
            loadOlderHistory();
        }
    };

    const project = useOptionalProjectState();
    const nextChildCalls = new Set<string>();
    for (const run of project?.runs.values() ?? []) {
        if (run.parentRunId && run.parentToolCallId) nextChildCalls.add(`${run.parentRunId}:${run.parentToolCallId}`);
    }
    const childCallsRef = useRef<ReadonlySet<string>>(nextChildCalls);
    if (
        childCallsRef.current.size !== nextChildCalls.size ||
        [...nextChildCalls].some(key => !childCallsRef.current.has(key))
    )
        childCallsRef.current = nextChildCalls;
    const childCalls = childCallsRef.current;
    const marks = useMemo(() => turnMarks(items), [items]);
    const turnIds = useMemo(() => new Set(marks.map(mark => mark.id)), [marks]);
    const blocks = useMemo(() => streamBlocks(items, active, childCalls), [items, active, childCalls]);
    const trackPromptJump = onCanJumpToLastPromptChange !== undefined;

    useEffect(() => {
        const scroll = scroller.current;
        if (!trackPromptJump || !scroll || !latestPromptId) {
            reportCanJump(false);
            return;
        }

        const read = () => {
            const message = scroll.querySelector<HTMLElement>(`[data-turn="${CSS.escape(latestPromptId)}"]`);
            if (!message) {
                reportCanJump(false);
                return;
            }
            const scrollRect = scroll.getBoundingClientRect();
            const messageRect = message.getBoundingClientRect();
            if (scrollRect.height === 0 && messageRect.height === 0) {
                reportCanJump(false);
                return;
            }
            reportCanJump(messageRect.top < scrollRect.top);
        };

        read();
        scroll.addEventListener('scroll', read, { passive: true });
        const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(read);
        observer?.observe(scroll);
        if (scroll.firstElementChild) observer?.observe(scroll.firstElementChild);

        return () => {
            scroll.removeEventListener('scroll', read);
            observer?.disconnect();
        };
    }, [latestPromptId, editing?.itemId, trackPromptJump, reportCanJump]);
    useEffect(() => {
        if (!revealMessage) return;
        const scroll = scroller.current;
        if (!scroll) return;
        if (!items.some(item => item.id === revealMessage)) {
            onMessageRevealed?.(false);
            return;
        }

        let frame = 0;
        let resolved = false;
        const find = () => {
            frame = 0;
            const message = scroll.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(revealMessage)}"]`);
            if (!message || !message.getClientRects().length || resolved) return;
            resolved = true;
            scrollInputUntil.current = 0;
            const top = scroll.scrollTop + message.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
            scroll.scrollTo({ top, behavior: 'smooth' });
            onMessageRevealed?.(true);
        };
        const schedule = () => {
            frame ||= requestAnimationFrame(find);
        };
        const changes = new MutationObserver(schedule);
        const sizes = new ResizeObserver(schedule);
        changes.observe(scroll, { childList: true, subtree: true, attributes: true });
        sizes.observe(scroll);
        schedule();
        return () => {
            cancelAnimationFrame(frame);
            changes.disconnect();
            sizes.disconnect();
        };
    }, [items, revealMessage, onMessageRevealed]);
    const imageAttachments = useMemo(
        () =>
            items.flatMap(({ body }) => {
                if (body.kind === 'question')
                    return [
                        ...(body.attachments ?? []),
                        ...Object.values(body.answers ?? {}).flatMap(entry => entry.note?.attachments ?? []),
                        ...(body.note?.attachments ?? []),
                    ];
                return body.kind === 'user' ? (body.attachments ?? []) : [];
            }),
        [items]
    );
    const lastWithActions = messageActions ? blocks.findLast(hasMessageActions)?.item.id : undefined;
    const forkPoint = forkedFrom && forkPointId(items, forkedFrom.atSeq);
    const lastItem = items.at(-1);
    const last = lastItem?.body;
    const lastBlock = blocks.findLast(block => block.kind !== 'automation');
    const endsWithCompaction = last?.kind === 'tool' && last.name === COMPACT_TOOL && last.state === 'done';
    const compacting = last?.kind === 'tool' && last.name === COMPACT_TOOL && last.state === 'running';
    const command = active && working === true && !compacting ? commandBeforeReply(items) : undefined;
    const liveToolGroup =
        working === true &&
        lastBlock?.kind === 'tools' &&
        (!command || lastBlock.items.some(({ body }) => body.kind === 'tool' && body.state === 'running'))
            ? lastBlock
            : undefined;
    // A message with text or a thought that is still arriving carries its own marker, and so does a compaction that runs (Reforma hides its pending line the same way).
    const live =
        compacting ||
        // The setup card has its own.
        (last !== undefined && isWorkspaceSetup(last) && last.state === 'running') ||
        (last?.kind === 'reasoning' && !last.done) ||
        (last?.kind === 'assistant' && !last.done && last.text.trim() !== '');
    const showWorking = !liveToolGroup && (Boolean(command) || (showWorkingPlaceholder && Boolean(working) && !live));

    // A frame closed with the focus in it (Escape, the X) hands the focus back to its message's Edit button.
    const editedId = editing?.itemId;
    const framed = useRef<string>(undefined);

    useEffect(() => {
        const was = framed.current;

        framed.current = editedId;

        if (editedId !== undefined) return;

        // A focus that is somewhere else (the box at the bottom, typed in while a message went) is not taken back.
        const document = scroller.current?.ownerDocument;
        if (was === undefined || (document?.activeElement && document.activeElement !== document.body)) return;

        [...(scroller.current?.querySelectorAll<HTMLElement>('[data-turn]') ?? [])]
            .find(row => row.dataset.turn === was)
            ?.querySelector<HTMLElement>('[data-edit-message]')
            ?.focus();
    }, [editedId]);

    // Kept while the page's handlers and state stay, so only the row whose item changed draws again on a streamed chunk.
    const rowContext = useMemo(
        (): StreamRowContext => ({
            messageActions,
            editing,
            onAnswer,
            onAnswerQuestions,
            onDecide,
            onMcpSignIn,
            errorAction,
            setupActions,
            active,
            childCalls,
        }),
        [
            messageActions,
            editing,
            onAnswer,
            onAnswerQuestions,
            onDecide,
            onMcpSignIn,
            errorAction,
            setupActions,
            active,
            childCalls,
        ]
    );

    const divider = forkedFrom && <ForkDivider title={forkedFrom.title} onOpen={forkedFrom.onOpen} />;
    const retainedUrlsRef = useRef(new Set<string>());
    const pendingRevokeRef = useRef(new Set<string>());
    const unmountedRef = useRef(false);

    useEffect(() => {
        unmountedRef.current = false;
        return () => {
            unmountedRef.current = true;
            retainedUrlsRef.current.clear();
            for (const url of pendingRevokeRef.current) URL.revokeObjectURL(url);
            pendingRevokeRef.current.clear();
        };
    }, []);

    const revokeBlobUrl = useCallback((url: string) => {
        if (!unmountedRef.current && retainedUrlsRef.current.has(url)) {
            pendingRevokeRef.current.add(url);
            return;
        }
        URL.revokeObjectURL(url);
    }, []);

    const onOpenImagesChange = useCallback((srcs: readonly string[]) => {
        const retained = new Set(srcs);
        retainedUrlsRef.current = retained;
        for (const url of pendingRevokeRef.current) {
            if (!retained.has(url)) {
                pendingRevokeRef.current.delete(url);
                URL.revokeObjectURL(url);
            }
        }
    }, []);

    /** The divider of a fork goes after the block that holds its fork point: the answer itself, or the fold the point is inside. */
    const endsHistory = (block: StreamBlock) =>
        forkPoint !== undefined &&
        (block.kind === 'item'
            ? block.item.id === forkPoint
            : block.kind !== 'automation' && block.items.some(item => item.id === forkPoint));

    const transport = useOptionalPlaceTransport();
    const canDownloadImages = canDownloadRemoteFile(transport);
    const onDownloadLightboxImage = useCallback((image: LightboxImage) => {
        if (!image.src) return;
        const src = image.src;
        void downloadImageBlob(image.label ?? image.alt, () => loadShownImage(src));
    }, []);

    return (
        <StreamLinksContext value={links}>
            <ImageAttachmentsContext value={imageAttachments}>
                <RevokeBlobUrlContext value={revokeBlobUrl}>
                    <LightboxHost
                        onOpenImagesChange={onOpenImagesChange}
                        onDownload={canDownloadImages ? onDownloadLightboxImage : undefined}
                    >
                        <div
                            className={styles.root}
                            data-composer-overlay={inset > 0 || undefined}
                            data-question-open={questionOpen || undefined}
                            style={
                                {
                                    '--composer-inset': `${inset}px`,
                                    '--composer-surface-inset': `${surfaceInset}px`,
                                } as CSSProperties
                            }
                        >
                            <div
                                ref={scrollRef}
                                className={styles.scroll}
                                data-swipe-root=""
                                onScroll={onScroll}
                                onWheel={event => {
                                    if (event.deltaY < 0 && !event.ctrlKey) noteScrollInput();
                                }}
                                onTouchMove={noteScrollInput}
                                onPointerDown={event => {
                                    if (event.target === event.currentTarget) noteScrollInput();
                                }}
                                onKeyDown={event => {
                                    if (event.key === 'ArrowUp' || event.key === 'PageUp' || event.key === 'Home')
                                        noteScrollInput();
                                }}
                            >
                                <ContentColumn ref={contentRef} className={styles.content}>
                                    {history && (
                                        <>
                                            <Marker variant="separator">
                                                <MarkerContent>
                                                    <Button
                                                        variant="inline"
                                                        isPending={history.loading}
                                                        spinnerPlacement="start"
                                                        onPress={loadOlderHistory}
                                                    >
                                                        {m.desktop_load_older_messages()}
                                                    </Button>
                                                </MarkerContent>
                                            </Marker>
                                            {history.error && (
                                                <Alert>
                                                    <AlertDescription>{history.error}</AlertDescription>
                                                </Alert>
                                            )}
                                        </>
                                    )}
                                    {items.length === 0 && emptyState}
                                    {blocks.map(block => {
                                        switch (block.kind) {
                                            case 'worked':
                                                return (
                                                    <Fragment key={block.key}>
                                                        <WorkedRow
                                                            block={block}
                                                            context={rowContext}
                                                            reveal={block.items.some(item => item.id === revealMessage)}
                                                            turn={
                                                                block.items[0] && turnIds.has(block.items[0].id)
                                                                    ? block.items[0].id
                                                                    : undefined
                                                            }
                                                        />
                                                        {endsHistory(block) && divider}
                                                    </Fragment>
                                                );
                                            case 'tools':
                                                return (
                                                    <Fragment key={block.key}>
                                                        <ToolGroup
                                                            items={block.items}
                                                            live={block === liveToolGroup}
                                                            showWorkingPlaceholder={showWorkingPlaceholder}
                                                            active={active}
                                                            childCalls={childCalls}
                                                            turn={
                                                                block.items[0] && turnIds.has(block.items[0].id)
                                                                    ? block.items[0].id
                                                                    : undefined
                                                            }
                                                        />
                                                        {endsHistory(block) && divider}
                                                    </Fragment>
                                                );
                                            case 'imageViews':
                                                return (
                                                    <Fragment key={block.key}>
                                                        <ViewedImages items={block.items} />
                                                        {endsHistory(block) && divider}
                                                    </Fragment>
                                                );
                                            case 'sharedImages':
                                                return (
                                                    <Fragment key={block.key}>
                                                        <SharedImages items={block.items} />
                                                        {endsHistory(block) && divider}
                                                    </Fragment>
                                                );
                                            case 'automation':
                                                return (
                                                    <AutomationCard key={block.key} id={block.id} name={block.name} />
                                                );
                                            case 'item':
                                                return (
                                                    <Fragment key={block.item.id}>
                                                        <StreamRow
                                                            item={block.item}
                                                            animateEntry={entranceIds?.includes(block.item.id)}
                                                            answer={block.answer}
                                                            breakout
                                                            show={
                                                                messageActions && hasMessageActions(block)
                                                                    ? block.item.id === lastWithActions
                                                                        ? 'always'
                                                                        : 'hover'
                                                                    : undefined
                                                            }
                                                            context={rowContext}
                                                        />
                                                        {endsHistory(block) && divider}
                                                    </Fragment>
                                                );
                                        }
                                    })}
                                    {!questionOpen && openQuestionId === undefined && afterBlocks}
                                    {showWorking && (
                                        <WorkingLine
                                            text={typeof working === 'string' ? working : undefined}
                                            tool={command}
                                        />
                                    )}
                                    {idleNoticeAfter !== undefined && !active && lastItem && !endsWithCompaction && (
                                        <IdleNotice since={lastItem.at} after={idleNoticeAfter} />
                                    )}
                                    {waitingNotice && <WaitingNotice message={waitingNotice} until={waitingUntil} />}
                                    {inset > 0 && !questionOpen && (
                                        <div className={styles.clearance} aria-hidden="true" />
                                    )}
                                </ContentColumn>
                            </div>

                            <TurnRail
                                marks={marks}
                                scroller={scroller}
                                onJump={() => {
                                    scrollInputUntil.current = 0;
                                }}
                            />

                            <Show when={messageActions?.onQuote}>
                                {onQuote => (
                                    <SelectionReply
                                        scope={scroller}
                                        bottomInset={inset}
                                        onReply={onQuote}
                                        onSideChat={messageActions?.onSideChat}
                                    />
                                )}
                            </Show>

                            <Button
                                variant="bordered"
                                color="secondary"
                                size="sm"
                                iconOnly
                                rounded
                                className={styles.toLatest}
                                data-hidden={isAtBottom || hasOpenQuestion || undefined}
                                tooltip={m.desktop_conversation_scroll_to_latest_messages()}
                                aria-label={m.desktop_conversation_scroll_to_latest_messages()}
                                onPress={() => scrollToBottom()}
                            >
                                <ArrowDown />
                            </Button>
                        </div>
                    </LightboxHost>
                </RevokeBlobUrlContext>
            </ImageAttachmentsContext>
        </StreamLinksContext>
    );
});

function WaitingNotice({ message, until }: { message: string; until?: number }) {
    const [now, setNow] = useState(() => Date.now());

    useEffect(() => {
        setNow(Date.now());
        if (until === undefined || !Number.isFinite(until)) return;

        const timer = setInterval(() => setNow(Date.now()), 1000);

        return () => clearInterval(timer);
    }, [until]);

    const minutes = until !== undefined && Number.isFinite(until) ? Math.ceil((until - now) / 60_000) : undefined;
    const remaining =
        minutes !== undefined && minutes > 0
            ? new Intl.NumberFormat(getLocale(), { style: 'unit', unit: 'minute', unitDisplay: 'narrow' }).format(
                  minutes
              )
            : undefined;
    const elapsed = minutes !== undefined && minutes <= 0;

    return (
        <Alert color="warning" role="status" className={styles.waitingNotice}>
            <AlertDescription>
                {elapsed ? m.desktop_conversation_usage_limit_reached_waiting_to_continue() : message}
            </AlertDescription>
            {remaining && (
                <AlertAction className={styles.countdown} aria-live="off">
                    <Chip shape="pill" size="sm">
                        {m.desktop_conversation_retry_in({ remaining })}
                    </Chip>
                </AlertAction>
            )}
        </Alert>
    );
}
