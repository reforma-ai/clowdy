import { isBusyRunStatus, isTerminalRunStatus, shownRunStatus } from '@clowdy/protocol';

import { toAttachment } from '../attachments/service';
import { chatIdsWithQueue, getChat } from '../db/chats';
import { getRun } from '../db/runs';
import { requireChat, saveChat } from '../domain/chats';
import { appendItem } from '../domain/items';
import { indexAfter, placeQueued, queueOf, settleSteers, userItemOf, withQueue } from '../domain/queue';
import {
    assertChatAvailable,
    assertNoPendingChatChange,
    chatRemovalReserved,
    hasPendingChatChange,
} from '../domain/workspaces';
import { conflict, errorMessage, notFound } from '../errors';
import { newId } from '../ids';
import { canHandOff, isPromptCacheCold, prepareResumeTurn, requireEnabled, resetSessionForCompact } from './messages';
import { mergeNotices, noticeContent, noticeSummary } from './notices';
import { STOPPED_TURN_MESSAGE } from './prompts';
import { sessionReconstructionPrefix } from './sessionReconstruction';
import { STOPPED_TO_SEND_REASON } from './transitions';

import type {
    Chat,
    MessageAuthor,
    MessageSource,
    QueuedMessage,
    QueuedMessageMode,
    QueuePause,
    Run,
    ThreadNotice,
} from '@clowdy/protocol';
import type { AttachmentsService } from '../attachments/service';
import type { AttachmentRecord } from '../db/attachments';
import type { RunWork } from '../db/runs';
import type { AgentRegistry } from '../engine/acp/registry';
import type { Store } from '../store';
import type { PendingPrompt, RunDriver } from './driver';
import type { RunService } from './service';

export interface QueueDeps {
    dataDir?: string;
    store: Store;
    runs: RunService;
    driver: RunDriver;
    attachments: AttachmentsService;
    agents: AgentRegistry;
}

/** A message for a busy orchestrator, as `sendMessage` read it. */
export interface QueueInput {
    mode: QueuedMessageMode;
    /** The messages it stood after before the person took it out to edit it (`indexAfter`); at the end of its kind when left out. */
    queueAfter?: readonly string[];
    text: string;
    /** The files, claimed already; the queue keeps them for the message. */
    files: readonly AttachmentRecord[];
    annotationFiles?: readonly AttachmentRecord[];
    annotations?: QueuedMessage['annotations'];
    quotes?: QueuedMessage['quotes'];
    /** What the agent is told. */
    content: string;
    reply?: QueuedMessage['reply'];
    handoffs?: QueuedMessage['handoffs'];
    handoffDoc?: unknown;
    /** Who wrote it when the person did not (another thread); the stream's `user` item carries it once the agent gets the message. */
    from?: MessageSource;
    /** The person who wrote it, when that is not the owner of the chat. */
    author?: MessageAuthor;
}

/**
 * Whether a chat's orchestrator takes a message at once: its work is over, or it only waits for background work its session keeps open (`isBusyRunStatus`).
 * A message to one whose session is open goes into that session (`RunDriver.launch`), not into a new one.
 */
export function isAtRest(run: Run): boolean {
    return !isBusyRunStatus(run.status);
}

/** What the queue shows for a compact item. */
const COMPACT_TEXT = 'Compact the conversation';

const isCompact = (item: QueuedMessage) => item.command === 'compact';

const promptAttachmentIds = (item: QueuedMessage): string[] => [
    ...(item.annotations ?? []).map(annotation => annotation.screenshotId),
    ...(item.attachments ?? []).map(file => file.id),
];

/** The threads a queued notice reports; none for any other message. */
const noticesOf = (item: QueuedMessage): ThreadNotice[] =>
    item.from?.kind === 'threadNotice' ? item.from.threads : [];

