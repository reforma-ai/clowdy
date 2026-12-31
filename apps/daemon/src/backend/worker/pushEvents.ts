import {
    failureReadId,
    isBusyRunStatus,
    isTerminalRunStatus,
    MAX_PUSH_SYNC_CHUNK_IDS,
    MAX_PUSH_TITLE_LENGTH,
    questionReadId,
    shownRunStatus,
} from '@clowdy/protocol';

import { getChatOwner } from '../../actor';
import { getChat } from '../../db/chats';
import { getProjectChatReadState } from '../../db/clientState';
import { getProject } from '../../db/projects';
import { getRun } from '../../db/runs';

import type {
    BackendPushEvent,
    BackendPushKind,
    BackendPushRemoval,
    BackendPushSync,
    Chat,
    ClowdyEvent,
    Run,
    RunStatus,
} from '@clowdy/protocol';
import type { Store } from '../../store';

/** How long a chat may stay unread before the phone hears of it. */
const UNREAD_DELAY_MS = 30_000;

interface SeenChat {
    isArchived: boolean;
    completionId?: string;
    replyId?: string;
}

interface SentNotice {
    projectId: string;
    kind: BackendPushKind;
    noticeId?: string;
}

interface PushCallbacks {
    remove: (event: BackendPushRemoval) => void;
    sync: (event: BackendPushSync) => void;
}

/**
 * Tells the phones of the machine's owner about chats that need them, whether a Space is linked or not. The transitions are the ones the app notifies about
 * (`notifyActivity.ts`). Nothing is watched until a backend says that such a phone exists.
 */
export class WorkerPushEvents {
    private readonly chats = new Map<string, SeenChat>();
    private readonly runs = new Map<string, { chatId: string; status: RunStatus; questionId?: string }>();
    private readonly pending = new Map<
        string,
        { timer: ReturnType<typeof setTimeout>; kind: BackendPushKind; noticeId?: string }
    >();
    private readonly sent = new Map<string, SentNotice>();
    private readonly removals = new Map<string, number>();
    private removalScheduled = false;
    private unsubscribe: (() => void) | undefined;

    constructor(
        private readonly store: Store,
        private readonly send: (event: BackendPushEvent) => void,
        private readonly delayMs = UNREAD_DELAY_MS,
        private readonly callbacks?: PushCallbacks
    ) {}

    setActive(active: boolean): void {
        if (!active) {
            this.stop();
            return;
        }
        if (this.unsubscribe) {
            this.sync();
            return;
        }
        this.remember();
        // Before this process restarted, any currently unread status may already have reached a phone.
        for (const chatId of this.chats.keys()) {
            const notice = this.currentNotice(chatId);
            if (notice) this.sent.set(chatId, notice);
        }
        this.unsubscribe = this.store.subscribe(events => {
            for (const event of events) this.receive(event);
        });
        this.sync();
    }

    stop(): void {
        this.unsubscribe?.();
        this.unsubscribe = undefined;
        for (const chatId of [...this.pending.keys()]) this.drop(chatId);
        this.chats.clear();
        this.runs.clear();
        this.sent.clear();
        this.removals.clear();
    }

    /** What is there already is not news. */
    private remember(): void {
        const { db } = this.store;
        const chats = db
            .query(
                `SELECT id, archived_at IS NOT NULL AS archived, json_extract(completion, '$.id') AS completionId,
                    json_extract(intermediate_reply, '$.id') AS replyId FROM chats`
            )
            .all() as { id: string; archived: number; completionId: string | null; replyId: string | null }[];
        for (const { id, archived, completionId, replyId } of chats)
            this.chats.set(id, {
                isArchived: archived === 1,
                ...(completionId && { completionId }),
                ...(replyId && { replyId }),
            });
        const runs = db
            .query(
                `SELECT r.id, c.id AS chatId, r.status, r.awaiting_user = 1 AS awaitingUser
                    FROM chats c JOIN runs r ON r.id = c.orchestrator_run_id`
            )
            .all() as { id: string; chatId: string; status: RunStatus; awaitingUser: number | null }[];
        for (const { id, chatId, status, awaitingUser } of runs) {
            const shown = shownRunStatus({ status, awaitingUser: awaitingUser === 1 });
            const run = shown === 'waiting_user' ? getRun(db, id) : undefined;
            this.runs.set(id, { chatId, status: shown, questionId: run && questionReadId(run) });
        }
    }

