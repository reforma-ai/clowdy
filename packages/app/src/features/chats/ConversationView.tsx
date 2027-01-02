import { Alert, AlertAction, AlertDescription, AlertIcon } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { ContentColumn } from '@clowdy/components/ContentColumn';
import { PanelLoadingState } from '@clowdy/components/Panel';
import * as m from '@clowdy/i18n/messages';
import { AttentionCircle } from '@clowdy/icons/14';
import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { i18nDaemon } from '../../shared/i18nDaemon';
import { useAgents, useRootStore } from '../../stores';
import {
    CancelledAnswerContext,
    type McpAuthBody,
    type McpSignInAttempt,
    OwnAnswerContext,
    type QuestionOwnAnswer,
    StreamView,
    type StreamViewHandle,
    type StreamViewProps,
} from '../../stream';
import styles from './ConversationView.module.css';
import { chatRunStatus, isRunActive, liveLine } from './chatRun';
import { perform } from './commands';
import { ConversationPromptJumpContext } from './conversationPromptJump';
import { WorkProgressBanner } from './WorkProgressBanner';

import type { ApprovalDecision, QuestionEntryAnswerInput, QuestionNoteInput, Run, StreamItem } from '@clowdy/protocol';
import type { ReactNode, Ref } from 'react';
import type { RunStream } from '../../stores';
import type { ConversationLinks } from './useStreamLinks';

const NO_ITEMS: StreamItem[] = [];

/** Turn the daemon's queue and pause reasons into the agent's message, keeping unknown formats intact. */
function usageLimitMessage(reason: string): string {
    return reason.replace(
        /^(.+?) is at its usage limit(?:; retrying at | until )(.+?)(?:; this run continues then)?$/,
        (_, engine: string, time: string) => `I've hit the ${engine} usage limit.\nI'll try again at ${time}`
    );
}

export interface ConversationViewProps
    extends Pick<
        StreamViewProps,
        | 'scrollMemory'
        | 'messageActions'
        | 'editing'
        | 'forkedFrom'
        | 'emptyState'
        | 'errorAction'
        | 'setupActions'
        | 'afterBlocks'
        | 'revealMessage'
        | 'onMessageRevealed'
    > {
    /** The run the page shows: a chat's orchestrator (none before the first message), or a native sub-agent. */
    run: Run | undefined;
    /** The run's stream, read by the page that holds this one (it needs the items too). None until the first message starts the run. */
    stream: RunStream | undefined;
    /** What the text may point at (`useStreamLinks`), read by the page that holds this one, which opens chats and reads files with it too. */
    links: ConversationLinks;
    /** An item drawn before the stream's own: what the page makes of what it knows (a sub-agent's page, the prompt of the call that started it). It is not stored and not part of the stream. */
    leading?: StreamItem;
    /** The page waits for what its leading item is made from: the stream is not drawn yet and the page says it is loading, so the item does not appear above what the person has begun to read. */
    holding?: boolean;
    /** The field of the person's own words for the question the page waits on, which the card of that question in the stream draws. */
    ownAnswer?: QuestionOwnAnswer;
    cancelledAnswer?: (questionId: string) => ReactNode;
    /** Over the stream: the header that says where the conversation is, `ConversationHeader`. */
    top?: ReactNode;
    /** Over the stream's bottom, above the box: the plates that tell what the chat is doing (its agents, its last run, its tasks). */
    banners?: ReactNode;
    /** The box at the bottom of the page: the message box, the notice that stands in its place, or the disabled box of a sub-agent. */
    bottom: ReactNode;
    /**
     * What the stream ends with while the run rests for its background work. A chat leaves it out, since the work's row above its box and the box's loader say it; a page with no such row
     * (a sub-agent's) says it here.
     */
    backgroundLine?: string;
    compactComposer?: boolean;
    /** Allow a separate column for the composer on a phone in landscape. */
    splitComposer?: boolean;
    /** Whether the step checklist banner renders above the composer (`true` unless Settings > Chat hides it). */
    showWorkProgress?: boolean;
    ref?: Ref<StreamViewHandle>;
}

/**
 * One conversation: a run's stream with its loading, failure and empty states, the answers to its questions and the decisions on its requests for permission,
 * the live line while the run works, and over the stream's bottom the banners and the box, which the stream scrolls behind. A chat, a thread and a native
 * sub-agent all open on it, with the same header over the stream (`top`); they differ in the plates above the box (`banners`) and the box itself (`bottom`).
 */
