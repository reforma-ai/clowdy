import { defaultAutopilotContinueTasks, isBlockedLabel, isTerminalRunStatus } from '@clowdy/protocol';

import { getChatOwner } from '../actor';
import { BackendTaskClient, type BackendTaskLink, backendLinkOf, workerStoreFor } from '../backend/client';
import { getChat, listChildChats } from '../db/chats';
import { getRun } from '../db/runs';
import { countWorkflowRuns } from '../db/workflowRuns';
import { queueOf } from '../domain/queue';
import { errorMessage } from '../errors';
import { waitsForCi } from './ciRuns';
import { sendMessage } from './messages';

import type {
    AutopilotLevel,
    BackendTask,
    BackendTaskBoard,
    Chat,
    ChatMode,
    MessageSource,
    Run,
    RunStatus,
    TaskStatusCategory,
} from '@clowdy/protocol';
import type { MessageDeps } from './messages';

/** How many times in a row the daemon nudges a stopped Manual (`off`) orchestrator when open-task continuation is turned on. */
export const MANUAL_MAX_CONTINUES = 1;

/** How many times in a row the daemon nudges a stopped Copilot (`safe`) orchestrator. */
export const SAFE_MAX_CONTINUES = 1;

/** How many times in a row the daemon nudges a stopped full Autopilot (`full`) orchestrator before leaving it to the user. */
export const MAX_CONTINUES = 3;

export function maxContinuesForLevel(level: AutopilotLevel | undefined, continueTasks?: boolean): number {
    const enabled = continueTasks ?? level !== 'off';
    if (!enabled) return 0;
    if (level === 'off') return MANUAL_MAX_CONTINUES;
    if (level === 'safe') return SAFE_MAX_CONTINUES;
    return MAX_CONTINUES;
}

/** A task linked to the chat, as the decision reads it. */
export interface LinkedTask {
    key: string;
    category: TaskStatusCategory;
    /** It carries the `Blocked` label: it waits for the person. */
    blocked: boolean;
}

export interface ContinueInput {
    mode: ChatMode;
    /** The chat is a thread of another chat: only the chat the person started is continued. */
    thread: boolean;
    archived: boolean;
    /** The orchestrator's status; only a turn that ended on its own (`succeeded`) is continued. */
    status: RunStatus;
    /** A thread of the chat still works, or a workflow run it started does: its workers may not have started yet, and the chat is told when the run ends. */
    threadsWorking: boolean;
    /** The chat's queue holds a message or is held: the queue decides what comes next. */
    queued: boolean;
    tasks: readonly LinkedTask[];
    /** Active Autopilot level for the chat (`off`/`safe` cap at 1 continuation when enabled, `full` at 3). */
    level?: AutopilotLevel;
    /** Whether automatic continuation on open linked tasks is enabled for this chat's mode. */
    continueTasks?: boolean;
    /** The nudges sent since the person last wrote or the tasks last changed. */
    sent: number;
}

export type ContinueDecision = { send: false } | { send: true; keys: string[] };

/** A nudge as it is stored, with the count and the tasks it goes with. */
interface ContinueMessage {
    text: string;
    from: MessageSource;
    sent: number;
    state: string;
}

type CompletedTurn = Pick<Run, 'id' | 'finishedAt'>;

/** The tasks that still have work for the agent: to do or in progress, and not waiting for the person. */
export function openWork(tasks: readonly LinkedTask[]): LinkedTask[] {
    return tasks.filter(task => (task.category === 'todo' || task.category === 'active') && !task.blocked);
}

/**
 * Whether the daemon nudges an Autopilot orchestrator whose turn just ended. It does when the turn ended on its own with open work linked to the chat and
 * nothing explains the stop: no question or approval, usage limit, failure, Stop, working thread or waiting message, and fewer than `MAX_CONTINUES` nudges
 * in a row.
 */