    private receive({ data, cursor }: ClowdyEvent): void {
        if (data.type === 'chat.upserted') {
            const before = this.chats.get(data.chat.id);
            const replacement =
                before &&
                ((data.chat.intermediateReply &&
                    before.replyId !== data.chat.intermediateReply.id &&
                    this.stillUnread(data.chat.id, 'reply', data.chat.intermediateReply.id)) ||
                    (data.chat.completion &&
                        before.completionId !== data.chat.completion.id &&
                        this.stillUnread(data.chat.id, 'completion', data.chat.completion.id)));
            this.reconcile(data.chat.id, replacement ? Math.max(0, cursor - 1) : cursor);
            this.receiveChat(data.chat, cursor);
        } else if (data.type === 'run.upserted') {
            const { run } = data;
            const status = shownRunStatus(run);
            const before = this.runs.get(run.id);
            const replacement =
                (status !== before?.status || questionReadId(run) !== before?.questionId) &&
                (status === 'waiting_user' || status === 'failed');
            if (run.chatId) this.reconcile(run.chatId, replacement ? Math.max(0, cursor - 1) : cursor);
            this.receiveRun(run, cursor);
        } else if (data.type === 'chatRead.upserted') {
            // Re-read the owner's state. Another member's read event must not clear the owner's notification.
            for (const chatId of this.sent.keys()) this.reconcile(chatId, cursor);
            for (const chatId of this.pending.keys()) this.reconcile(chatId, cursor);
        } else if (data.type === 'chat.deleted') {
            this.remove(data.chatId, cursor);
            this.drop(data.chatId);
            this.chats.delete(data.chatId);
            for (const runId of data.runIds) this.runs.delete(runId);
        }
    }

    private receiveChat({ id, archivedAt, completion, intermediateReply: reply }: Chat, revision: number): void {
        const before = this.chats.get(id);
        const isArchived = archivedAt !== undefined;
        this.chats.set(id, {
            isArchived,
            ...(completion && { completionId: completion.id }),
            ...(reply && { replyId: reply.id }),
        });
        if (isArchived) this.drop(id);
        // A chat that comes back from the archive or from another device brings what it finished long ago.
        if (isArchived || !before || before.isArchived) return;
        if (reply && before.replyId !== reply.id) this.schedule(id, 'reply', revision, reply.id);
        else if (completion && completion.legacyFinishedAt === undefined && before.completionId !== completion.id)
            this.schedule(id, 'completion', revision, completion.id);
    }

    private receiveRun(run: Run, revision: number): void {
        const { id, chatId } = run;
        if (!chatId || run.parentRunId) return;
        const before = this.runs.get(id);
        const status = shownRunStatus(run);
        const questionId = questionReadId(run);
        this.runs.set(id, { chatId, status, questionId });
        if (
            (status === before?.status && questionId === before?.questionId) ||
            this.chats.get(chatId)?.isArchived !== false
        )
            return;
        if (status === 'waiting_user') this.schedule(chatId, 'attention', revision, questionId);
        else if (status === 'failed' && before) this.schedule(chatId, 'failure', revision);
    }

    /** The newest event of a chat replaces the one that waits. `noticeId` is the completion or the reply it is about. */
    private schedule(chatId: string, kind: BackendPushKind, revision: number, noticeId?: string): void {
        this.drop(chatId);
        // Keep the transition's cursor: merely opening the phone later must beat this still-pending push.
        const timer = setTimeout(() => {
            this.pending.delete(chatId);
            try {
                const event = this.stillUnread(chatId, kind, noticeId);
                if (event) {
                    this.sent.set(chatId, { projectId: event.projectId, kind, noticeId });
                    this.send({ ...event, revision });
                }
            } catch (error) {
                console.warn('[clowdy] Could not check a chat for a push:', error);
            }
        }, this.delayMs);
        timer.unref?.();
        this.pending.set(chatId, { timer, kind, noticeId });
    }

    private drop(chatId: string): void {
        clearTimeout(this.pending.get(chatId)?.timer);
        this.pending.delete(chatId);
    }

    private reconcile(chatId: string, revision: number): void {
        const pending = this.pending.get(chatId);
        if (pending && !this.stillUnread(chatId, pending.kind, pending.noticeId)) this.drop(chatId);
        const sent = this.sent.get(chatId);
        if (sent && !this.stillUnread(chatId, sent.kind, sent.noticeId)) this.remove(chatId, revision);
    }

    private remove(chatId: string, revision: number): void {
        if (!this.sent.delete(chatId)) return;
        this.removals.set(chatId, revision);
        if (this.removalScheduled) return;
        this.removalScheduled = true;
        queueMicrotask(() => {
            this.removalScheduled = false;
            if (!this.removals.size) return;
            const batches = new Map<number, string[]>();
            for (const [chatId, revision] of this.removals) {
                const ids = batches.get(revision) ?? [];
                ids.push(chatId);
                batches.set(revision, ids);
            }
            this.removals.clear();
            for (const [revision, chatIds] of batches)
                for (let offset = 0; offset < chatIds.length; offset += MAX_PUSH_SYNC_CHUNK_IDS)
                    this.callbacks?.remove({
                        chatIds: chatIds.slice(offset, offset + MAX_PUSH_SYNC_CHUNK_IDS),
                        revision,
                    });
        });
    }