/** A queued notice of `threads`: its one line, what the agent reads, and the entries the stream's card is drawn from. */
const noticeFields = (threads: ThreadNotice[]) => ({
    text: noticeSummary(threads),
    content: noticeContent(threads),
    from: { kind: 'threadNotice' as const, threads },
});

/**
 * How the queue of an orchestrator that is over already waits for a notice that arrives now: held as a Stop or a failure would have held it, since
 * the person decides what comes after those. A run that only rests until the message that stopped it goes (`STOPPED_TO_SEND_REASON`) is not held.
 */
function holdFor(run: Run): QueuePause | undefined {
    if (run.status === 'failed' || run.status === 'interrupted') {
        return 'failed';
    }

    return run.status === 'cancelled' && run.statusReason !== STOPPED_TO_SEND_REASON ? 'stopped' : undefined;
}

/**
 * What the person writes while a chat's orchestrator works waits on the chat (`Chat.queue`), and its bubble reaches the stream only when the agent gets
 * the message. When the orchestrator comes to rest the head of the queue becomes its next turn, ordinary messages one per turn, steers batched first, exactly like a message
 * sent to a chat at rest; Stop and a failed turn hold the queue until the person sends a message from it. A steer joins a pending first prompt, or goes to
 * the running turn as soon as the agent can take one (`RunDriver.steer`). Its bubble is written when it leaves the queue.
 */
export class ChatQueue {
    /** Queued messages whose steer is with the agent: nothing else may hand them over, or drop them, until it answers. */
    private steering = new Set<string>();
    private steeringChats = new Set<string>();

    /** Whether a steer is still being handed over to the agent. */
    hasSteerInFlight(chatId: string): boolean {
        return this.steeringChats.has(chatId);
    }
    /** The steering of each chat, one pass after another, so steers reach the agent in their order and none goes twice. */
    private passes = new Map<string, Promise<void>>();

    constructor(private deps: QueueDeps) {
        deps.runs.onOrchestratorStatus = run => this.onStatus(run);
        deps.driver.onPendingPrompt = (run, work) => this.addSteersToPrompt(run, work);
        deps.driver.onTurnStarted = runId => {
            const chatId = getRun(deps.store.db, runId)?.chatId;

            if (chatId) {
                this.steerAll(chatId);
            }
        };
    }

    /* -------------------------------- Commands -------------------------------- */

    /** Puts a message for the busy orchestrator `run` in the chat's queue, its files kept for it. Call it in the transaction of the command. */
    enqueue(chat: Chat, run: Run, input: QueueInput): QueuedMessage {
        const { store, attachments } = this.deps;
        const item: QueuedMessage = {
            id: newId('que'),
            mode: input.mode,
            text: input.text,
            ...(input.files.length > 0 && { attachments: input.files.map(toAttachment) }),
            ...(input.annotations?.length && { annotations: input.annotations }),
            ...(input.quotes?.length && { quotes: input.quotes }),
            content: input.content,
            ...(input.reply && { reply: input.reply }),
            ...(input.handoffs?.length && { handoffs: input.handoffs }),
            ...(input.handoffs?.length && input.handoffDoc ? { handoffDoc: input.handoffDoc } : {}),
            ...(input.from && { from: input.from }),
            ...(input.author && { author: input.author }),
            createdAt: Date.now(),
        };

        // The files belong to the chat from now on, so the message box can let go of them and the sweep of unsent files leaves them alone.
        attachments.markSent([...(input.annotationFiles ?? []), ...input.files], chat.id, run.id);
        const queue = queueOf(chat);
        const index = input.queueAfter && indexAfter(queue, item.mode, input.queueAfter);

        saveChat(store, withQueue(chat, placeQueued(queue, item, index), chat.queuePaused));

        if (item.mode === 'steer') {
            store.afterCommit(() => {
                if (!input.from) this.deps.runs.limits.retry(run.engine, run.id);
                this.steerAll(chat.id);
            });
        }

        return item;
    }

