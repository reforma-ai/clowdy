import { isBlockedLabel, isTerminalRunStatus } from '@clowdy/protocol';

import { getChatOwner } from '../actor';
import { BackendTaskClient, type BackendTaskLink, backendLinkOf, workerStoreFor } from '../backend/client';
import { getChat, listChildChats, taskIdsOfChat } from '../db/chats';
import { getRun } from '../db/runs';
import { listLabels } from '../db/taskLabels';
import { getTask } from '../db/tasks';
import { countWorkflowRuns } from '../db/workflowRuns';
import { queueOf } from '../domain/queue';
import { categoryOf } from '../domain/tasks';
import { errorMessage } from '../errors';
import { sendMessage } from './messages';

import type {
    BackendTask,
    BackendTaskBoard,
    Chat,
    ChatMode,
    Run,
    RunStatus,
    TaskStatusCategory,
} from '@clowdy/protocol';
import type { MessageDeps } from './messages';

/** How many times in a row the daemon nudges a stopped orchestrator before it leaves the chat to the person. */
export const MAX_CONTINUES = 3;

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
    /** The nudges sent since the person last wrote or the tasks last changed. */
    sent: number;
}

export type ContinueDecision = { send: false } | { send: true; keys: string[] };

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

    if (
        input.mode !== 'autopilot' ||
        input.thread ||
        input.archived ||
        input.status !== 'succeeded' ||
        input.threadsWorking ||
        input.queued ||
        input.sent >= MAX_CONTINUES ||
        open.length === 0
    ) {
        return { send: false };
    }

    return { send: true, keys: open.map(task => task.key) };
}

