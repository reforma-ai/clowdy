import { Button } from '@clowdy/components/Button';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useAgents, useChatStream, useProjectState, useProjectUi, useRootStore } from '../../stores';
import {
    hasPointerMoved,
    isActivityKey,
    lastFailedSetup,
    openQuestion,
    type PointerPoint,
    type StreamEditing,
    type StreamMessageActions,
    type StreamViewHandle,
} from '../../stream';
import { useRefreshGitFactsAtRunEnd } from '../changes/useRefreshGitFactsAtRunEnd';
import { CiRuns } from '../ciRuns/CiRuns';
import { startSideChat } from '../sideChats/startSideChat';
import { useSidePanel } from '../sidePanel/useSidePanel';
import { restoreAttachmentReferences } from './attachmentReferences';
import { CancelledAnswerDraft } from './CancelledAnswerDraft';
import { ChatControls } from './ChatControls';
import { ChatDropZone } from './ChatDropZone';
import { ChatGreeting } from './ChatGreeting';
import styles from './ChatView.module.css';
import { Composer, type ComposerHandle } from './Composer';
import { ConversationHeader } from './ConversationHeader';
import { ConversationView } from './ConversationView';
import { canCompactChat, chatProvider, chatWritability, handoffAgents } from './chatProvider';
import { isRunActive, overflowed } from './chatRun';
import { chatScrollMemory } from './chatScrollMemory';
import { lastViewedSurface, recordViewedSurface, type SurfaceScope } from './chatSurface';
import { perform } from './commands';
import { composerBannerPreferences } from './composerBannerPreferences';
import { docOfMessage, isDoc, messageOf } from './composerDrafts';
import { infoPanelPreferences } from './infoPanelPreferences';
import { LastRunBanner } from './LastRunBanner';
import { clearMessageTarget, useMessageTarget } from './messageNavigation';
import { chatProgress } from './progress';
import { ReadOnlyNotice } from './ReadOnlyNotice';
import { RunningAgents } from './RunningAgents';
import { swipeToReply } from './swipeReplyPreference';
import { TasksBanner } from './TasksBanner';
import { useCompact } from './useCompact';
import { useEditMessage } from './useEditMessage';
import { useFork } from './useFork';
import { useHandoff } from './useHandoff';
import { questionAnswerKey, questionNoteKey, useOwnQuestions, useSentQuestionNotes } from './useOwnAnswer';
import { useStreamLinks } from './useStreamLinks';
import { WorkspaceSetupActions } from './WorkspaceSetupActions';

import type { Chat, StreamItem } from '@clowdy/protocol';
import type { ReactNode } from 'react';

/**
 * One chat: the conversation page (`ConversationView`) with the composer banners above the message box (the ones the person did not switch off in Settings; the Info panel holds them all) and the composer in the box's place. When the chat's provider cannot run
 * (switched off, not installed, signed out) a notice explains why and the composer is available if another provider can take over. A thread is a chat like
 * any other, with the same header over its stream (`ConversationHeader`) that names the path down to it. `controls` are what the line under the message box holds at its
 * start (where the chat works, read only), the line the new-chat page drew with controls that change; the composer adds the mode at the end of that line, so a chat
 * that can be written to always has the line, and a read only one has it only when the caller has `controls`.
 *
 */