export function ConversationView({
    run,
    stream,
    links,
    leading,
    holding = false,
    ownAnswer,
    cancelledAnswer,
    top,
    banners,
    bottom,
    backgroundLine,
    compactComposer = false,
    splitComposer = false,
    showWorkProgress = true,
    ref,
    ...streamProps
}: ConversationViewProps) {
    const root = useRootStore();
    const internalStreamRef = useRef<StreamViewHandle>(null);
    const [canJumpToLastPrompt, setCanJumpToLastPrompt] = useState(false);

    useImperativeHandle(
        ref,
        () => ({
            followLatest: () => internalStreamRef.current?.followLatest(),
            scrollToLastPrompt: () => internalStreamRef.current?.scrollToLastPrompt(),
        }),
        []
    );
    useEffect(() => stream?.watchEntrances(), [stream]);
    const transcript = useRef<HTMLDivElement>(null);
    const overlay = useRef<HTMLDivElement>(null);
    const overlayContent = useRef<HTMLDivElement>(null);
    const bannerStack = useRef<HTMLDivElement>(null);
    const overlayAtBottom = useRef(true);
    const [composerInset, setComposerInset] = useState<number>();
    const [composerSurfaceInset, setComposerSurfaceInset] = useState(0);
    const measureOverlay = useCallback(() => {
        const element = overlay.current;
        const stack = bannerStack.current;

        if (!element || !stack) return;
        const bounds = element.getBoundingClientRect();
        const transcriptBounds = transcript.current?.getBoundingClientRect();
        const separateColumn =
            transcriptBounds &&
            transcriptBounds.width > 0 &&
            (bounds.left >= transcriptBounds.right || bounds.right <= transcriptBounds.left);

        setComposerInset(separateColumn ? 0 : bounds.height);
        setComposerSurfaceInset(
            separateColumn || stack.hidden ? 0 : bounds.bottom - stack.getBoundingClientRect().bottom
        );
    }, []);
    useLayoutEffect(() => {
        const element = overlay.current;

        if (!element) return;
        const measure = () => {
            if (overlayAtBottom.current) element.scrollTop = element.scrollHeight;
            measureOverlay();
        };
        const observer = new ResizeObserver(measure);

        measure();
        observer.observe(element, { box: 'border-box' });
        if (transcript.current) observer.observe(transcript.current);
        if (overlayContent.current) observer.observe(overlayContent.current);
        if (bannerStack.current) observer.observe(bannerStack.current);

        return () => observer.disconnect();
    }, [measureOverlay]);

    useEffect(() => {
        if (streamProps.revealMessage && stream?.olderBefore !== undefined && !stream.item(streamProps.revealMessage))
            void stream.reload();
    }, [stream, streamProps.revealMessage, stream?.olderBefore]);

    // A stream that is read again (the app resyncs) keeps what it shows until the new items replace them, so the page keeps its place; only one with nothing to show says it is loading.
    const streamItems = stream?.items ?? NO_ITEMS;
    const hasItems = streamItems.length > 0;
    const items = useMemo(() => (leading ? [leading, ...streamItems] : streamItems), [leading, streamItems]);
    const shown = run && chatRunStatus(run);
    const workPlan =
        showWorkProgress && ownAnswer === undefined && run?.workPlan?.steps.length ? run.workPlan : undefined;
    // The daemon's usage-limit reason carries the reset time; other queue and retry reasons remain ordinary live lines.
    const usageLimit =
        (shown === 'queued' || shown === 'blocked') &&
        (run?.statusReason?.includes(' is at its usage limit; retrying at ') ||
            run?.statusReason?.includes(' is at its usage limit until '))
            ? usageLimitMessage(run.statusReason)
            : undefined;
    // A chat that rests says so at its end, once its agent's provider has dropped the prompt (the agent declares how long it keeps it; none that does not say). A native sub-agent lives in its parent's session and takes no message of its own.
    const { agents } = useAgents();
    const cacheTtl =
        run && run.origin !== 'native' ? agents.find(agent => agent.id === run.engine)?.promptCacheTtlMs : undefined;
    const runId = run?.id;
    const answerable = run?.status === 'waiting_user';
    // Stable while the run stays, so the cards of the stream do not draw again on every chunk.
    // A question the run no longer waits on (stopped, interrupted) is shown but cannot be answered.
    const onAnswer = useMemo(
        () =>
            runId !== undefined && answerable
                ? async (questionId: string, answer: string, attachmentIds?: string[], note?: QuestionNoteInput) => {
                      const response = {
                          runId,
                          questionId,
                          answer,
                          ...(attachmentIds && { attachmentIds }),
                      };
                      const result = await perform(
                          root,
                          note ? { type: 'run.answerWithNote', ...response, note } : { type: 'run.answer', ...response }
                      );
                      return result.ok;
                  }
                : undefined,
        [root, runId, answerable]
    );
    const onAnswerQuestions = useMemo(
        () =>
            runId !== undefined && answerable
                ? async (
                      questionId: string,
                      answers: Record<string, QuestionEntryAnswerInput>,
                      note?: QuestionNoteInput
                  ) => {
                      const response = { runId, questionId, answers };
                      const result = await perform(
                          root,
                          note ? { type: 'run.answerWithNote', ...response, note } : { type: 'run.answer', ...response }
                      );
                      return result.ok;
                  }
                : undefined,
        [root, runId, answerable]
    );
    // A request for permission is decided while its own item is open, whatever the run is doing, so the card gates itself and the handler only needs a run to name.
    const onDecide = useMemo(
        () =>
            runId !== undefined
                ? async (approvalId: string, decision: ApprovalDecision) => {
                      await perform(root, { type: 'run.decide', runId, approvalId, decision });
                  }
                : undefined,
        [root, runId]
    );
    const onMcpSignIn = useMemo(() => {
        if (runId === undefined) return undefined;
        return (auth: McpAuthBody): McpSignInAttempt => {
            const oauthBridge = window.desktop?.mcpOAuth;
            if (!oauthBridge) {
                return {
                    done: Promise.reject(new Error(m.desktop_settings_mcp_oauth_unavailable())),
                    cancel: () => undefined,
                };
            }
            const transport = root.transportFor({ runId, chatId: run?.chatId, projectId: run?.projectId });
            if (!transport) {
                return {
                    done: Promise.reject(new Error(m.desktop_settings_mcp_oauth_failed({ name: auth.serverName }))),
                    cancel: () => undefined,
                };
            }
            let sessionId: string | undefined;
            let completed = false;
            let cancelled = false;
            const cancel = () => {
                cancelled = true;
                if (sessionId && !completed) {
                    void oauthBridge.cancel(sessionId).catch(() => undefined);
                }
            };
            const done = (async () => {
                try {
                    const begun = await oauthBridge.begin();
                    sessionId = begun.sessionId;
                    if (cancelled) {
                        await oauthBridge.cancel(sessionId).catch(() => undefined);
                        return;
                    }
                    const started = await transport.startMcpOAuth({
                        id: auth.serverId,
                        ...(auth.projectId && { projectId: auth.projectId }),
                        redirectUri: begun.redirectUri,
                    });
                    if (cancelled) {
                        await oauthBridge.cancel(sessionId).catch(() => undefined);
                        return;
                    }
                    const callback = await oauthBridge.complete({
                        sessionId,
                        authorizeUrl: started.authorizeUrl,
                        state: started.state,
                    });
                    completed = true;
                    if (cancelled) return;
                    try {
                        await transport.finishMcpOAuth({
                            ...callback,
                            continueRunId: runId,
                        });
                    } catch (finishError) {
                        // Older Cloud relays reject unknown fields on `mcp-oauth-finish` before forwarding to the daemon;
                        // retry once without `continueRunId` so the user's browser sign-in still succeeds.
                        const status = (finishError as { status?: number } | null)?.status;
                        const message = finishError instanceof Error ? finishError.message : '';
                        if (status === 400 && !/expired|not recognized|required|cancelled|denied/i.test(message)) {
                            await transport.finishMcpOAuth(callback);
                        } else {
                            throw finishError;
                        }
                    }
                } catch (error) {
                    if (sessionId && !completed) {
                        void oauthBridge.cancel(sessionId).catch(() => undefined);
                    }
                    if (cancelled) return;
                    throw error;
                }
            })();
            return { done, cancel };
        };
    }, [root, runId, run?.chatId, run?.projectId]);
    // The live line follows what the person reads of the run: none while a card waits for them.
    const working =
        isRunActive(run) &&
        shown !== undefined &&
        !usageLimit &&
        (shown === 'waiting_background' && backgroundLine
            ? backgroundLine
            : liveLine(
                  shown,
                  run.statusReason === undefined ? undefined : i18nDaemon(run.statusReason, run.statusReasonMessage)
              ));

    const retryStream = useCallback(async () => {
        if (!stream) return;
        root.wake();
        const target = {
            runId: run?.id,
            chatId: run?.chatId,
            projectId: run?.projectId,
        };
        const daemonId = root.resolveDaemonId(target);
        const transportBefore = root.transportFor(target);
        if (daemonId && daemonId !== root.daemons?.primaryId) {
            const uiProjectId = run?.projectId
                ? (root.uiProjectIdFor(run.projectId) ?? run.projectId)
                : (root.selectedProjectId ?? undefined);
            await root.retryEnrolledDaemon(daemonId, uiProjectId);
            const transportAfter = root.transportFor(target);
            // Replacing the enrolled peer swaps to a fresh StreamStore via React's useRunStream; do not reload the disposed old stream.
            if (transportBefore !== undefined && transportAfter !== transportBefore) return;
        } else if (root.phase === 'unreachable') {
            await root.load();
        }
        await stream.reload();
    }, [root, run?.chatId, run?.id, run?.projectId, stream]);

    const streamMounted =
        composerInset !== undefined &&
        !holding &&
        (!stream ||
            stream.status === 'ready' ||
            (hasItems && (stream.status === 'loading' || stream.status === 'failed')));

    useEffect(() => {
        if (!streamMounted) setCanJumpToLastPrompt(false);
    }, [streamMounted]);

    const jumpToLastPrompt = useCallback(() => {
        internalStreamRef.current?.scrollToLastPrompt();
    }, []);

    const promptJump = useMemo(
        () => ({
            canJumpToLastPrompt: streamMounted && canJumpToLastPrompt,
            jumpToLastPrompt,
        }),
        [streamMounted, canJumpToLastPrompt, jumpToLastPrompt]
    );

    return (
        <ConversationPromptJumpContext value={promptJump}>
            <div className={styles.page}>
                {top}

                <div
                    className={styles.body}
                    data-split-composer={(splitComposer && ownAnswer === undefined) || undefined}
                >
                    {/* The stream clears the overlay itself. Its loading and error states use the same inset. */}
                    <div
                        ref={transcript}
                        className={styles.transcript}
                        style={streamMounted ? undefined : { paddingBottom: composerInset }}
                    >
                        {stream?.status === 'failed' && (
                            <div className={styles.center}>
                                <Alert color="danger" className={styles.alert}>
                                    <AlertIcon>
                                        <AttentionCircle />
                                    </AlertIcon>
                                    <AlertDescription>{`The messages could not be loaded. ${stream.error}`}</AlertDescription>
                                    <AlertAction>
                                        <Button size="sm" variant="bordered" onPress={() => void retryStream()}>
                                            {m.common_retry()}
                                        </Button>
                                    </AlertAction>
                                </Alert>
                            </div>
                        )}

                        {((stream && (stream.status === 'idle' || stream.status === 'loading') && !hasItems) ||
                            holding) && <PanelLoadingState label={m.desktop_conversation_loading_messages()} />}

                        {streamMounted && (
                            <CancelledAnswerContext value={cancelledAnswer}>
                                <OwnAnswerContext value={ownAnswer}>
                                    <StreamView
                                        {...streamProps}
                                        history={
                                            stream?.olderBefore === undefined
                                                ? undefined
                                                : {
                                                      loading: stream.loadingOlder,
                                                      error: stream.error,
                                                      load: () => stream.loadOlder(),
                                                  }
                                        }
                                        onMessageRevealed={found => {
                                            if (!found && stream?.olderBefore !== undefined) return;
                                            streamProps.onMessageRevealed?.(found);
                                        }}
                                        onCanJumpToLastPromptChange={setCanJumpToLastPrompt}
                                        idleNoticeAfter={cacheTtl}
                                        ref={internalStreamRef}
                                        questionOpen={ownAnswer !== undefined}
                                        composerInset={composerInset}
                                        composerSurfaceInset={composerSurfaceInset}
                                        items={items}
                                        entranceIds={stream?.entranceIds}
                                        onEntrancesShown={stream ? ids => stream.consumeEntrances(ids) : undefined}
                                        active={isRunActive(run)}
                                        working={working}
                                        waitingNotice={usageLimit}
                                        waitingUntil={usageLimit ? run?.usageLimitUntil : undefined}
                                        links={links}
                                        onAnswer={onAnswer}
                                        onAnswerQuestions={onAnswerQuestions}
                                        onDecide={onDecide}
                                        onMcpSignIn={onMcpSignIn}
                                    />
                                </OwnAnswerContext>
                            </CancelledAnswerContext>
                        )}
                    </div>

                    <ContentColumn
                        ref={overlay}
                        className={styles.overlay}
                        data-compact={compactComposer || undefined}
                        onScroll={event => {
                            const element = event.currentTarget;
                            overlayAtBottom.current =
                                element.scrollHeight - element.clientHeight - element.scrollTop < 2;
                            measureOverlay();
                        }}
                    >
                        <div ref={overlayContent} className={styles.overlayContent}>
                            <div ref={bannerStack} hidden={ownAnswer !== undefined}>
                                {banners}
                                {run && workPlan && <WorkProgressBanner key={run.id} run={run} plan={workPlan} />}
                            </div>
                            {bottom}
                        </div>
                    </ContentColumn>
                </div>
            </div>
        </ConversationPromptJumpContext>
    );
}