export function decideContinue(input: ContinueInput): ContinueDecision {
    const open = openWork(input.tasks);
    const enabled = input.continueTasks ?? (input.mode === 'autopilot' && input.level !== 'off');
    const effectiveLevel: AutopilotLevel = input.level ?? (input.mode === 'default' ? 'off' : 'full');
    const cap = enabled ? maxContinuesForLevel(effectiveLevel, true) : 0;

    if (
        !enabled ||
        input.thread ||
        input.archived ||
        input.status !== 'succeeded' ||
        input.threadsWorking ||
        input.queued ||
        input.sent >= cap ||
        open.length === 0
    ) {
        return { send: false };
    }

    return { send: true, keys: open.map(task => task.key) };
}

/** What the orchestrator is told. */
export function continueText(keys: readonly string[]): string {
    return `Your tasks ${keys.join(', ')} are still open. Read them and follow any plan references before resuming. Continue ready work and keep assigned stages with their threads. Mark a task Blocked with a comment if it waits on the user.`;
}

/**
 * Nudges an Autopilot orchestrator that stopped with open tasks (`decideContinue`). It hears of each end of a turn through the status hook of the
 * orchestrator's run and sends the nudge as a message from `autopilot`, which starts the next turn at once. The counter and task fingerprint are stored
 * with the message. They reset when the person writes (`personWrote`) or when a linked task changed since the last nudge.
 */
export class Autopilot {
    private stopped = false;

    /** Built after the thread notices, whose status hook it extends. */
    constructor(private deps: MessageDeps) {
        const previous = deps.runs.onOrchestratorStatus;
        const previousInTransaction = deps.runs.onOrchestratorStatusInTransaction;
        deps.runs.onOrchestratorStatusInTransaction = run => {
            previousInTransaction(run);
            if (run.chatId) {
                deps.store.db
                    .query('UPDATE chats SET autopilot_pending = ? WHERE id = ?')
                    .run(run.status === 'succeeded' ? 1 : 0, run.chatId);
            }
        };

        deps.runs.onOrchestratorStatus = run => {
            previous(run);

            if (run.status === 'succeeded' && run.chatId) {
                const chatId = run.chatId;

                // After the transaction and the queue's own settle: a message that waited in the queue has the next turn already.
                deps.store.afterCommit(() => queueMicrotask(() => this.consider(chatId, run)));
            }
        };
    }

    stop(): void {
        this.stopped = true;
    }

    /** Reconsider completed turns whose post-commit decision was interrupted by a restart. */
    recover(): void {
        const rows = this.deps.store.db
            .query(
                `SELECT chats.id AS chatId, runs.id, runs.finished_at AS finishedAt
                 FROM chats JOIN runs ON runs.id = chats.orchestrator_run_id
                 WHERE chats.autopilot_pending = 1 AND runs.status = 'succeeded'`
            )
            .all() as { chatId: string; id: string; finishedAt: number | null }[];
        for (const { chatId, id, finishedAt } of rows)
            this.consider(chatId, { id, finishedAt: finishedAt ?? undefined });
    }

    /** The person wrote to the chat: the count starts over. */
    personWrote(chatId: string): void {
        this.deps.store.db
            .query('UPDATE chats SET autopilot_streak_count = 0, autopilot_streak_tasks = NULL WHERE id = ?')
            .run(chatId);
    }

    private pendingTurn(chatId: string, ended: CompletedTurn): { chat: Chat; run: Run } | undefined {
        const { db } = this.deps.store;
        const chat = getChat(db, chatId);
        const run = getRun(db, ended.id);
        // The orchestrator keeps its ID across turns, including while an older task lookup finishes.
        if (
            chat?.orchestratorRunId !== ended.id ||
            run?.status !== 'succeeded' ||
            run.finishedAt !== ended.finishedAt
        ) {
            return undefined;
        }
        if (!db.query('SELECT 1 FROM chats WHERE id = ? AND autopilot_pending = 1').get(chatId)) return undefined;
        return { chat, run };
    }