export function ChatView({
    chat,
    controls,
    sideChat = false,
}: {
    chat: Chat;
    controls?: ReactNode;
    sideChat?: boolean;
}) {
    const root = useRootStore();
    const project = useProjectState();
    const transport = usePlaceTransport({ projectId: chat.projectId, chatId: chat.id });
    const ui = useProjectUi();
    const scrollMemory = useMemo(() => chatScrollMemory(ui, chat.id), [ui, chat.id]);
    const links = useStreamLinks(chat);
    // A fork says where it came from. The source opens from there while it is listed: one in the archive is named only, since opening it would bring it back.
    const source = chat.forkedFrom && project.chats.get(chat.forkedFrom.chatId);
    const origin = chat.forkedFrom && {
        atSeq: chat.forkedFrom.atSeq,
        title: source?.title,
        onOpen: source && source.archivedAt === undefined ? () => links.onOpenChat(source.id) : undefined,
    };
    const { fork, forking } = useFork(chat);
    const composer = useRef<ComposerHandle>(null);
    const [focusedNoteRound, setFocusedNoteRound] = useState<string>();
    const streamView = useRef<StreamViewHandle>(null);
    const messageTarget = useMessageTarget();
    const panel = useSidePanel();
    const summaryColumn = !sideChat && panel.open && panel.tab === 'info';
    const stream = useChatStream(chat);
    const onMessageRevealed = useCallback(
        (found: boolean) => {
            if (!messageTarget) return;
            clearMessageTarget(messageTarget);
            if (!found) toast.warning({ message: m.desktop_conversation_the_quoted_message_is_no_longer_available() });
        },
        [messageTarget]
    );
    const run = chat.orchestratorRunId ? project.runs.get(chat.orchestratorRunId) : undefined;
    useSentQuestionNotes(chat.id, run?.engine ?? chat.engine ?? undefined, stream);
    const handOff = useHandoff(chat, run);
    // The git facts of the chat's place are read again when its run ends, whichever tab shows them.
    useRefreshGitFactsAtRunEnd(chat, run);
    const { agents, status: agentsStatus } = useAgents();
    const writability = chatWritability(chat, run, agents, agentsStatus);
    const { writable } = writability;
    const canCompose = writable || (chat.workflowRunId === undefined && handoffAgents(agents, chat, run).length > 0);
    const progress = chatProgress(project.tasksOfChat(chat.id), project.statuses);
    // The question the orchestrator waits on is answered in the box under the chat, in place of the message field. A chat that is read only has no box, so its question stays in the stream.
    const asked = run?.status === 'waiting_user' && writable && stream ? openQuestion(stream.items) : undefined;
    const edit = useEditMessage({ chat, stream, writable, attachmentBlob: links.attachmentBlob });
    // The conversation outgrew the model's window: the failure offers Compact, when the chat can still be written to and its agent can compact.
    const overflowAt =
        overflowed(run) && writable && canCompactChat(chat, run, agents)
            ? stream?.items.findLast(item => item.body.kind === 'error')?.id
            : undefined;
    const ownAgent = chatProvider(chat, run);
    const editBusy = isRunActive(run);
    const swipes = !root.ui.compact && swipeToReply.enabled;
    // Reply puts a message in the message box as a card, or quotes selected words into the draft; a fork is a conversation to go on in, and an edit sends the
    // message again: a chat that is read only has none of them. The chat is rewritten from a message only at rest, so while the agent works Edit is not drawn.
    const hasAsk = root.ui.hasPanelTab('sideChats');
    const messageActions = useMemo(
        (): StreamMessageActions =>
            writable
                ? {
                      onReply: message => composer.current?.reply({ ...message, chatId: chat.id }),
                      onQuote: text => composer.current?.quote(text),
                      onSideChat: hasAsk
                          ? (itemId, text) => {
                                const item = stream?.items.find(candidate => candidate.id === itemId);
                                if (!item || (item.body.kind !== 'user' && item.body.kind !== 'assistant')) return;
                                void startSideChat(root, chat, run, itemId, text, item.body.kind);
                            }
                          : undefined,
                      swipeToReply: swipes,
                      onFork: fork,
                      forkingId: forking,
                      onHandoff: itemId => void handOff({ itemId, engine: ownAgent }),
                      ownAgent,
                      onEdit: edit.begin,
                      editBusy,
                  }
                : {},
        [writable, hasAsk, swipes, fork, forking, handOff, ownAgent, edit.begin, editBusy, chat, root, run, stream]
    );
    const editedId = writable ? edit.session?.itemId : undefined;
    const editDraftKey = edit.session?.draftKey;
    const editing = useMemo(
        (): StreamEditing | undefined =>
            editedId !== undefined && editDraftKey !== undefined
                ? {
                      itemId: editedId,
                      onCancel: edit.cancel,
                      editor: (
                          <Composer
                              chat={chat}
                              run={run}
                              editMode={{
                                  draftKey: editDraftKey,
                                  onSubmit: edit.submit,
                                  onCancel: edit.cancel,
                                  isPending: edit.pending,
                              }}
                          />
                      ),
                  }
                : undefined,
        [editedId, editDraftKey, edit.cancel, edit.submit, edit.pending, chat, run]
    );
    const recallMessage = (arrow: 'ArrowUp' | 'ArrowDown', currentId?: string) => {
        if (stream?.status !== 'ready') return undefined;
        const items = stream.items;
        const history = items.filter(
            item => item.body.kind === 'user' && !item.body.from && item.seq > (chat.forkedFrom?.atSeq ?? 0)
        );
        const latest = history.at(-1);

        if (
            currentId === undefined &&
            latest &&
            run?.status === 'cancelled' &&
            (run.statusReason === 'Cancelled by user' ||
                (run.statusReason === undefined && chat.queuePaused === 'stopped')) &&
            !items.some(item => item.seq > latest.seq)
        ) {
            // Never duplicate an interrupted prompt that we should amend. A provider without
            // a safe rewind point cannot edit it yet.
            if (!latest.canEdit) return undefined;
            edit.begin(latest.id);
            return true as const;
        }

        const prompts = history.filter(item => item.body.kind === 'user' && item.body.text.trim());
        const current = currentId === undefined ? prompts.length : prompts.findIndex(item => item.id === currentId);
        if (current < 0) return undefined;
        const previous = prompts[current + (arrow === 'ArrowUp' ? -1 : 1)];
        if (arrow === 'ArrowDown' && current === prompts.length - 1) return { doc: docOfMessage('') };
        if (previous?.body.kind !== 'user') return undefined;

        const { text, handoffDoc, attachments, quotes } = previous.body;
        const doc =
            !attachments?.length && isDoc(handoffDoc) && messageOf(handoffDoc, chat.engine ?? undefined) === text
                ? handoffDoc
                : docOfMessage(text);
        return {
            id: previous.id,
            doc: restoreAttachmentReferences(doc, [], [], chatId => project.chats?.get(chatId), quotes ?? []),
        };
    };

    const errorAction = useCallback(
        (item: StreamItem) => (item.id === overflowAt ? <CompactAction chatId={chat.id} /> : null),
        [overflowAt, chat.id]
    );
    // Only the turn the chat ended with can be run again. A device that sends the steps has the command, but a relay on the way may not know it yet.
    const failedSetup =
        run?.status === 'failed' && writable && transport.capabilities?.setupRetry !== false
            ? lastFailedSetup(stream?.items ?? [])?.id
            : undefined;
    const failureOf = useCallback(() => {
        const current = project.chats.get(chat.id);
        const last = current?.orchestratorRunId ? project.runs.get(current.orchestratorRunId) : undefined;
        return current && !current.archivedAt && last?.status === 'failed'
            ? `${last.id}:${last.finishedAt}`
            : undefined;
    }, [project, chat.id]);
    const setupActions = useCallback(
        (item: StreamItem) =>
            item.id === failedSetup && item.body.kind === 'tool' ? (
                <WorkspaceSetupActions
                    chatId={chat.id}
                    canContinue={item.body.setup?.canContinue === true}
                    missingProgram={item.body.setup?.steps.find(step => step.state === 'error')?.missingProgram}
                    failureOf={failureOf}
                    transport={transport}
                />
            ) : null,
        [failedSetup, chat.id, failureOf, transport]
    );
    const followLatest = useCallback(() => streamView.current?.followLatest(), []);
    // The question the orchestrator waits on is answered in the stream, where its card draws the fields of these boxes; the message box is out of the way meanwhile.
    const ownQuestions = useOwnQuestions(chat, run, asked);
    const cancelQuestion = async () => {
        if (!run || !asked) return;
        const answerKey =
            asked.questions && asked.questions.length > 1
                ? questionAnswerKey(chat.id, asked.questionId, asked.questions[0]!.id)
                : questionAnswerKey(chat.id, asked.questionId);
        const result = await perform(root, { type: 'run.cancelQuestion', runId: run.id, questionId: asked.questionId });
        if (result.ok && !composer.current?.acceptQuestionDraft(questionNoteKey(chat.id, asked.questionId))) {
            composer.current?.acceptQuestionDraft(answerKey);
        }
    };
    const chatVisible = sideChat || (!root.ui.settingsOpen && !root.ui.chatListOpen && !panel.expanded);
    const surfaceScope: SurfaceScope = sideChat ? 'side' : 'main';
    const surfaceKey = `chat:${chat.id}`;
    const [cancelledTimeoutQuestionId, setCancelledTimeoutQuestionId] = useState<string>();
    const cancellingTimeoutRef = useRef<string | undefined>(undefined);
    const pointerAnchorRef = useRef<PointerPoint | null>(null);
    const switchedIntoChatRef = useRef(false);
    const wasChatVisibleRef = useRef(chatVisible);
    const askedQuestionId = asked?.questionId;
    const askedAutoAnswerAt = asked?.autoAnswerAt;

    useEffect(() => {
        pointerAnchorRef.current = null;
        if (askedQuestionId !== cancellingTimeoutRef.current) {
            cancellingTimeoutRef.current = undefined;
            setCancelledTimeoutQuestionId(undefined);
        }
    }, [askedQuestionId, askedAutoAnswerAt]);

    const cancelQuestionTimeout = useCallback(async () => {
        if (!run || !askedQuestionId || askedAutoAnswerAt === undefined) return false;
        if (cancellingTimeoutRef.current === askedQuestionId) return true;
        cancellingTimeoutRef.current = askedQuestionId;
        setCancelledTimeoutQuestionId(askedQuestionId);
        const result = await perform(root, {
            type: 'run.cancelQuestionTimeout',
            runId: run.id,
            questionId: askedQuestionId,
        });
        if (!result.ok && cancellingTimeoutRef.current === askedQuestionId) {
            cancellingTimeoutRef.current = undefined;
            setCancelledTimeoutQuestionId(undefined);
        }
        return result.ok;
    }, [root, run, askedQuestionId, askedAutoAnswerAt]);

    useEffect(() => {
        const wasVisible = wasChatVisibleRef.current;
        wasChatVisibleRef.current = chatVisible;
        if (!chatVisible) return;

        const previous = lastViewedSurface(root, surfaceScope);
        if (!wasVisible || (previous !== undefined && previous !== surfaceKey)) {
            switchedIntoChatRef.current = true;
        }
        recordViewedSurface(root, surfaceKey, surfaceScope);
    }, [root, chatVisible, surfaceKey, surfaceScope]);

    useEffect(() => {
        if (!switchedIntoChatRef.current || !chatVisible) return;
        if (stream && stream.status !== 'ready') return;
        switchedIntoChatRef.current = false;
        if (askedAutoAnswerAt !== undefined && document.visibilityState === 'visible') {
            void cancelQuestionTimeout();
        }
    }, [chatVisible, stream, stream?.status, askedAutoAnswerAt, cancelQuestionTimeout]);

    const hasActiveCountdown =
        chatVisible && askedAutoAnswerAt !== undefined && cancelledTimeoutQuestionId !== askedQuestionId;

    return (
        <div
            className={styles.page}
            onPointerMove={
                hasActiveCountdown
                    ? event => {
                          const next = hasPointerMoved(event, pointerAnchorRef.current);
                          pointerAnchorRef.current = next.anchor;
                          if (next.moved) void cancelQuestionTimeout();
                      }
                    : undefined
            }
            onPointerDown={hasActiveCountdown ? () => void cancelQuestionTimeout() : undefined}
            onWheel={hasActiveCountdown ? () => void cancelQuestionTimeout() : undefined}
            onTouchStart={hasActiveCountdown ? () => void cancelQuestionTimeout() : undefined}
            onKeyDown={
                hasActiveCountdown
                    ? event => {
                          if (isActivityKey(event)) void cancelQuestionTimeout();
                      }
                    : undefined
            }
        >
            <ChatDropZone
                disabled={!canCompose}
                onFiles={files => composer.current?.addFiles(files)}
                onPasteFiles={files => composer.current?.pasteFiles(files)}
            >
                <ConversationView
                    ref={streamView}
                    compactComposer={sideChat}
                    splitComposer={!sideChat && canCompose}
                    showWorkProgress={composerBannerPreferences.isShownAbove(
                        'workProgress',
                        summaryColumn && infoPanelPreferences.isShown('workProgress')
                    )}
                    run={run}
                    stream={stream}
                    links={links}
                    top={sideChat ? undefined : <ConversationHeader chat={chat} />}
                    scrollMemory={scrollMemory}
                    revealMessage={
                        !sideChat && stream?.status === 'ready' && messageTarget?.chatId === chat.id
                            ? messageTarget.itemId
                            : undefined
                    }
                    onMessageRevealed={onMessageRevealed}
                    messageActions={messageActions}
                    editing={editing}
                    forkedFrom={origin}
                    emptyState={<ChatGreeting className={styles.empty} />}
                    errorAction={errorAction}
                    setupActions={setupActions}
                    afterBlocks={
                        <>
                            {composerBannerPreferences.isShownAbove(
                                'ci',
                                summaryColumn && infoPanelPreferences.isShown('changes')
                            ) && <CiRuns chat={chat} run={run} writable={writable} />}
                            {composerBannerPreferences.isShownAbove(
                                'lastRun',
                                summaryColumn && infoPanelPreferences.isShown('lastRun')
                            ) && <LastRunBanner chat={chat} run={run} stream={stream} />}
                        </>
                    }
                    ownAnswer={
                        asked && {
                            questionId: asked.questionId,
                            own: ownQuestions.own,
                            forQuestion: ownQuestions.forQuestion,
                            note: ownQuestions.note,
                            focusNote: focusedNoteRound === asked.questionId,
                            uploading: ownQuestions.uploading,
                            cancel: cancelQuestion,
                            cancelBlocked: ownQuestions.uploading || ownQuestions.note.uploading,
                            cancelTimeout: cancelQuestionTimeout,
                            timeoutCancelled: cancelledTimeoutQuestionId === asked.questionId,
                        }
                    }
                    cancelledAnswer={questionId => (
                        <>
                            <CancelledAnswerDraft
                                chatId={chat.id}
                                questionId={questionId}
                                restore={key => void composer.current?.acceptQuestionDraft(key)}
                            />
                            <CancelledAnswerDraft
                                chatId={chat.id}
                                questionId={questionId}
                                note
                                restore={key => void composer.current?.acceptQuestionDraft(key)}
                            />
                        </>
                    )}
                    banners={
                        <>
                            {composerBannerPreferences.isShownAbove(
                                'agents',
                                summaryColumn && infoPanelPreferences.isShown('agents')
                            ) && <RunningAgents chat={chat} />}
                            {composerBannerPreferences.isShownAbove(
                                'tasks',
                                summaryColumn && infoPanelPreferences.isShown('tasks')
                            ) &&
                                progress && <TasksBanner key={chat.id} progress={progress} />}
                        </>
                    }
                    bottom={
                        <>
                            {!writable && <ReadOnlyNotice chat={chat} run={run} message={writability.message} />}
                            {canCompose ? (
                                <Composer
                                    ref={composer}
                                    simplified={sideChat}
                                    chat={chat}
                                    run={run}
                                    controls={controls}
                                    providerUnavailable={writable ? undefined : writability.message}
                                    hideContextRing={
                                        summaryColumn &&
                                        infoPanelPreferences.isShown('context') &&
                                        !!run?.context &&
                                        run.context.size > 0
                                    }
                                    suppressSuggestions={edit.session !== undefined}
                                    onSendMessage={followLatest}
                                    recallMessage={recallMessage}
                                    hidden={asked !== undefined}
                                    questionNote={
                                        asked?.acceptsNote
                                            ? {
                                                  questionId: asked.questionId,
                                                  draftKey: questionNoteKey(chat.id, asked.questionId),
                                                  focus: setFocusedNoteRound,
                                              }
                                            : undefined
                                    }
                                />
                            ) : (
                                controls && <ChatControls>{controls}</ChatControls>
                            )}
                        </>
                    }
                />
            </ChatDropZone>
        </div>
    );
}

/** Compact on the failure of a turn whose conversation no longer fit the model's window: the next turn compacts it, and the chat goes on. */
function CompactAction({ chatId }: { chatId: string }) {
    const { compact, isPending } = useCompact(chatId);

    return (
        <Button size="sm" variant="bordered" isPending={isPending} onPress={() => void compact()}>
            {m.desktop_compact_context()}
        </Button>
    );
}
