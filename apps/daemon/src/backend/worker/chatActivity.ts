import { getChatOwner } from '../../actor';
import { getChat, listChats } from '../../db/chats';
import { getRun } from '../../db/runs';

import type { BackendChatActivityEntry, Chat, Run } from '@clowdy/protocol';
import type { Store } from '../../store';
import type { WorkerStore } from './store';

const BATCH_LIMIT = 200;

/**
 * Publishes lightweight native chat activity metadata (chat id, Space, owner, runStatus, deletion) for linked projects
 * over `/v1/worker/connect` so the backend task registry tracks native chats without legacy transcript/outbox coupling.
 */
export class WorkerChatActivity {
    private unsubscribe: (() => void) | undefined;

    constructor(
        private readonly store: Store,
        private readonly worker: WorkerStore,
        private readonly send: (backendId: string, entries: BackendChatActivityEntry[]) => boolean
    ) {}

    start(): void {
        this.unsubscribe = this.store.subscribe(events => {
            const byBackend = new Map<string, BackendChatActivityEntry[]>();
            const links = new Map(this.worker.projectLinks().map(link => [link.projectId, link]));
            if (links.size === 0) return;

            for (const event of events) {
                const link = links.get(event.projectId);
                if (!link) continue;

                const { data } = event;
                if (data.type === 'chat.upserted') {
                    if (this.worker.chatOfLocal(data.chat.id)) continue;
                    const entry = this.entryForChat(link.spaceId, link.backendId, data.chat);
                    if (entry) this.push(byBackend, link.backendId, entry);
                } else if (data.type === 'chat.deleted') {
                    if (this.worker.chatOfLocal(data.chatId)) continue;
                    this.push(byBackend, link.backendId, {
                        id: data.chatId,
                        spaceId: link.spaceId,
                        projectId: event.projectId,
                        runStatus: null,
                        deleted: true,
                        createdAt: 0,
                        updatedAt: event.at,
                    });
                } else if (data.type === 'run.upserted' && data.run.role === 'orchestrator' && data.run.chatId) {
                    if (this.worker.chatOfLocal(data.run.chatId)) continue;
                    const chat = getChat(this.store.db, data.run.chatId);
                    const entry = chat ? this.entryForChat(link.spaceId, link.backendId, chat, data.run) : undefined;
                    if (entry) this.push(byBackend, link.backendId, entry);
                }
            }

            for (const [backendId, entries] of byBackend) {
                this.send(backendId, entries);
            }
        });
    }

    syncBackend(backendId: string): void {
        const entries: BackendChatActivityEntry[] = [];
        for (const link of this.worker.projectLinks()) {
            if (link.backendId !== backendId) continue;
            for (const chat of listChats(this.store.db, link.projectId)) {
                if (this.worker.chatOfLocal(chat.id)) continue;
                const entry = this.entryForChat(link.spaceId, link.backendId, chat);
                if (entry) entries.push(entry);
            }
        }
        for (let offset = 0; offset < entries.length; offset += BATCH_LIMIT) {
            this.send(backendId, entries.slice(offset, offset + BATCH_LIMIT));
        }
    }

    stop(): void {
        this.unsubscribe?.();
        this.unsubscribe = undefined;
    }

    private entryForChat(
        spaceId: string,
        backendId: string,
        chat: Chat,
        explicitRun?: Run
    ): BackendChatActivityEntry | undefined {
        const owner = getChatOwner(this.store.db, chat.id);
        if (owner && owner.backendId !== backendId) return undefined;
        const run = explicitRun ?? (chat.orchestratorRunId ? getRun(this.store.db, chat.orchestratorRunId) : undefined);

        return {
            id: chat.id,
            spaceId,
            projectId: chat.projectId,
            ...(owner && { ownerUserId: owner.userId }),
            runStatus: run?.status ?? null,
            createdAt: chat.createdAt,
            updatedAt: chat.updatedAt,
        };
    }

    private push(
        byBackend: Map<string, BackendChatActivityEntry[]>,
        backendId: string,
        entry: BackendChatActivityEntry
    ): void {
        const list = byBackend.get(backendId) ?? [];
        const existing = list.findIndex(item => item.id === entry.id);
        if (existing >= 0) list[existing] = entry;
        else list.push(entry);
        byBackend.set(backendId, list);
    }
}
