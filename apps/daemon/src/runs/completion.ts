import { isTerminalRunStatus } from '@clowdy/protocol';

import { getChat, listChatDescendants } from '../db/chats';
import { getRun } from '../db/runs';
import { countWorkflowRuns } from '../db/workflowRuns';

import type { Chat, ChatRunTiming, ClowdyEvent } from '@clowdy/protocol';
import type { Store } from '../store';
import type { ChatQueue } from './queue';

/**
 * Persists completion invalidation, whole-tree run timing, and pending coordination flags with work,
 * then publishes readiness and end timestamps after post-commit queue and Autopilot decisions.
 */
export class ChatCompletions {
    private scheduled = false;
    private stopped = false;
    private bootstrapping = true;
    /** Chats that currently have `work_pending = 1` or an open `run_timing` (`endedAt` unset). */
    private tracked = new Set<string>();

    constructor(
        private store: Store,
        private queue: ChatQueue,
        private isCompacting: (runId: string) => boolean = () => false
    ) {
        store.beforeCommit = events => this.changed(events);
        store.activitySettled = () => this.schedule();
    }

    stop(): void {
        this.stopped = true;
    }

    recover(): void {
        // Initialize run timing for any active chat tree that lacks one (e.g. upgraded mid-run),
        // then settle completed trees and historical completions before the startup snapshot.
        this.store.tx(() => {
            const candidateRows = this.store.db
                .query(`
                SELECT DISTINCT id FROM chats
                WHERE archived_at IS NULL AND run_timing IS NULL AND (
                    (queue IS NOT NULL AND queue_paused IS NULL AND json_array_length(queue) > 0)
                    OR autopilot_pending = 1
                    OR EXISTS (SELECT 1 FROM runs r WHERE r.id = chats.orchestrator_run_id AND r.status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted'))
                    OR EXISTS (SELECT 1 FROM thread_notices n WHERE n.parent_chat_id = chats.id)
                    OR EXISTS (SELECT 1 FROM workflow_runs w WHERE w.origin_chat_id = chats.id AND (w.state IN ('queued', 'running') OR w.notice = 'pending'))
                )
            `)
                .all() as { id: string }[];

            const seedTiming = (startChat: Chat, startedAt: number) => {
                let current: Chat | undefined = startChat;
                while (current) {
                    if (current.archivedAt === undefined && !current.runTiming) {
                        this.store.db
                            .query('UPDATE chats SET run_timing = ? WHERE id = ?')
                            .run(JSON.stringify({ startedAt } satisfies ChatRunTiming), current.id);
                    }
                    current = current.parentChatId ? getChat(this.store.db, current.parentChatId) : undefined;
                }
            };

            for (const row of candidateRows) {
                const chat = getChat(this.store.db, row.id);
                if (!chat) continue;
                const run = chat.orchestratorRunId ? getRun(this.store.db, chat.orchestratorRunId) : undefined;
                seedTiming(chat, run?.activeSince ?? run?.startedAt ?? run?.createdAt ?? chat.updatedAt);
            }

            const trackedRows = this.store.db
                .query(
                    "SELECT id FROM chats WHERE work_pending = 1 OR (run_timing IS NOT NULL AND json_extract(run_timing, '$.endedAt') IS NULL)"
                )
                .all() as { id: string }[];
            this.tracked = new Set(trackedRows.map(row => row.id));
        });
        this.settle(true);
        this.bootstrapping = false;
        this.schedule();
    }