    private clearPending(chatId: string): void {
        const { store } = this.deps;
        store.db.query('UPDATE chats SET autopilot_pending = 0 WHERE id = ?').run(chatId);
        store.afterCommit(store.activitySettled);
    }

    private finishWithoutContinuation(chatId: string, ended: CompletedTurn): void {
        this.deps.store.tx(() => {
            if (this.pendingTurn(chatId, ended)) this.clearPending(chatId);
        });
    }

    private consider(chatId: string, ended: CompletedTurn): void {
        if (this.stopped) return;
        const { store, dataDir } = this.deps;
        let fallback: ContinueMessage | undefined;

        try {
            const turn = this.pendingTurn(chatId, ended);
            if (!turn) return;
            const policy = this.deps.runs.policyOf(turn.run);
            const continueEnabled = policy.continueTasks ?? defaultAutopilotContinueTasks(policy.level);
            if (
                !continueEnabled ||
                turn.chat.parentChatId ||
                turn.chat.automationRunId !== undefined ||
                turn.chat.archivedAt !== undefined
            ) {
                this.finishWithoutContinuation(chatId, ended);
                return;
            }

            const linked = store.read(() => {
                const { chat } = turn;
                if (!dataDir) return undefined;
                const link = backendLinkOf(dataDir, chat.projectId);
                if (!link) return undefined;
                const ownerUserId = getChatOwner(store.db, chatId)?.userId;
                const worker = workerStoreFor(dataDir);
                const membership = worker.linkOf(chat.projectId)?.membership;
                const localTaskIds = membership ? worker.localTasks(membership.backendId, chatId) : [];
                return { link, ownerUserId, localTaskIds };
            });

            if (linked) {
                void this.considerBackend(chatId, ended, linked);
                return;
            }

            this.finishWithoutContinuation(chatId, ended);
        } catch (error) {
            this.continuationFailed(chatId, ended, error, fallback);
        }
    }

    private async considerBackend(
        chatId: string,
        ended: CompletedTurn,
        context: { link: BackendTaskLink; ownerUserId?: string; localTaskIds: string[] }
    ): Promise<void> {
        if (this.stopped) return;
        const { store } = this.deps;
        let fallback: ContinueMessage | undefined;

        try {
            const client = new BackendTaskClient(context.link, {
                chatId,
                ...(context.ownerUserId && { ownerUserId: context.ownerUserId }),
            });
            const board = await client.request<BackendTaskBoard>('GET', '/tasks');
            if (this.stopped) return;
            const linkedIds = new Set(context.localTaskIds);
            if (linkedIds.size === 0) {
                const remoteLinked = await client
                    .request<BackendTask[]>('GET', `/chats/${encodeURIComponent(chatId)}/tasks`)
                    .catch(() => [] as BackendTask[]);
                if (this.stopped) return;
                for (const item of remoteLinked) linkedIds.add(item.id);
            }
            const statusCategory = new Map(board.statuses.map(s => [s.id, s.category]));
            const blockedLabelIds = new Set(board.labels.filter(isBlockedLabel).map(label => label.id));
            const tasks: LinkedTask[] = board.tasks
                .filter(task => task.archivedAt === null && linkedIds.has(task.id))
                .flatMap(task => {
                    const category = statusCategory.get(task.statusId);
                    if (!category) return [];
                    return [
                        {
                            key: task.key,
                            category,
                            blocked: task.labelIds.some(labelId => blockedLabelIds.has(labelId)),
                        },
                    ];
                });

            store.tx(() => {
                const turn = this.pendingTurn(chatId, ended);
                if (!turn) return;
                fallback = this.applyDecision(turn.chat, turn.run, tasks, info => {
                    fallback = info;
                });
            });
        } catch (error) {
            this.continuationFailed(chatId, ended, error, fallback);
        }
    }