    /**
     * Puts a notice of threads that stopped (`ThreadNotices`) in the queue of an orchestrator that cannot take it now. It joins the notice that waits
     * there already, the same thread's entry replaced and the others kept in their order, or becomes one at the end of the next turns: one message for
     * all of them. It goes as the next turn when the orchestrator rests, like any queued message; one that is over already (a Stop, a failure, a
     * restart) holds it for the person. Call it in a transaction.
     */
    enqueueNotice(chat: Chat, run: Run, threads: readonly ThreadNotice[]): void {
        const { store } = this.deps;
        const queue = queueOf(chat);
        // A notice the agent is taking as a steer (the person sent it now) is the agent's already.
        const waiting = queue.find(item => item.from?.kind === 'threadNotice' && !this.steering.has(item.id));
        const merged = mergeNotices(waiting ? noticesOf(waiting) : [], threads);
        const next = waiting
            ? queue.map(item => (item.id === waiting.id ? { ...item, ...noticeFields(merged) } : item))
            : placeQueued(queue, { id: newId('que'), mode: 'queue', ...noticeFields(merged), createdAt: Date.now() });
        const paused = chat.queuePaused ?? holdFor(run);

        saveChat(store, withQueue({ ...chat, updatedAt: Date.now() }, next, paused));

        // An orchestrator at rest whose queue flows (a compact item waits for its background work to end, say) takes it with its next settle, which is now.
        if (!paused && isAtRest(run)) {
            // Publish the transaction's events before draining the queue, which emits more events.
            store.afterCommit(() => queueMicrotask(() => this.settle(run)));
        }
    }

    /** Update an undelivered notice in place, retaining its queue position and hold. */
    replaceNotice(chat: Chat, run: Run, notice: ThreadNotice): boolean {
        const item = queueOf(chat).find(
            entry => !this.steering.has(entry.id) && noticesOf(entry).some(old => old.chatId === notice.chatId)
        );
        if (!item) return false;
        const updated = noticesOf(item).map(old => (old.chatId === notice.chatId ? notice : old));
        const next = queueOf(chat).map(entry =>
            entry.id === item.id ? { ...entry, ...noticeFields(updated) } : entry
        );
        saveChat(this.deps.store, withQueue(chat, next, chat.queuePaused));
        if (!chat.queuePaused && chat.archivedAt === undefined && isAtRest(run)) {
            this.deps.store.afterCommit(() => queueMicrotask(() => this.settle(run)));
        }
        return true;
    }

    /** Takes one thread's entry out of the notice that waits in the queue, and the notice with it when it was the last; the parent read that thread itself. */
    dropNotice(chatId: string, threadId: string): void {
        const { store } = this.deps;

        store.tx(() => {
            const chat = getChat(store.db, chatId);
            const queue = chat ? queueOf(chat) : [];
            const item = queue.find(
                entry => !this.steering.has(entry.id) && noticesOf(entry).some(notice => notice.chatId === threadId)
            );

            if (!chat || !item) {
                return;
            }

            const rest = noticesOf(item).filter(notice => notice.chatId !== threadId);
            const next =
                rest.length === 0
                    ? queue.filter(entry => entry.id !== item.id)
                    : queue.map(entry => (entry.id === item.id ? { ...entry, ...noticeFields(rest) } : entry));

            saveChat(store, withQueue(chat, next, chat.queuePaused));
        });
    }

