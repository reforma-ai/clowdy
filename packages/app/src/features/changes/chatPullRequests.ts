import { makeAutoObservable, observableRef, runInAction } from 'mobx';
import { useCallback, useEffect } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useRootStore } from '../../stores';
import { pullRequestCiOf } from '../ciRuns/pullRequestCi';
import { pullRequestNumber } from './forgeWords';

import type { ChatId, ChatPullRequestItem, ProjectId } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';
import type { ProjectState } from '../../stores/ProjectState';
import type { PullRequestRow } from './BranchPullRequestList';

/** The top-level chat of a chat, which holds what its threads link and add. */
export function rootChatIdOf(project: ProjectState | undefined, chatId: ChatId | undefined): ChatId | undefined {
    if (!chatId) return undefined;
    let current = project?.chats.get(chatId);
    const seen = new Set<ChatId>();
    while (current?.parentChatId && !seen.has(current.id)) {
        seen.add(current.id);
        const parent = project?.chats.get(current.parentChatId);
        if (!parent) return current.parentChatId;
        current = parent;
    }
    return current?.id ?? chatId;
}

type ChatPullRequestTransport = Pick<Transport, 'getChatPullRequests' | 'unlinkChatPullRequest'>;
const MAX_IDLE = 32;
/** How many rows of a list read their links at once: a device answers few such requests at a time, and the open chat needs them too. */
const ROWS_AT_ONCE = 2;
/** A row that comes into view again does not read what was read this recently. */
const ROW_FRESH_MS = 60_000;

class ChatPullRequestFact {
    known: ChatPullRequestItem[] = [];
    /** Whether a read has ended, also in a failure: until then an empty list says nothing. */
    settled = false;
    readonly unlinking = new Set<string>();
    /** Where the read that gave `known` stands among what the device said of CI. */
    readSeq = 0;
    /** The last read that was answered. */
    lastRead?: { revision: number; at: number };
    #pending?: { revision: number; request: Promise<void> };

    constructor(
        readonly projectId: ProjectId,
        readonly chatId: ChatId,
        private readonly transport: ChatPullRequestTransport
    ) {
        makeAutoObservable<this, 'transport'>(this, {
            projectId: false,
            chatId: false,
            transport: false,
            known: observableRef,
            lastRead: false,
        });
    }

    get items(): readonly ChatPullRequestItem[] {
        const ci = pullRequestCiOf(this.transport);
        const shown = this.unlinking.size ? this.known.filter(item => !this.unlinking.has(item.link.url)) : this.known;

        return shown.map(item => {
            const checks = item.pr && ci.latest(item.link.url, item.pr.checks, this.readSeq);

            return item.pr && checks !== item.pr.checks ? { ...item, pr: { ...item.pr, checks } } : item;
        });
    }

