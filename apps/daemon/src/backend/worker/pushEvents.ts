import {
    failureReadId,
    isBusyRunStatus,
    isTerminalRunStatus,
    MAX_PUSH_TITLE_LENGTH,
    shownRunStatus,
} from '@clowdy/protocol';

import { getChatOwner } from '../../actor';
import { getChat } from '../../db/chats';
import { getProjectChatReadState } from '../../db/clientState';
import { getProject } from '../../db/projects';
import { getRun } from '../../db/runs';

import type { BackendPushEvent, BackendPushKind, Chat, ClowdyEvent, Run, RunStatus } from '@clowdy/protocol';
import type { Store } from '../../store';

/** How long a chat may stay unread before the phone hears of it. */
const UNREAD_DELAY_MS = 30_000;

interface SeenChat {
    isArchived: boolean;
    completionId?: string;
    replyId?: string;
}

/**
 * Tells the phones of the machine's owner about chats that need them, whether a Space is linked or not. The transitions are the ones the app notifies about
 * (`notifyActivity.ts`). Nothing is watched until a backend says that such a phone exists.
 */
export class WorkerPushEvents {
    private readonly chats = new Map<string, SeenChat>();
    private readonly runs = new Map<string, { chatId: string; status: RunStatus }>();
    private readonly pending = new Map<string, ReturnType<typeof setTimeout>>();
    private unsubscribe: (() => void) | undefined;

    constructor(
        private readonly store: Store,
        private readonly send: (event: BackendPushEvent) => void,
        private readonly delayMs = UNREAD_DELAY_MS
    ) {}

    setActive(active: boolean): void {
        if (!active) {
            this.stop();
            return;
        }
        if (this.unsubscribe) return;
        this.remember();
        this.unsubscribe = this.store.subscribe(events => {
            for (const event of events) this.receive(event);
        });
    }

    stop(): void {
        this.unsubscribe?.();
        this.unsubscribe = undefined;
        for (const chatId of [...this.pending.keys()]) this.drop(chatId);
        this.chats.clear();
        this.runs.clear();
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
        for (const { id, chatId, status, awaitingUser } of runs)
            this.runs.set(id, { chatId, status: shownRunStatus({ status, awaitingUser: awaitingUser === 1 }) });
    }

    private receive({ data }: ClowdyEvent): void {
        if (data.type === 'chat.upserted') this.receiveChat(data.chat);
        else if (data.type === 'run.upserted') this.receiveRun(data.run);
        else if (data.type === 'chat.deleted') {
            this.drop(data.chatId);
            this.chats.delete(data.chatId);
            for (const runId of data.runIds) this.runs.delete(runId);
        }
    }

    private receiveChat({ id, archivedAt, completion, intermediateReply: reply }: Chat): void {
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
        if (reply && before.replyId !== reply.id) this.schedule(id, 'reply', reply.id);
        else if (completion && completion.legacyFinishedAt === undefined && before.completionId !== completion.id)
            this.schedule(id, 'completion', completion.id);
    }

    private receiveRun(run: Run): void {
        const { id, chatId } = run;
        if (!chatId || run.parentRunId) return;
        const before = this.runs.get(id)?.status;
        const status = shownRunStatus(run);
        this.runs.set(id, { chatId, status });
        if (status === before || this.chats.get(chatId)?.isArchived !== false) return;
        if (status === 'waiting_user') this.schedule(chatId, 'attention');
        else if (status === 'failed' && before) this.schedule(chatId, 'failure');
    }

    /** The newest event of a chat replaces the one that waits. `noticeId` is the completion or the reply it is about. */
    private schedule(chatId: string, kind: BackendPushKind, noticeId?: string): void {
        this.drop(chatId);
        const timer = setTimeout(() => {
            this.pending.delete(chatId);
            try {
                const event = this.stillUnread(chatId, kind, noticeId);
                if (event) this.send(event);
            } catch (error) {
                console.warn('[clowdy] Could not check a chat for a push:', error);
            }
        }, this.delayMs);
        timer.unref?.();
        this.pending.set(chatId, timer);
    }

    private drop(chatId: string): void {
        clearTimeout(this.pending.get(chatId));
        this.pending.delete(chatId);
    }

    /** The event as the chat is now, or nothing when there is no need to tell it any more. */
    private stillUnread(chatId: string, kind: BackendPushKind, noticeId?: string): BackendPushEvent | undefined {
        const chat = getChat(this.store.db, chatId);
        // The chat of a member who uses this machine is not its owner's news.
        if (!chat || chat.archivedAt !== undefined || getChatOwner(this.store.db, chatId)) return undefined;
        const run = chat.orchestratorRunId ? getRun(this.store.db, chat.orchestratorRunId) : undefined;
        if (!run) return undefined;
        const status = shownRunStatus(run);
        if (kind === 'attention' && status !== 'waiting_user') return undefined;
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