    /**
     * `chat.compact`: runs the agent's own compact command as a turn of the orchestrator with no `user` item, or resets the session into a
     * fresh `session-handoff` when the cache has expired or the provider has no native compact command. A finished orchestrator gets it at once (clearing any queued compact item);
     * one that works or waits for background work gets it at the end of the queue (`QueuedMessage.command`) once finished. Asking again while one waits or
     * compacts already changes nothing. Call it in the transaction of the command.
     */
    compact(chat: Chat, run: Run): void {
        assertChatAvailable(this.deps.store, chat.id);
        const { store, driver, agents } = this.deps;
        const queue = queueOf(chat);

        if (!isTerminalRunStatus(run.status)) {
            if (!queue.some(isCompact) && !driver.isCompacting(run.id)) {
                const item: QueuedMessage = {
                    id: newId('que'),
                    mode: 'queue',
                    command: 'compact',
                    text: COMPACT_TEXT,
                    content: agents.compactCommand(run.engine) ?? COMPACT_TEXT,
                    createdAt: Date.now(),
                };

                saveChat(store, withQueue(chat, placeQueued(queue, item), chat.queuePaused));
            }

            return;
        }

        if (queue.some(isCompact)) {
            saveChat(
                store,
                withQueue(
                    chat,
                    queue.filter(item => !isCompact(item)),
                    chat.queuePaused
                )
            );
        }

        const command = this.nativeCompactCommand(run);
        if (command === undefined) this.assertCompactResetReady(chat.id, run);
        this.startCompact(run, command);
    }

    /** Takes a message out of the queue. Its files go with it, or back to the project unsent with `keepFiles`, for a message box that takes them again. */
    remove(chatId: string, itemId: string, keepFiles = false): Chat {
        const { store, attachments } = this.deps;

        return store.tx(() => {
            const chat = requireChat(store, chatId);
            const item = this.requireItem(chat, itemId);
            const ids = [
                ...(item.attachments ?? []).map(file => file.id),
                ...(item.annotations ?? []).map(annotation => annotation.screenshotId),
            ];

            // The agent may be reading it already; its answer decides whether it stays.
            if (this.steering.has(itemId)) {
                throw conflict('The agent is taking this message now');
            }

            if (keepFiles) {
                attachments.release(ids);
                attachments.restoreQueuedAnnotations(chat.projectId, chatId, item.annotations ?? []);
            } else {
                attachments.discard(ids);
            }

            return saveChat(
                store,
                withQueue(
                    chat,
                    queueOf(chat).filter(entry => entry.id !== itemId),
                    chat.queuePaused
                )
            );
        });
    }

    /** Moves a message to `index` among the messages of its own kind. */
    move(chatId: string, itemId: string, index: number): Chat {
        const { store } = this.deps;

        return store.tx(() => {
            const chat = requireChat(store, chatId);
            const item = this.requireItem(chat, itemId);

            return saveChat(store, withQueue(chat, placeQueued(queueOf(chat), item, index), chat.queuePaused));
        });
    }

