import { isTerminalRunStatus } from '@clowdy/protocol';

import { getChat, listChatDescendants } from '../db/chats';
import { getRun } from '../db/runs';
import { countWorkflowRuns } from '../db/workflowRuns';

import type { Chat, ClowdyEvent } from '@clowdy/protocol';
import type { Store } from '../store';
import type { ChatQueue } from './queue';

/** Persists invalidation with work, then publishes readiness after post-commit queue and Autopilot decisions. */
export class ChatCompletions {
    private scheduled = false;
    private stopped = false;
    private bootstrapping = true;

    constructor(
        private store: Store,
        private queue: ChatQueue
    ) {
        store.beforeCommit = events => this.changed(events);
        store.activitySettled = () => this.schedule();
    }

    stop(): void {
        this.stopped = true;
    }

    recover(): void {
        // Bootstrap historical completions before the server can publish its startup snapshot.
        this.settle();
        this.bootstrapping = false;
        this.schedule();
    }

    private changed(events: readonly ClowdyEvent[]): void {
        const active = new Set<string>();
        for (const { data } of events) {
            if (
                data.type === 'stream.truncated' ||
                (data.type === 'stream.item' && data.item.body.kind === 'user' && !data.item.body.from)
            ) {
                const runId = data.type === 'stream.truncated' ? data.runId : data.item.runId;
                const run = getRun(this.store.db, runId);
                if (run?.chatId && !run.parentRunId) {
                    const changed = this.store.db
                        .query(
                            'UPDATE chats SET intermediate_reply = NULL WHERE id = ? AND intermediate_reply IS NOT NULL RETURNING id'
                        )
                        .get(run.chatId);
                    const chat = changed ? getChat(this.store.db, run.chatId) : undefined;
                    if (chat) this.store.emit(chat.projectId, { type: 'chat.upserted', chat });
                }
            }
            if (data.type === 'run.upserted' && data.run.chatId && !isTerminalRunStatus(data.run.status)) {
                active.add(data.run.chatId);
            } else if (data.type === 'chat.upserted' && data.chat.queue?.length) {
                active.add(data.chat.id);
            } else if (
                data.type === 'workflow.run.upserted' &&
                (data.run.state === 'running' || data.run.state === 'queued')
            ) {
                active.add(data.run.originChatId);
            }
        }
        for (const id of active) {
            let chat = getChat(this.store.db, id);
            while (chat) {
                const changed = this.store.db
                    .query(
                        'UPDATE chats SET completion = NULL, completion_pending = 1, completion_legacy_pending = 0 WHERE id = ? AND (completion IS NOT NULL OR completion_pending = 0 OR completion_legacy_pending = 1) RETURNING id'
                    )
                    .get(chat.id);
                if (changed && chat.completion) {
                    this.store.emit(chat.projectId, { type: 'chat.upserted', chat: getChat(this.store.db, chat.id)! });
                }
                chat = chat.parentChatId ? getChat(this.store.db, chat.parentChatId) : undefined;
            }
        }
        if (events.length > 0) this.store.afterCommit(() => this.schedule());
    }

    private schedule(): void {
        if (this.stopped || this.bootstrapping || this.scheduled) return;
        this.scheduled = true;
        queueMicrotask(() => {
            this.scheduled = false;
            if (!this.stopped) this.settle();
        });
    }

    private ready(chat: Chat): boolean {
        const chats = [chat, ...listChatDescendants(this.store.db, chat.id).map(entry => entry.chat)];
        return chats.every(each => {
            if (each.id !== chat.id && each.archivedAt !== undefined) return true;
            const run = each.orchestratorRunId ? getRun(this.store.db, each.orchestratorRunId) : undefined;
            if (
                (each.id === chat.id && run?.status !== 'succeeded') ||
                (run !== undefined && !isTerminalRunStatus(run.status)) ||
                each.queue?.length ||
                each.queuePaused ||
                this.queue.hasSteerInFlight(each.id)
            )
                return false;
            if (this.store.db.query('SELECT 1 FROM chats WHERE id = ? AND autopilot_pending = 1').get(each.id))
                return false;
            if (countWorkflowRuns(this.store.db, { originChatId: each.id, states: ['queued', 'running'] }) > 0)
                return false;
            if (countWorkflowRuns(this.store.db, { originChatId: each.id, notices: ['pending'] }) > 0) return false;
            return !this.store.db.query('SELECT 1 FROM thread_notices WHERE parent_chat_id = ? LIMIT 1').get(each.id);
        });
    }

    private settle(): void {
        this.store.tx(() => {
            const rows = this.store.db
                .query(
                    'SELECT id, completion_legacy_pending AS legacy FROM chats WHERE completion_pending = 1 AND archived_at IS NULL'
                )
                .all() as { id: string; legacy: number }[];
            for (const row of rows) {
                const chat = getChat(this.store.db, row.id);
                if (!chat?.orchestratorRunId || !this.ready(chat)) continue;
                const run = getRun(this.store.db, chat.orchestratorRunId)!;
                const completion = {
                    id: crypto.randomUUID(),
                    at: Date.now(),
                    runId: chat.orchestratorRunId,
                    ...(row.legacy && run.finishedAt !== undefined && { legacyFinishedAt: run.finishedAt }),
                };
                this.store.db
                    .query(
                        'UPDATE chats SET completion = ?, intermediate_reply = NULL, completion_pending = 0, completion_legacy_pending = 0 WHERE id = ?'
                    )
                    .run(JSON.stringify(completion), chat.id);
                this.store.emit(chat.projectId, { type: 'chat.upserted', chat: getChat(this.store.db, chat.id)! });
            }
        });
    }
}