/** What the orchestrator is told. */
export function continueText(keys: readonly string[]): string {
    return `Your tasks ${keys.join(', ')} are still open. Continue, or mark a task Blocked with a comment if it waits on user.`;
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
                deps.store.afterCommit(() => queueMicrotask(() => this.consider(chatId, run.id)));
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
                'SELECT id, orchestrator_run_id AS runId FROM chats WHERE autopilot_pending = 1 AND orchestrator_run_id IS NOT NULL'
            )
            .all() as { id: string; runId: string }[];
        for (const row of rows) this.consider(row.id, row.runId);
    }

    /** The person wrote to the chat: the count starts over. */
    personWrote(chatId: string): void {
        this.deps.store.db
            .query('UPDATE chats SET autopilot_streak_count = 0, autopilot_streak_tasks = NULL WHERE id = ?')
            .run(chatId);
    }

    private consider(chatId: string, runId: string): void {
        if (this.stopped) return;
        const { store, dataDir } = this.deps;
        let fallback: { text: string; sent: number; state: string } | undefined;

        try {
            const linked = store.read(() => {
                const chat = getChat(store.db, chatId);
                const run = getRun(store.db, runId);
                if (!chat || !run || chat.orchestratorRunId !== runId || !dataDir) return undefined;
                const link = backendLinkOf(dataDir, chat.projectId);
                if (!link) return undefined;
                const ownerUserId = getChatOwner(store.db, chatId)?.userId;
                const worker = workerStoreFor(dataDir);
                const membership = worker.linkOf(chat.projectId)?.membership;
                const localTaskIds = membership ? worker.localTasks(membership.backendId, chatId) : [];
                return { link, ownerUserId, localTaskIds };
            });

            if (linked) {
                void this.considerBackend(chatId, runId, linked);
                return;
            }

            store.tx(() => {
                const chat = getChat(store.db, chatId);
                const run = getRun(store.db, runId);

                if (!chat || !run || chat.orchestratorRunId !== runId) {
                    return;
                }
                const pending = store.db.query('SELECT autopilot_pending FROM chats WHERE id = ?').get(chatId) as {
                    autopilot_pending: number;
                } | null;
                if (!pending?.autopilot_pending) return;

                const labels = listLabels(store.db, chat.projectId);
                const blocked = new Set(labels.filter(isBlockedLabel).map(label => label.id));
                const tasks = taskIdsOfChat(store.db, chatId).flatMap(id => {
                    const task = getTask(store.db, id);

                    return task && task.archivedAt === undefined
                        ? [
                              {
                                  key: task.key,
                                  category: categoryOf(store, task),
                                  blocked: (task.labelIds ?? []).some(labelId => blocked.has(labelId)),
                              },
                          ]
                        : [];
                });
                fallback = this.applyDecision(chat, run, tasks, info => {
                    fallback = info;
                });
            });
        } catch (error) {
            console.error(`[clowdy] continuing chat ${chatId} failed: ${errorMessage(error)}`);
            if (fallback) this.holdFallback(chatId, runId, fallback);
        }
    }

    private async considerBackend(
        chatId: string,
        runId: string,
        context: { link: BackendTaskLink; ownerUserId?: string; localTaskIds: string[] }
    ): Promise<void> {
        if (this.stopped) return;
        const { store } = this.deps;
        let fallback: { text: string; sent: number; state: string } | undefined;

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
                const chat = getChat(store.db, chatId);
                const run = getRun(store.db, runId);
                if (!chat || !run || chat.orchestratorRunId !== runId) return;
                const pending = store.db.query('SELECT autopilot_pending FROM chats WHERE id = ?').get(chatId) as {
                    autopilot_pending: number;
                } | null;
                if (!pending?.autopilot_pending) return;
                fallback = this.applyDecision(chat, run, tasks, info => {
                    fallback = info;
                });
            });
        } catch (error) {
            console.error(`[clowdy] continuing chat ${chatId} failed: ${errorMessage(error)}`);
            if (fallback) this.holdFallback(chatId, runId, fallback);
        }
    }

    private applyDecision(
        chat: Chat,
        run: Run,
        tasks: readonly LinkedTask[],
        setFallback: (info: { text: string; sent: number; state: string }) => void
    ): { text: string; sent: number; state: string } | undefined {
        const { store } = this.deps;
        const chatId = chat.id;
        store.db.query('UPDATE chats SET autopilot_pending = 0 WHERE id = ?').run(chatId);
        store.afterCommit(store.activitySettled);

        // A change of any linked task since the last nudge is progress: the count starts over.
        const state = tasks.map(task => `${task.key}:${task.category}:${task.blocked}`).join(',');
        const streak = store.db
            .query('SELECT autopilot_streak_count AS sent, autopilot_streak_tasks AS tasks FROM chats WHERE id = ?')
            .get(chatId) as { sent: number; tasks: string | null };
        const sent = streak.tasks === state ? streak.sent : 0;
        const decision = decideContinue({
            mode: chat.mode,
            thread: Boolean(chat.parentChatId),
            archived: chat.archivedAt !== undefined,
            status: run.status,
            threadsWorking:
                listChildChats(store.db, chatId).some(thread => {
                    const threadRun = thread.orchestratorRunId ? getRun(store.db, thread.orchestratorRunId) : undefined;

                    return !threadRun || !isTerminalRunStatus(threadRun.status);
                }) || countWorkflowRuns(store.db, { originChatId: chatId, states: ['queued', 'running'] }) > 0,
            queued: queueOf(chat).length > 0 || chat.queuePaused !== undefined,
            tasks,
            sent,
        });

        if (!decision.send) {
            return undefined;
        }

        store.db
            .query('UPDATE chats SET autopilot_streak_count = ?, autopilot_streak_tasks = ? WHERE id = ?')
            .run(sent + 1, state, chatId);
        const text = continueText(decision.keys);
        const fallback = { text, sent: sent + 1, state };
        setFallback(fallback);
        if (!this.deps.agents.isEnabled(run.engine)) {
            this.deps.queue.enqueue(chat, run, {
                text,
                content: text,
                mode: 'queue',
                files: [],
                from: { kind: 'autopilot' },
            });
            this.deps.queue.pause(chatId, 'failed');
        } else {
            sendMessage(this.deps, chatId, { text, mode: 'queue', from: { kind: 'autopilot' } });
        }
        return fallback;
    }

    private holdFallback(chatId: string, runId: string, fallback: { text: string; sent: number; state: string }): void {
        const { store } = this.deps;
        try {
            const { text, sent, state } = fallback;
            store.tx(() => {
                const chat = getChat(store.db, chatId);
                const run = getRun(store.db, runId);
                const pending = store.db.query('SELECT autopilot_pending FROM chats WHERE id = ?').get(chatId) as {
                    autopilot_pending: number;
                } | null;
                if (
                    !chat ||
                    !run ||
                    chat.orchestratorRunId !== runId ||
                    run.status !== 'succeeded' ||
                    chat.archivedAt !== undefined ||
                    chat.queuePaused ||
                    queueOf(chat).length ||
                    !pending?.autopilot_pending
                )
                    return;
                this.deps.queue.enqueue(chat, run, {
                    text,
                    content: text,
                    mode: 'queue',
                    files: [],
                    from: { kind: 'autopilot' },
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