    /**
     * Send now. A busy orchestrator gets the message as a steer: it moves to the end of the steers and goes to the running turn when the agent can take it.
     * When the orchestrator is running and its agent cannot take a steer at all (`RunDriver.cannotSteer`), the message would wait for the turn's end however
     * long that is, so Send now is stop and send, which the button says: the message moves to the head of the steers, the turn is ended on purpose
     * (`RunDriver.interrupt`), and the orchestrator's coming to rest gives the message to its next turn. Only the orchestrator's turn ends, and the queue is
     * not paused. One at rest gets the message at once as its next turn, and a paused queue flows again. A compact item steers nothing:
     * while the orchestrator is busy it keeps its place, and at rest it runs once the orchestrator has finished, and is refused while it waits for background work.
     */
    sendNow(chatId: string, itemId: string, stageTurn?: (runId: string) => void): { chatId: string; runId: string } {
        assertChatAvailable(this.deps.store, chatId);
        const { store, runs, driver } = this.deps;

        return store.tx(() => {
            const chat = requireChat(store, chatId);
            const item = this.requireItem(chat, itemId);
            const run = runs.require(chat.orchestratorRunId as string);
            requireEnabled(this.deps.agents, run.engine);
            store.afterCommit(() => runs.limits.retry(run.engine, run.id));

            if (!isAtRest(run)) {
                if (isCompact(item)) {
                    return { chatId, runId: run.id };
                }

                const stops = run.status === 'running' && driver.cannotSteer(run.id);

                // Sending a message from a held queue is what lets it flow again, as at rest. Stop and send puts it ahead of the steers that waited for the turn's end.
                if (item.mode !== 'steer' || chat.queuePaused || stops) {
                    saveChat(
                        store,
                        withQueue(
                            chat,
                            placeQueued(queueOf(chat), { ...item, mode: 'steer' }, stops ? 0 : undefined),
                            undefined
                        )
                    );
                }

                // A turn that cannot be ended (it ended on its own meanwhile) leaves the message to the steering pass, which settles the queue as the run rests.
                store.afterCommit(() => {
                    if (!stops || !driver.interrupt(run.id)) {
                        this.steerAll(chat.id);
                    }
                });

                return { chatId, runId: run.id };
            }

            if (this.steering.has(item.id)) {
                throw conflict('The agent is taking this message now');
            }

            // Like `chat.compact`, it is not activity: the chat keeps its place.
            if (isCompact(item)) {
                // At rest but not finished: the session waits for background work, and the command must be a turn of its own.
                if (!run.sessionId || !isTerminalRunStatus(run.status) || sessionReconstructionPrefix(run.sessionId)) {
                    throw conflict(
                        'The orchestrator is waiting for background work. Compact the chat when it has finished'
                    );
                }
                const command = this.nativeCompactCommand(run);
                if (command === undefined) this.assertCompactResetReady(chat.id, run);
                this.dispatchCompact(chat, run, item, command);

                return { chatId, runId: run.id };
            }

            // Writing to a chat brings it back from the archive, as `chat.send` does.
            const { archivedAt: _, ...rest } = chat;

            this.dispatch({ ...rest, updatedAt: Date.now() }, run, item, [item], stageTurn);

            return { chatId, runId: run.id };
        });
    }

    /** Holds the queue until the person sends a message from it. An empty queue has nothing to hold. Call it in the transaction that stopped the work. */
    pause(chatId: string, reason: QueuePause): void {
        const { store } = this.deps;

        store.tx(() => {
            const chat = getChat(store.db, chatId);

            if (chat && queueOf(chat).length > 0 && chat.queuePaused === undefined) {
                saveChat(store, { ...chat, queuePaused: reason });
            }
        });
    }

    /** After a restart: an orchestrator that came to rest just before the daemon stopped still owes its queue the next turn. */
    resumePending(): void {
        for (const chatId of chatIdsWithQueue(this.deps.store.db)) {
            const chat = getChat(this.deps.store.db, chatId);
            const run = chat?.orchestratorRunId ? getRun(this.deps.store.db, chat.orchestratorRunId) : undefined;

            if (run && isAtRest(run)) {
                this.settle(run);
            }
        }
    }

    /* --------------------------------- Turns ---------------------------------- */

    private onStatus(run: Run): void {
        if (isAtRest(run)) {
            this.settle(run);
        }
        // Back at work, after a question was answered (it goes through `queued`), a reset or a retry: the turn can take what was steered meanwhile.
        // A turn that only starts has no session yet; `onTurnStarted` steers it once it has.
        else if (run.status === 'running' && run.chatId) {
            this.steerAll(run.chatId);
        }
    }