    private changed(events: readonly ClowdyEvent[]): void {
        const active = new Set<string>();
        const timingStart = new Set<string>();
        const touched = new Set<string>();
        const userRuns = new Set<string>();
        let needsSettle = false;

        for (const { data } of events) {
            if (data.type === 'stream.item' && data.item.body.kind === 'user' && !data.item.body.from) {
                userRuns.add(data.item.runId);
            }
        }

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

            if (data.type === 'run.upserted' && data.run.chatId) {
                needsSettle = true;
                touched.add(data.run.chatId);
                if (!isTerminalRunStatus(data.run.status)) {
                    active.add(data.run.chatId);
                    if (!this.isCompacting(data.run.id) || userRuns.has(data.run.id)) {
                        timingStart.add(data.run.chatId);
                    }
                }
            } else if (data.type === 'chat.upserted') {
                needsSettle = true;
                touched.add(data.chat.id);
                if (data.chat.queue?.length) {
                    active.add(data.chat.id);
                    if (
                        data.chat.queuePaused === undefined &&
                        data.chat.queue.some(item => item.command !== 'compact')
                    ) {
                        timingStart.add(data.chat.id);
                    }
                }
            } else if (data.type === 'chat.deleted') {
                needsSettle = true;
                this.tracked.delete(data.chatId);
            } else if (data.type === 'workflow.run.upserted') {
                needsSettle = true;
                touched.add(data.run.originChatId);
                if (data.run.state === 'running' || data.run.state === 'queued') {
                    active.add(data.run.originChatId);
                    timingStart.add(data.run.originChatId);
                }
            }
        }

        const now = Date.now();
        const emitChatIds = new Set<string>();