    /** A fresh snapshot is also requested after reconnect or Android's delivery-gap registration. */
    private sync(): void {
        if (!this.callbacks) return;
        const keepChatIds = [...this.chats.keys()].filter(chatId => this.currentNotice(chatId));
        const snapshotId = `snap_${crypto.randomUUID()}`;
        const revision = this.store.headCursor();
        for (
            let offset = 0, part = 0;
            offset < Math.max(keepChatIds.length, 1);
            offset += MAX_PUSH_SYNC_CHUNK_IDS, part++
        ) {
            this.callbacks.sync({
                snapshotId,
                part,
                complete: offset + MAX_PUSH_SYNC_CHUNK_IDS >= keepChatIds.length,
                keepChatIds: keepChatIds.slice(offset, offset + MAX_PUSH_SYNC_CHUNK_IDS),
                revision,
            });
        }
    }

    private currentNotice(chatId: string): SentNotice | undefined {
        const chat = getChat(this.store.db, chatId);
        if (!chat) return undefined;
        const run = chat.orchestratorRunId ? getRun(this.store.db, chat.orchestratorRunId) : undefined;
        if (!run) return undefined;
        const status = shownRunStatus(run);
        const notice: { kind: BackendPushKind; noticeId?: string } =
            status === 'waiting_user'
                ? { kind: 'attention', noticeId: questionReadId(run) }
                : status === 'failed'
                  ? { kind: 'failure' }
                  : isTerminalRunStatus(run.status)
                    ? { kind: 'completion', noticeId: chat.completion?.id }
                    : { kind: 'reply', noticeId: chat.intermediateReply?.id };
        return this.stillUnread(chatId, notice.kind, notice.noticeId)
            ? { projectId: chat.projectId, ...notice }
            : undefined;
    }

    /** The event as the chat is now, or nothing when there is no need to tell it any more. */
    private stillUnread(chatId: string, kind: BackendPushKind, noticeId?: string): BackendPushEvent | undefined {
        const chat = getChat(this.store.db, chatId);
        // The chat of a member who uses this machine is not its owner's news.
        if (!chat || chat.archivedAt !== undefined || getChatOwner(this.store.db, chatId)) return undefined;
        const run = chat.orchestratorRunId ? getRun(this.store.db, chat.orchestratorRunId) : undefined;
        if (!run) return undefined;
        const status = shownRunStatus(run);
        if (kind === 'attention') {
            if (status !== 'waiting_user') return undefined;
            const questionId = questionReadId(run);
            if (noticeId !== undefined && noticeId !== questionId) return undefined;
            const read = getProjectChatReadState(this.store.db, chat.projectId);
            if (questionId !== undefined && read?.seen[`question:${chat.id}`] === questionId) return undefined;
        }
        if (kind === 'failure' && !this.isUnreadFailure(chat, run)) return undefined;
        if (kind === 'completion' && (!isTerminalRunStatus(run.status) || !this.isUnread(chat, 'completion', noticeId)))
            return undefined;
        // The agents under a chat that replied still work, and its own run may rest for them.
        if (kind === 'reply' && (isBusyRunStatus(status) || !this.isUnread(chat, 'reply', noticeId))) return undefined;
        const spaceName = cutTitle(getProject(this.store.db, chat.projectId)?.name ?? '')
            .replace(/\p{Cc}+/gu, ' ')
            .trim();
        return {
            projectId: chat.projectId,
            chatId,
            kind,
            thread: chat.parentChatId !== undefined,
            title: cutTitle(chat.title || 'Chat'),
            ...(spaceName && { spaceName }),
        };
    }

    private isUnreadFailure(chat: Chat, run: Run): boolean {
        const id = failureReadId(run);
        const state = getProjectChatReadState(this.store.db, chat.projectId);
        return id !== undefined && state?.seen[`failure:${chat.id}`] !== id;
    }

    /**
     * Whether the owner has not read it. The app on this computer and the owner's phone through the tunnel are the same actor here, so one read state holds both.
     */
    private isUnread(chat: Chat, kind: 'completion' | 'reply', noticeId?: string): boolean {
        const notice = kind === 'reply' ? chat.intermediateReply : chat.completion;
        if (!notice || notice.id !== noticeId) return false;
        const state = getProjectChatReadState(this.store.db, chat.projectId);
        const seen = state?.seen[kind === 'reply' ? `reply:${chat.id}` : chat.id];
        if (seen !== undefined) return seen !== notice.id;
        return state?.since === undefined || notice.at > state.since;
    }
}

/** An emoji cut in half is no text. */
const cutTitle = (title: string) => title.slice(0, MAX_PUSH_TITLE_LENGTH).replace(/[\uD800-\uDBFF]$/, '');