    /**
     * The orchestrator came to rest. Steers it did not take become the next turns, a failed turn holds the queue, and a queue that is not held gives the
     * orchestrator its head as the next turn. While a steer is with the agent nothing goes: its answer settles the queue again.
     */
    private settle(run: Run): void {
        const { store } = this.deps;

        store.tx(() => {
            const chat = run.chatId ? getChat(store.db, run.chatId) : undefined;
            const current = getRun(store.db, run.id);
            const queue = chat ? queueOf(chat) : [];

            if (
                !chat ||
                chatRemovalReserved(store, chat.id) ||
                !current ||
                chat.orchestratorRunId !== run.id ||
                !isAtRest(current) ||
                queue.length === 0
            ) {
                return;
            }

            // A run that ended on an error, or that the daemon lost in a restart, did not do what the queue was written after: the person decides.
            const paused =
                chat.queuePaused ??
                (current.status === 'failed' ||
                current.status === 'interrupted' ||
                !this.deps.agents.isEnabled(current.engine)
                    ? 'failed'
                    : undefined);

            // A steer still with the agent settles the queue again when it is answered. The hold is written now all the same, or a message the person
            // sends meanwhile would start a turn that the held messages (and that steer) then flow into.
            if (queue.some(item => this.steering.has(item.id))) {
                if (paused !== chat.queuePaused) {
                    saveChat(store, withQueue(chat, queue, paused));
                }

                return;
            }
            const settled = withQueue(chat, settleSteers(queue), paused);
            // One item per turn, in order. A compact item waits for an orchestrator that can compact (finished, its session over), and the messages
            // behind it go first meanwhile.
            const compactCommand = !paused && queue.some(isCompact) ? this.nativeCompactCommand(current) : undefined;
            const next = paused
                ? undefined
                : queueOf(settled).find(item => !isCompact(item) || this.canCompact(current, compactCommand));

            if (next && isCompact(next)) {
                this.dispatchCompact(settled, current, next, compactCommand);
            } else if (next) {
                const steers = queue.filter(item => item.mode === 'steer');
                // If the turn ended before it could take the steers, deliver them together in the next turn.
                const batch = current.status !== 'cancelled' && steers[0]?.id === next.id ? steers : [next];
                this.dispatch(settled, current, next, batch);
            }
            // A queue that does not move is written only when this changes it (every start of the daemon settles it again): it starts to hold, or steers
            // become next turns.
            else if (paused !== chat.queuePaused || queue.some(item => item.mode === 'steer')) {
                saveChat(store, settled);
            }
        });
    }

    /**
     * Gives the orchestrator a queued message as its next turn, as `chat.send` does for a chat at rest: the person's bubble, then the turn.
     * Sending a message from the queue is what lets a paused one flow again.
     */
    private dispatch(
        chat: Chat,
        run: Run,
        item: QueuedMessage,
        batch = [item],
        stageTurn?: (runId: string) => void
    ): void {
        const { store, runs, driver } = this.deps;
        const ids = new Set(batch.map(entry => entry.id));

        const updatedChat = saveChat(
            store,
            withQueue(
                chat,
                queueOf(chat).filter(entry => !ids.has(entry.id)),
                undefined
            )
        );

        const messages = batch.map(entry => appendItem(store, run.id, userItemOf(entry)));

        // A turn that stop and send ended: the agent is told it did not end it itself.
        const stopped = run.status === 'cancelled' && run.statusReason === STOPPED_TO_SEND_REASON;
        const content = batch.map(entry => entry.content).join('\n\n');
        const turn = prepareResumeTurn(
            store,
            updatedChat,
            run,
            stopped ? `${STOPPED_TURN_MESSAGE}\n\n${content}` : content,
            {
                dataDir: this.deps.dataDir,
                attachments: batch.flatMap(promptAttachmentIds),
            }
        );

        runs.resume(run.id, turn.prompt, turn.attachments, messages.length === 1 && !stopped ? messages[0] : undefined);
        // Only an explicit Send now on a resting run carries the initiating command's authority.
        stageTurn?.(run.id);
        driver.launch(run.id);
    }

    /**
     * Whether the orchestrator can take a compact turn or handoff reset now: it has an active session and has finished. One that waits for background work
     * has its session open, and compaction must happen outside it.
     */
    private canCompact(run: Run, command: string | undefined): boolean {
        if (!run.sessionId || !isTerminalRunStatus(run.status) || sessionReconstructionPrefix(run.sessionId)) {
            return false;
        }
        if (command !== undefined) {
            return true;
        }

        return canHandOff(run) && (!run.chatId || !hasPendingChatChange(this.deps.store, run.chatId));
    }