        for (const id of timingStart) {
            let chat = getChat(this.store.db, id);
            while (chat) {
                if (chat.archivedAt === undefined && (!chat.runTiming || chat.runTiming.endedAt !== undefined)) {
                    const timing: ChatRunTiming = { startedAt: now };
                    this.store.db
                        .query('UPDATE chats SET run_timing = ? WHERE id = ?')
                        .run(JSON.stringify(timing), chat.id);
                    this.tracked.add(chat.id);
                    emitChatIds.add(chat.id);
                }
                chat = chat.parentChatId ? getChat(this.store.db, chat.parentChatId) : undefined;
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
                    emitChatIds.add(chat.id);
                }
                chat = chat.parentChatId ? getChat(this.store.db, chat.parentChatId) : undefined;
            }
        }

        const seenTouched = new Set<string>();
        for (const id of touched) {
            let chat = getChat(this.store.db, id);
            while (chat && !seenTouched.has(chat.id)) {
                seenTouched.add(chat.id);
                const pending = this.ownWorkPending(chat);
                if (pending) this.tracked.add(chat.id);
                if (Boolean(chat.workPending) !== pending) {
                    this.store.db.query('UPDATE chats SET work_pending = ? WHERE id = ?').run(pending ? 1 : 0, chat.id);
                    emitChatIds.add(chat.id);
                }
                chat = chat.parentChatId ? getChat(this.store.db, chat.parentChatId) : undefined;
            }
        }

        for (const id of emitChatIds) {
            const chat = getChat(this.store.db, id);
            if (chat) this.store.emit(chat.projectId, { type: 'chat.upserted', chat });
        }

        if (needsSettle) this.store.afterCommit(() => this.schedule());
    }

    private schedule(): void {
        if (this.stopped || this.bootstrapping || this.scheduled) return;
        this.scheduled = true;
        queueMicrotask(() => {
            this.scheduled = false;
            if (!this.stopped) this.settle();
        });
    }

    /** Whether this chat itself has pending coordination not shown by an active orchestrator run. */
    private ownWorkPending(chat: Chat): boolean {
        if (chat.archivedAt !== undefined) return false;
        if ((chat.queue?.length ?? 0) > 0 && chat.queuePaused === undefined) return true;
        if (this.queue.hasSteerInFlight(chat.id)) return true;
        if (
            chat.mode === 'autopilot' &&
            !chat.parentChatId &&
            this.store.db.query('SELECT 1 FROM chats WHERE id = ? AND autopilot_pending = 1').get(chat.id)
        ) {
            return true;
        }
        if (countWorkflowRuns(this.store.db, { originChatId: chat.id, states: ['queued', 'running'] }) > 0) {
            return true;
        }
        if (countWorkflowRuns(this.store.db, { originChatId: chat.id, notices: ['pending'] }) > 0) {
            return true;
        }
        return Boolean(
            this.store.db.query('SELECT 1 FROM thread_notices WHERE parent_chat_id = ? LIMIT 1').get(chat.id)
        );
    }

    /** Whether this chat or any non-archived descendant has active runs or pending coordination. */
    private isTreeWorking(chat: Chat): boolean {
        const chats = [chat, ...listChatDescendants(this.store.db, chat.id).map(entry => entry.chat)];
        return chats.some(each => {
            if (each.id !== chat.id && each.archivedAt !== undefined) return false;
            const run = each.orchestratorRunId ? getRun(this.store.db, each.orchestratorRunId) : undefined;
            if (run !== undefined && !isTerminalRunStatus(run.status)) return true;
            return this.ownWorkPending(each);
        });
    }

    /** Last recorded activity timestamp across `chat` and its descendants, used when settling after daemon downtime. */
    private lastRecordedActivityAt(chat: Chat, fallback: number): number {
        const chatIds = [chat.id, ...listChatDescendants(this.store.db, chat.id).map(entry => entry.chat.id)];
        const idsJson = JSON.stringify(chatIds);
        const runTimes = this.store.db
            .query(`
            SELECT
                MAX(CASE WHEN status != 'interrupted' THEN finished_at END) AS maxFinished,
                MAX(started_at) AS maxStarted
            FROM runs
            WHERE chat_id IN (SELECT value FROM json_each(?))
        `)
            .get(idsJson) as { maxFinished: number | null; maxStarted: number | null } | null;
        const streamTime = this.store.db
            .query(`
            SELECT MAX(s.at) AS maxItemAt
            FROM stream_items s
            JOIN runs r ON r.id = s.run_id
            WHERE r.chat_id IN (SELECT value FROM json_each(?))
        `)
            .get(idsJson) as { maxItemAt: number | null } | null;

        return Math.max(fallback, runTimes?.maxFinished ?? 0, runTimes?.maxStarted ?? 0, streamTime?.maxItemAt ?? 0);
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

    private settle(recovering = false): void {
        this.store.tx(() => {
            const emitChatIds = new Set<string>();
            const now = Date.now();

            const pendingRows = this.store.db
                .query(
                    'SELECT id, completion_legacy_pending AS legacy FROM chats WHERE completion_pending = 1 AND archived_at IS NULL'
                )
                .all() as { id: string; legacy: number }[];
            for (const row of pendingRows) {
                const chat = getChat(this.store.db, row.id);
                if (!chat?.orchestratorRunId || !this.ready(chat)) continue;
                const run = getRun(this.store.db, chat.orchestratorRunId)!;
                const completion = {
                    id: crypto.randomUUID(),
                    at: now,
                    runId: chat.orchestratorRunId,
                    ...(row.legacy && run.finishedAt !== undefined && { legacyFinishedAt: run.finishedAt }),
                };
                this.store.db
                    .query(
                        'UPDATE chats SET completion = ?, intermediate_reply = NULL, completion_pending = 0, completion_legacy_pending = 0 WHERE id = ?'
                    )
                    .run(JSON.stringify(completion), chat.id);
                emitChatIds.add(chat.id);
            }

            for (const id of [...this.tracked]) {
                const chat = getChat(this.store.db, id);
                if (!chat) {
                    this.tracked.delete(id);
                    continue;
                }
                const pending = this.ownWorkPending(chat);
                if (Boolean(chat.workPending) !== pending) {
                    this.store.db.query('UPDATE chats SET work_pending = ? WHERE id = ?').run(pending ? 1 : 0, chat.id);
                    emitChatIds.add(chat.id);
                }
                let openTiming = chat.runTiming !== undefined && chat.runTiming.endedAt === undefined;
                if (openTiming && (chat.archivedAt !== undefined || !this.isTreeWorking(chat))) {
                    const endedAt = recovering
                        ? Math.min(now, this.lastRecordedActivityAt(chat, chat.runTiming!.startedAt))
                        : Math.max(chat.runTiming!.startedAt, now);
                    const timing: ChatRunTiming = {
                        startedAt: chat.runTiming!.startedAt,
                        endedAt,
                    };
                    this.store.db
                        .query('UPDATE chats SET run_timing = ? WHERE id = ?')
                        .run(JSON.stringify(timing), chat.id);
                    emitChatIds.add(chat.id);
                    openTiming = false;
                }
                if (!pending && !openTiming) {
                    this.tracked.delete(id);
                }
            }

            for (const id of emitChatIds) {
                const chat = getChat(this.store.db, id);
                if (chat) this.store.emit(chat.projectId, { type: 'chat.upserted', chat });
            }
        });
    }
}