    refresh(revision: number, force = false): Promise<void> {
        if (!force && this.#pending?.revision === revision) return this.#pending.request;

        const seq = pullRequestCiOf(this.transport).next();
        const request = this.transport
            .getChatPullRequests(this.projectId, this.chatId)
            .then(({ items }) => {
                if (this.#pending?.request !== request) return;

                this.lastRead = { revision, at: Date.now() };
                const previous = new Map(this.items.map(item => [item.link.url, item.pr]));
                runInAction(() => {
                    this.readSeq = seq;
                    this.known = items.map(item => {
                        const lastKnown = previous.get(item.link.url);
                        return item.stale && lastKnown && (!item.pr?.base || lastKnown.updatedAt >= item.pr.updatedAt)
                            ? { ...item, pr: lastKnown }
                            : item;
                    });
                });
            })
            .catch(() => {
                if (this.#pending?.request !== request || this.known.every(item => item.stale)) return;
                runInAction(() => {
                    this.known = this.known.map(item => (item.stale ? item : { ...item, stale: true }));
                });
            })
            .finally(() => {
                if (this.#pending?.request !== request) return;
                this.#pending = undefined;
                runInAction(() => {
                    this.settled = true;
                });
            });
        this.#pending = { revision, request };
        return request;
    }

    async unlink(url: string, revision: number): Promise<void> {
        if (typeof this.transport.unlinkChatPullRequest !== 'function' || this.unlinking.has(url)) return;

        this.unlinking.add(url);
        try {
            await this.transport.unlinkChatPullRequest(this.projectId, this.chatId, url);
            runInAction(() => {
                this.known = this.known.filter(item => item.link.url !== url);
                this.#pending = undefined;
            });
        } catch {
            // Removing the pending mark restores the link if unlinking failed.
        } finally {
            runInAction(() => this.unlinking.delete(url));
            await this.refresh(revision, true);
        }
    }
}

class ChatPullRequests {
    readonly #slots = new Map<string, { fact: ChatPullRequestFact; observers: number }>();
    readonly #waiting = new Map<ChatPullRequestFact, number>();
    #active = 0;

    constructor(private readonly transport: ChatPullRequestTransport) {}

    of(projectId: ProjectId, chatId: ChatId): ChatPullRequestFact {
        const key = JSON.stringify([projectId, chatId]);
        let slot = this.#slots.get(key);
        if (!slot) {
            slot = { fact: new ChatPullRequestFact(projectId, chatId, this.transport), observers: 0 };
            this.#slots.set(key, slot);
        }
        return slot.fact;
    }

    /** Reads the links for a row of a list once it is its turn, unless they were just read. */
    refreshInTurn(fact: ChatPullRequestFact, revision: number): void {
        const { lastRead } = fact;
        if (lastRead?.revision === revision && Date.now() - lastRead.at < ROW_FRESH_MS) return;

        this.#waiting.set(fact, revision);
        this.#pump();
    }

    #pump(): void {
        for (const [fact, revision] of this.#waiting) {
            if (this.#active >= ROWS_AT_ONCE) return;

            this.#waiting.delete(fact);
            // The row went out of view while it waited.
            if (!this.#slots.get(JSON.stringify([fact.projectId, fact.chatId]))?.observers) continue;

            this.#active++;
            void fact.refresh(revision).finally(() => {
                this.#active--;
                this.#pump();
            });
        }
    }

    observe(fact: ChatPullRequestFact): () => void {
        const key = JSON.stringify([fact.projectId, fact.chatId]);
        const slot = this.#slots.get(key);
        if (!slot) return () => {};
        slot.observers++;
        return () => {
            if (--slot.observers > 0) return;

            this.#slots.delete(key);
            this.#slots.set(key, slot);
            const idle = [...this.#slots].filter(([, entry]) => entry.observers === 0);
            for (const [id] of idle.slice(0, Math.max(0, idle.length - MAX_IDLE))) this.#slots.delete(id);
        };
    }
}

const stores = new WeakMap<ChatPullRequestTransport, ChatPullRequests>();

function chatPullRequestsOf(transport: ChatPullRequestTransport): ChatPullRequests {
    let store = stores.get(transport);
    if (!store) {
        store = new ChatPullRequests(transport);
        stores.set(transport, store);
    }
    return store;
}

export function useChatPullRequests({
    projectId,
    chatId,
    refreshKey,
    inTurn = false,
}: {
    projectId: ProjectId;
    chatId?: ChatId;
    refreshKey?: string | number;
    /** For a row of a list: reads after the rows before it, and not again right away. */
    inTurn?: boolean;
}) {
    const transport = usePlaceTransport();
    const root = useRootStore();
    const project = root.projectState(projectId);
    const rootId = rootChatIdOf(project, chatId);
    const revision = rootId ? (project?.chatPullRequestsRevision(rootId) ?? 0) : 0;
    const store = chatPullRequestsOf(transport);
    const fact =
        rootId && typeof transport.getChatPullRequests === 'function' ? store.of(projectId, rootId) : undefined;

    useEffect(() => (fact ? store.observe(fact) : undefined), [store, fact]);
    useEffect(() => {
        if (!fact) return;
        if (inTurn) store.refreshInTurn(fact, revision);
        else void fact.refresh(revision);
    }, [store, fact, revision, refreshKey, inTurn]);

    const unlink = useCallback((url: string) => fact?.unlink(url, revision), [fact, revision]);
    return { items: fact?.items ?? [], settled: fact?.settled ?? true, unlink };
}

/** Combine current-branch PR rows with deduplicated chat-linked PR rows. */
export function mergeChatPullRequestRows(
    branchRows: readonly PullRequestRow[],
    linkedItems: readonly ChatPullRequestItem[],
    onUnlink?: (url: string) => void
): PullRequestRow[] {
    if (linkedItems.length === 0) return [...branchRows];

    const byUrl = new Map(linkedItems.map(item => [item.link.url, item]));
    const seen = new Set(branchRows.map(row => row.url));
    const merged = branchRows.map(row => {
        const item = byUrl.get(row.url);
        if (!item) return row;
        const fresh = row.stale && !item.stale && item.pr;
        return {
            ...row,
            ...(fresh && { ...fresh, checks: fresh.checks, stale: false }),
            triagePausedReason: item.link.triagePausedReason,
        };
    });

    for (const item of linkedItems) {
        if (seen.has(item.link.url)) continue;
        seen.add(item.link.url);

        const provider = item.link.provider;
        // Older daemons represented an unresolved link as a stale open PR with an empty base.
        const details = item.stale && !item.pr?.base ? undefined : item.pr;
        const summary = details ?? {
            number: item.link.number,
            title: pullRequestNumber(item.link.number, provider === 'gitlab' ? 'gitlab' : undefined),
            url: item.link.url,
            state: 'open' as const,
            head: item.link.branch ?? '',
            base: '',
            updatedAt: item.link.createdAt,
        };

        merged.push({
            ...summary,
            url: item.link.url,
            checks: details?.checks,
            stale: item.stale === true,
            statusUnknown: !details,
            provider,
            sourceLabel: item.link.sourceTitle ?? item.link.branch,
            triagePausedReason: item.link.triagePausedReason,
            onUnlink: onUnlink ? () => onUnlink(item.link.url) : undefined,
        });
    }

    return merged;
}