    private continuationFailed(
        chatId: string,
        ended: CompletedTurn,
        error: unknown,
        fallback: ContinueMessage | undefined
    ): void {
        if (this.stopped) return;
        console.error(`[clowdy] continuing chat ${chatId} failed: ${errorMessage(error)}`);
        if (fallback) {
            this.holdFallback(chatId, ended, fallback);
            return;
        }
        try {
            // With no continuation to deliver, let the successful turn publish its completion.
            this.finishWithoutContinuation(chatId, ended);
        } catch (settleError) {
            console.error(`[clowdy] settling completion for chat ${chatId} failed: ${errorMessage(settleError)}`);
        }
    }

    private applyDecision(
        chat: Chat,
        run: Run,
        tasks: readonly LinkedTask[],
        setFallback: (info: ContinueMessage) => void
    ): ContinueMessage | undefined {
        const { store } = this.deps;
        const chatId = chat.id;
        this.clearPending(chatId);

        // A change of any linked task since the last nudge is progress: the count starts over.
        const state = tasks.map(task => `${task.key}:${task.category}:${task.blocked}`).join(',');
        const streak = store.db
            .query('SELECT autopilot_streak_count AS sent, autopilot_streak_tasks AS tasks FROM chats WHERE id = ?')
            .get(chatId) as { sent: number; tasks: string | null };
        const sent = streak.tasks === state ? streak.sent : 0;
        const policy = this.deps.runs.policyOf(run);
        const continueTasks = policy.continueTasks ?? defaultAutopilotContinueTasks(policy.level);
        const decision = decideContinue({
            mode: chat.mode,
            thread: Boolean(chat.parentChatId),
            archived: chat.archivedAt !== undefined,
            status: run.status,
            threadsWorking:
                listChildChats(store.db, chatId).some(thread => {
                    const threadRun = thread.orchestratorRunId ? getRun(store.db, thread.orchestratorRunId) : undefined;

                    return !threadRun || !isTerminalRunStatus(threadRun.status);
                }) ||
                countWorkflowRuns(store.db, { originChatId: chatId, states: ['queued', 'running'] }) > 0 ||
                waitsForCi(store, chat),
            queued: queueOf(chat).length > 0 || chat.queuePaused !== undefined,
            tasks,
            level: policy.level,
            continueTasks,
            sent,
        });

        if (!decision.send) {
            return undefined;
        }

        store.db
            .query('UPDATE chats SET autopilot_streak_count = ?, autopilot_streak_tasks = ? WHERE id = ?')
            .run(sent + 1, state, chatId);
        const text = continueText(decision.keys);
        const from: MessageSource = { kind: 'autopilot', reason: { kind: 'tasks', keys: decision.keys } };
        const fallback = { text, from, sent: sent + 1, state };
        setFallback(fallback);
        if (!this.deps.agents.isEnabled(run.engine)) {
            this.deps.queue.enqueue(chat, run, {
                text,
                content: text,
                mode: 'queue',
                files: [],
                from,
            });
            this.deps.queue.pause(chatId, 'failed');
        } else {
            sendMessage(this.deps, chatId, { text, mode: 'queue', from });
        }
        return fallback;
    }

    private holdFallback(chatId: string, ended: CompletedTurn, fallback: ContinueMessage): void {
        const { store } = this.deps;
        try {
            const { text, from, sent, state } = fallback;
            store.tx(() => {
                const turn = this.pendingTurn(chatId, ended);
                if (!turn) return;
                const { chat, run } = turn;
                if (chat.archivedAt !== undefined || chat.queuePaused || queueOf(chat).length) return;
                this.deps.queue.enqueue(chat, run, {
                    text,
                    content: text,
                    mode: 'queue',
                    files: [],
                    from,
                });
                this.deps.queue.pause(chatId, 'failed');
                store.db
                    .query(
                        'UPDATE chats SET autopilot_pending = 0, autopilot_streak_count = ?, autopilot_streak_tasks = ? WHERE id = ?'
                    )
                    .run(sent, state, chatId);
                store.afterCommit(store.activitySettled);
            });
        } catch (holdError) {
            console.error(`[clowdy] preserving continuation for chat ${chatId} failed: ${errorMessage(holdError)}`);
        }
    }
}