    private nativeCompactCommand(run: Run): string | undefined {
        return isPromptCacheCold(this.deps, run, Date.now()) ? undefined : this.deps.agents.compactCommand(run.engine);
    }

    private assertCompactResetReady(chatId: string, run: Run): void {
        const { store, driver } = this.deps;
        assertNoPendingChatChange(store, chatId);
        if (!canHandOff(run) || !driver.canHandOffSession(run.id)) {
            throw conflict('Wait for the current turn to finish or stop it before compacting');
        }
    }

    private dispatchCompact(chat: Chat, run: Run, item: QueuedMessage, command: string | undefined): void {
        const remaining = queueOf(chat).filter(entry => entry.id !== item.id);
        saveChat(this.deps.store, withQueue(chat, remaining, undefined));
        const reset = this.startCompact(run, command);
        if (reset && remaining.length > 0) this.settle(reset);
    }

    private startCompact(run: Run, command: string | undefined): Run | undefined {
        const { store, runs, driver } = this.deps;
        if (command !== undefined) {
            runs.resume(run.id, command);
            driver.launch(run.id);
            return;
        }

        store.afterCommit(() => {
            // The driver serializes the next launch with the closing flight. Shutdown can cancel the wait.
            void driver.closeIdleSession(run.id)?.catch(() => undefined);
        });
        return resetSessionForCompact(this.deps, run);
    }

    /* -------------------------------- Steering -------------------------------- */

    /** Send the pending prompt and its steers together so a steer cannot replace a prompt that has just been sent. */
    private addSteersToPrompt(run: Run, work: RunWork): PendingPrompt | undefined {
        const { store } = this.deps;
        const chat = run.chatId ? getChat(store.db, run.chatId) : undefined;
        if (!chat || chat.orchestratorRunId !== run.id || chat.queuePaused || this.hasSteerInFlight(chat.id)) {
            return undefined;
        }

        const items = queueOf(chat).filter(item => item.mode === 'steer');
        if (items.length === 0) return undefined;

        const nextPrompt = [work.nextPrompt, ...items.map(item => item.content)].join('\n\n');
        const nextAttachments = [...(work.nextAttachments ?? []), ...items.flatMap(promptAttachmentIds)];
        return {
            work: { ...work, nextPrompt, nextAttachments },
            reserve: () => {
                const release = this.holdSteers(chat.id, items);
                return delivered => {
                    try {
                        if (delivered) store.tx(() => this.taken(chat.id, run.id, items));
                    } finally {
                        release();
                    }
                    if (!delivered) this.settleIfAtRest(run.id);
                };
            },
        };
    }

    private holdSteers(chatId: string, items: QueuedMessage[]): () => void {
        for (const item of items) this.steering.add(item.id);
        this.steeringChats.add(chatId);
        return () => {
            for (const item of items) this.steering.delete(item.id);
            this.steeringChats.delete(chatId);
            this.deps.store.activitySettled();
        };
    }

    /**
     * Hands a live-only steer (such as a worktree board broadcast) directly to an active running session without queueing it.
     * Serialized with `steerPass` on the same chat. Never wakes idle, waiting, paused, or non-steerable chats.
     */
    steerLive(
        chatId: string,
        runId: string,
        input: { text: string; content: string; from: MessageSource }
    ): Promise<boolean> {
        const previous = this.passes.get(chatId) ?? Promise.resolve();
        let accepted = false;
        const pass: Promise<void> = previous
            .then(async () => {
                const { store, driver } = this.deps;
                const eligible = store.read(() => {
                    const chat = getChat(store.db, chatId);
                    if (
                        !chat ||
                        chat.archivedAt !== undefined ||
                        chat.queuePaused !== undefined ||
                        chat.orchestratorRunId !== runId ||
                        chatRemovalReserved(store, chat.id)
                    ) {
                        return false;
                    }
                    const run = getRun(store.db, runId);
                    return Boolean(
                        run && !isAtRest(run) && shownRunStatus(run) === 'running' && !driver.cannotSteer(runId)
                    );
                });
                if (!eligible || this.hasSteerInFlight(chatId)) return;

                this.steeringChats.add(chatId);
                try {
                    accepted = await driver.steer(runId, input.content, () => {
                        appendItem(store, runId, {
                            kind: 'user',
                            text: input.text,
                            from: input.from,
                        });
                    });
                } finally {
                    this.steeringChats.delete(chatId);
                    store.activitySettled();
                }
            })
            .catch(error => {
                console.warn(`[clowdy] live steer for chat ${chatId} failed: ${errorMessage(error)}`);
            })
            .finally(() => {
                if (this.passes.get(chatId) === pass) {
                    this.passes.delete(chatId);
                }
            });

        this.passes.set(chatId, pass);
        return pass.then(() => accepted);
    }

    /** Starts a pass over the chat's steers, behind the one that may be running. */
    private steerAll(chatId: string): void {
        const previous = this.passes.get(chatId) ?? Promise.resolve();
        const pass: Promise<void> = previous
            .then(() => this.steerPass(chatId))
            .catch(error =>
                console.error(`[clowdy] steering the queue of chat ${chatId} failed: ${errorMessage(error)}`)
            )
            .finally(() => {
                if (this.passes.get(chatId) === pass) {
                    this.passes.delete(chatId);
                }
            });

        this.passes.set(chatId, pass);
    }

    /**
     * Hands the queue's pending steers to the running turn as one ordered prompt. If refused, the batch and every steer after it
     * keeps its place for the next turn. The orchestrator may have come to rest while a steer was out, which the queue did not settle then; it does now.
     */
    private async steerPass(chatId: string): Promise<void> {
        if (this.hasSteerInFlight(chatId)) return;
        const { store, driver } = this.deps;
        let runId: string | undefined;

        for (;;) {
            const chat = getChat(store.db, chatId);
            // A held queue steers nothing: a turn the person started by hand after a Stop or a failure gets only what they send now.
            const items = chat && !chat.queuePaused ? queueOf(chat).filter(entry => entry.mode === 'steer') : [];

            runId = chat?.orchestratorRunId;

            if (!runId || items.length === 0) {
                break;
            }

            const release = this.holdSteers(chatId, items);

            let taken = false;
            const target = runId;

            try {
                taken = await driver.steer(
                    target,
                    items.map(item => item.content).join('\n\n'),
                    () => this.taken(chatId, target, items),
                    items.flatMap(promptAttachmentIds)
                );
            } finally {
                release();
            }

            if (!taken) {
                break;
            }
        }

        if (runId) this.settleIfAtRest(runId);
    }

    private settleIfAtRest(runId: string): void {
        const run = getRun(this.deps.store.db, runId);
        if (run && isAtRest(run)) {
            this.settle(run);
        }
    }

    /** The agent took the batch: all its items leave the queue atomically, retaining their individual stream bubbles. */
    private taken(chatId: string, runId: string, items: QueuedMessage[]): void {
        const { store } = this.deps;
        const chat = requireChat(store, chatId);
        const ids = new Set(items.map(item => item.id));

        saveChat(
            store,
            withQueue(
                chat,
                queueOf(chat).filter(entry => !ids.has(entry.id)),
                chat.queuePaused
            )
        );
        for (const item of items) appendItem(store, runId, userItemOf(item));
    }

    private requireItem(chat: Chat, itemId: string): QueuedMessage {
        const item = queueOf(chat).find(entry => entry.id === itemId);

        if (!item) {
            throw notFound('Queued message', itemId);
        }

        return item;
    }
}
