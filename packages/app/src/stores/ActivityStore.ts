import * as m from '@clowdy/i18n/messages';
import {
    isTerminalRunStatus,
    shownRunStatus,
    syncedComposerDocHasContent,
    syncedComposerDocText,
} from '@clowdy/protocol';
import { makeAutoObservable, observable, runInAction } from 'mobx';

import { annotationDraftOf, subscribeAnnotations } from '../features/chats/composerAnnotations';
import { draftOf, messageOf, subscribeDrafts } from '../features/chats/composerDrafts';
import { filesOf, subscribeDraftFiles } from '../features/chats/composerFiles';
import { replyQuoteOf, subscribeReplyQuotes } from '../features/chats/composerQuotes';
import { existingState, hasQuestionDraftForChat } from '../features/chats/existingChatJournal';
import { notificationPreferences } from '../features/notifications/notificationPreferences';

import type {
    ActivityChat,
    ActivityComposerDraft,
    ActivityNewChatDraft,
    ActivityRun,
    ActivitySnapshot,
    ChatReadState,
    ChatReadUpdate,
    ClowdyEvent,
    Project,
    ProjectId,
    SyncedComposerDoc,
    SyncedComposerDraft,
    SyncedNewChatDraft,
} from '@clowdy/protocol';
import type { ProjectState } from './ProjectState';
import type { ProjectUi } from './UiStore';

export interface ActivityEntry {
    id: string;
    chatId: string;
    runId?: string;
    title: string;
    kind: 'chat' | 'subagent';
    engine?: string;
    unread?: boolean;
    intermediateReply?: boolean;
    attention?: boolean;
    askingInside?: boolean;
    workingInside?: boolean;
    finishedAt?: number;
    completionId?: string;
    context?: boolean;
    depth?: number;
    draft?: boolean;
    draftOnly?: boolean;
    newDraftId?: string;
}

export interface SpaceActivity {
    projectId: ProjectId;
    working: boolean;
    unread: boolean;
    attention: boolean;
    entries: ActivityEntry[];
}

interface ActivityContext {
    projects: () => readonly Project[];
    projectUi: (projectId: ProjectId) => ProjectUi;
    projectState: (projectId: ProjectId) => ProjectState | undefined;
    uiProjectId?: (projectId: ProjectId) => ProjectId;
    connected: () => boolean;
    peerConnected?: () => boolean;
    isLocalDaemon?: (daemonId?: string) => boolean;
    isRemovedDevice?: (daemonId: string) => boolean;
    syncReadState?: (daemonId: string | undefined, projectId: ProjectId, update: ChatReadUpdate) => void;
    flushPendingReadState?: (
        daemonId: string | undefined,
        projectId: ProjectId,
        remote: ChatReadState | undefined,
        chatIds: ReadonlySet<string>
    ) => void;
    open: (projectId: ProjectId, chatId: string, runId?: string) => void;
}

const ACTIVITY_DRAFT_TITLE_LENGTH = 60;

function activityDraftTitle(doc: SyncedComposerDoc): string {
    const firstLine = syncedComposerDocText(doc)
        .split('\n')
        .map(line => line.trim())
        .find(Boolean);
    if (!firstLine) return '';
    return firstLine.length > ACTIVITY_DRAFT_TITLE_LENGTH
        ? `${firstLine.slice(0, ACTIVITY_DRAFT_TITLE_LENGTH - 1)}…`
        : firstLine;
}

interface PeerActivitySource {
    supported: boolean;
    chatCompletions: boolean;
    readSyncSupported: boolean;
    draftSyncSupported: boolean;
    cursor: number;
    chats: Set<string>;
    runs: Set<string>;
    readStates: Map<ProjectId, ChatReadState>;
    composerDrafts: Set<string>;
    newChatDrafts: Set<string>;
}

interface PausedPeerActivity {
    source: PeerActivitySource;
    chats: Map<string, ActivityChat>;
    runs: Map<string, ActivityRun>;
    composerDrafts: Map<string, ActivityComposerDraft>;
    newChatDrafts: Map<string, ActivityNewChatDraft>;
}

function keepEntries<T>(ids: ReadonlySet<string>, entries: ReadonlyMap<string, T>): Map<string, T> {
    const kept = new Map<string, T>();
    for (const id of ids) {
        const entry = entries.get(id);
        if (entry !== undefined) kept.set(id, entry);
    }
    return kept;
}

/** A compact view of work in every space. The cursor belongs to the root snapshot and feed. */
export class ActivityStore {
    readonly chats = new Map<string, ActivityChat>();
    readonly runs = new Map<string, ActivityRun>();
    readonly remoteComposerDrafts = new Map<string, ActivityComposerDraft>();
    readonly remoteNewChatDrafts = new Map<string, ActivityNewChatDraft>();
    supported = false;
    chatCompletions = false;
    readSyncSupported = false;
    draftSyncSupported = false;
    loaded = false;
    resyncing = false;
    cursor = 0;
    draftRevision = 0;
    readonly #announcedCompletions = new Set<string>();
    readonly #primaryChats = new Set<string>();
    readonly #primaryRuns = new Set<string>();
    readonly #primaryComposerDrafts = new Set<string>();
    readonly #primaryNewChatDrafts = new Set<string>();
    readonly #peers = observable.map<string, PeerActivitySource>({}, { deep: false });
    readonly #pausedPeers = new Map<string, PausedPeerActivity>();
    readonly #unsubscribeDrafts: () => void;
    readonly #unsubscribeFiles: () => void;
    readonly #unsubscribeQuotes: () => void;
    readonly #unsubscribeAnnotations: () => void;

    constructor(private readonly context: ActivityContext) {
        makeAutoObservable<ActivityStore, 'context'>(this, {
            context: false,
        });
        const changed = () => runInAction(() => this.draftRevision++);
        this.#unsubscribeDrafts = subscribeDrafts(changed);
        this.#unsubscribeFiles = subscribeDraftFiles(changed);
        this.#unsubscribeQuotes = subscribeReplyQuotes(changed);
        this.#unsubscribeAnnotations = subscribeAnnotations(changed);
    }

    get status(): 'loading' | 'ready' | 'unavailable' {
        const primaryReady = this.supported && !this.resyncing && this.context.connected();
        const peerSupported = [...this.#peers.values()].some(peer => peer.supported);
        if (!this.loaded && !peerSupported) return 'loading';

        if (primaryReady) return 'ready';
        if (peerSupported && this.context.peerConnected?.()) return 'ready';
        return 'unavailable';
    }

    /** Whether the given daemon (or primary when omitted/unknown) reports chat-level completions. */
    chatCompletionsForDaemon(daemonId?: string): boolean {
        if (!daemonId) return this.chatCompletions;
        return this.#peers.get(daemonId)?.chatCompletions ?? this.chatCompletions;
    }

    /** Whether the given daemon supports synced per-actor chat read state (`ActivitySnapshot.readStates`). */
    readSyncSupportedForDaemon(daemonId?: string): boolean {
        if (!daemonId) return this.readSyncSupported;
        const peer = this.#peers.get(daemonId);
        if (peer) return peer.readSyncSupported;
        return !daemonId.startsWith('enrolled:') && this.readSyncSupported;
    }

    /** Whether the given daemon supports synced per-actor composer and new-chat drafts. */
    draftSyncSupportedForDaemon(daemonId?: string): boolean {
        if (!daemonId) return this.draftSyncSupported;
        const peer = this.#peers.get(daemonId);
        if (peer) return peer.draftSyncSupported;
        return !daemonId.startsWith('enrolled:') && this.draftSyncSupported;
    }

    /** Updates the cached remote composer-draft summary after a local push succeeds. */
    recordRemoteComposerDraft(daemonId: string | undefined, draft: SyncedComposerDraft): void {
        const paused = daemonId ? this.#pausedPeers.get(daemonId) : undefined;
        const source = daemonId ? (this.#peers.get(daemonId) ?? paused?.source) : undefined;
        const targetSet = daemonId ? source?.composerDrafts : this.#primaryComposerDrafts;
        if (syncedComposerDocHasContent(draft.doc) || draft.files.length > 0 || draft.reply !== undefined) {
            (paused?.composerDrafts ?? this.remoteComposerDrafts).set(draft.key, {
                projectId: draft.projectId,
                chatId: draft.chatId,
                key: draft.key,
                updatedAt: draft.updatedAt,
            });
            targetSet?.add(draft.key);
        } else {
            this.clearRemoteComposerDraft(draft.key);
        }
    }

    /** Clears a remote composer-draft summary optimistically when deleted locally. */
    clearRemoteComposerDraft(key: string): void {
        this.remoteComposerDrafts.delete(key);
        this.#primaryComposerDrafts.delete(key);
        for (const peer of this.#peers.values()) peer.composerDrafts.delete(key);
        for (const paused of this.#pausedPeers.values()) {
            paused.source.composerDrafts.delete(key);
            paused.composerDrafts.delete(key);
        }
    }

    /** Updates the cached remote new-chat-draft summary after a local push succeeds. */
    recordRemoteNewChatDraft(daemonId: string | undefined, draft: SyncedNewChatDraft): void {
        const paused = daemonId ? this.#pausedPeers.get(daemonId) : undefined;
        const source = daemonId ? (this.#peers.get(daemonId) ?? paused?.source) : undefined;
        const targetSet = daemonId ? source?.newChatDrafts : this.#primaryNewChatDrafts;
        (paused?.newChatDrafts ?? this.remoteNewChatDrafts).set(draft.id, {
            id: draft.id,
            projectId: draft.projectId,
            title: activityDraftTitle(draft.doc),
            hasContent:
                syncedComposerDocHasContent(draft.doc) ||
                draft.files.length > 0 ||
                draft.attachments.length > 0 ||
                draft.reply !== undefined,
            updatedAt: draft.updatedAt,
        });
        targetSet?.add(draft.id);
    }

    /** Clears a remote new-chat-draft summary optimistically when removed locally. */
    clearRemoteNewChatDraft(draftId: string): void {
        this.remoteNewChatDrafts.delete(draftId);
        this.#primaryNewChatDrafts.delete(draftId);
        for (const peer of this.#peers.values()) peer.newChatDrafts.delete(draftId);
        for (const paused of this.#pausedPeers.values()) {
            paused.source.newChatDrafts.delete(draftId);
            paused.newChatDrafts.delete(draftId);
        }
    }

    /** Re-applies cached enrolled-peer read states after `uiProjectIdFor` resolves shared Spaces. */
    rehydratePeerReadStates(): void {
        for (const source of this.#peers.values()) {
            for (const [daemonProjectId, readState] of source.readStates) {
                this.context.projectUi(daemonProjectId).applyRemoteReadState(daemonProjectId, readState);
            }
        }
    }

    /** Records an updated peer read state returned from `PUT /chat-read` so later rehydration stays current. */
    recordPeerReadState(daemonId: string, projectId: ProjectId, readState: ChatReadState): void {
        const source = this.#peers.get(daemonId) ?? this.#pausedPeers.get(daemonId)?.source;
        source?.readStates.set(projectId, readState);
    }

    #uiProjectId(projectId: ProjectId): ProjectId {
        return this.context.uiProjectId?.(projectId) ?? projectId;
    }

    #chatCompletionsFor(chatId: string): boolean {
        if (this.#primaryChats.has(chatId)) return this.chatCompletions;
        for (const peer of this.#peers.values()) {
            if (peer.chats.has(chatId)) return peer.chatCompletions;
        }
        return this.chatCompletions;
    }

    /** Replace the view at the root snapshot's cursor; events after it are replayed by the root feed. */
    applySnapshot(snapshot: ActivitySnapshot | undefined, projects: readonly Project[], cursor: number): void {
        for (const id of this.#primaryChats) this.chats.delete(id);
        for (const id of this.#primaryRuns) this.runs.delete(id);
        for (const key of this.#primaryComposerDrafts) this.remoteComposerDrafts.delete(key);
        for (const id of this.#primaryNewChatDrafts) this.remoteNewChatDrafts.delete(id);
        this.#primaryChats.clear();
        this.#primaryRuns.clear();
        this.#primaryComposerDrafts.clear();
        this.#primaryNewChatDrafts.clear();
        this.cursor = cursor;
        this.supported = snapshot !== undefined;
        this.chatCompletions = snapshot?.chatCompletions === true;
        this.readSyncSupported = snapshot?.readStates !== undefined;
        this.draftSyncSupported = snapshot?.drafts !== undefined || snapshot?.newDrafts !== undefined;
        this.loaded = true;
        if (!snapshot) return;

        // Start tracking completions even for spaces the window has not opened yet.
        for (const project of projects) this.context.projectUi(project.id);
        this.#ingestSnapshot(
            snapshot,
            this.chatCompletions,
            this.#primaryChats,
            this.#primaryRuns,
            this.#primaryComposerDrafts,
            this.#primaryNewChatDrafts,
            projects
        );
    }

    /** Replace an enrolled peer's activity view at its snapshot cursor without disturbing the primary or other peers. */
    applyPeerSnapshot(
        daemonId: string,
        snapshot: ActivitySnapshot | undefined,
        projects: readonly Project[],
        cursor: number
    ): void {
        this.dropPeer(daemonId);
        const chats = new Set<string>();
        const runs = new Set<string>();
        const readStates = new Map<ProjectId, ChatReadState>();
        const composerDrafts = new Set<string>();
        const newChatDrafts = new Set<string>();
        const source: PeerActivitySource = {
            supported: snapshot !== undefined,
            chatCompletions: snapshot?.chatCompletions === true,
            readSyncSupported: snapshot?.readStates !== undefined,
            draftSyncSupported: snapshot?.drafts !== undefined || snapshot?.newDrafts !== undefined,
            cursor,
            chats,
            runs,
            readStates,
            composerDrafts,
            newChatDrafts,
        };
        this.#peers.set(daemonId, source);
        if (!snapshot) return;

        for (const project of projects) this.context.projectUi(project.id);
        this.#ingestSnapshot(
            snapshot,
            source.chatCompletions,
            chats,
            runs,
            composerDrafts,
            newChatDrafts,
            projects,
            daemonId,
            readStates
        );
    }

    /** Hides an offline peer's activity while retaining its feed cursor and cached objects for a resumable reconnect. */
    pausePeer(daemonId: string): void {
        const source = this.#peers.get(daemonId);
        if (!source) return;
        const paused: PausedPeerActivity = {
            source,
            chats: keepEntries(source.chats, this.chats),
            runs: keepEntries(source.runs, this.runs),
            composerDrafts: keepEntries(source.composerDrafts, this.remoteComposerDrafts),
            newChatDrafts: keepEntries(source.newChatDrafts, this.remoteNewChatDrafts),
        };
        this.dropPeer(daemonId);
        this.#pausedPeers.set(daemonId, paused);
    }

    /** Restores the last good view before the feed replays events newer than the retained cursor. */
    resumePeer(daemonId: string): boolean {
        const paused = this.#pausedPeers.get(daemonId);
        if (!paused) return false;
        this.#pausedPeers.delete(daemonId);
        this.#peers.set(daemonId, paused.source);
        for (const [id, chat] of paused.chats) this.chats.set(id, chat);
        for (const [id, run] of paused.runs) this.runs.set(id, run);
        for (const [key, draft] of paused.composerDrafts) this.remoteComposerDrafts.set(key, draft);
        for (const [id, draft] of paused.newChatDrafts) this.remoteNewChatDrafts.set(id, draft);
        return true;
    }

    /** Forgets an enrolled peer's visible and paused activity when it is revoked, replaced, or requires a full resync. */
    dropPeer(daemonId: string): void {
        this.#pausedPeers.delete(daemonId);
        const previous = this.#peers.get(daemonId);
        if (!previous) return;
        for (const id of previous.chats) this.chats.delete(id);
        for (const id of previous.runs) this.runs.delete(id);
        for (const key of previous.composerDrafts) this.remoteComposerDrafts.delete(key);
        for (const id of previous.newChatDrafts) this.remoteNewChatDrafts.delete(id);
        this.#peers.delete(daemonId);
    }

    /** Whether a peer's activity event is newer than its last applied cursor and ready for notifications. */
    peerAcceptsEvent(daemonId: string, cursor: number): boolean {
        const source = this.#peers.get(daemonId);
        return Boolean(source?.supported && cursor > source.cursor);
    }

    #ingestSnapshot(
        snapshot: ActivitySnapshot,
        chatCompletions: boolean,
        chatIds: Set<string>,
        runIds: Set<string>,
        composerDraftKeys: Set<string>,
        newChatDraftIds: Set<string>,
        projects: readonly Project[],
        daemonId?: string,
        peerReadStates?: Map<ProjectId, ChatReadState>
    ): void {
        if (snapshot.readStates !== undefined) {
            const chatsByProject = new Map<ProjectId, ActivityChat[]>();
            for (const chat of snapshot.chats) {
                let list = chatsByProject.get(chat.projectId);
                if (!list) {
                    list = [];
                    chatsByProject.set(chat.projectId, list);
                }
                list.push(chat);
            }
            const projectIds = new Set<ProjectId>(projects.map(project => project.id));
            for (const id of Object.keys(snapshot.readStates)) projectIds.add(id);
            for (const id of chatsByProject.keys()) projectIds.add(id);

            const isLocal = this.context.isLocalDaemon?.(daemonId) ?? false;
            const includeReplies = notificationPreferences.intermediateReply;
            for (const daemonProjectId of projectIds) {
                const remote = snapshot.readStates[daemonProjectId];
                if (remote && peerReadStates) peerReadStates.set(daemonProjectId, remote);
                const projectChats = chatsByProject.get(daemonProjectId) ?? [];
                const ui = this.context.projectUi(daemonProjectId);
                const update = ui.reconcileRemoteReadState(daemonProjectId, remote, projectChats, {
                    isLocal,
                    includeReplies,
                });
                if (update) {
                    this.context.syncReadState?.(daemonId, daemonProjectId, update);
                } else {
                    this.context.flushPendingReadState?.(
                        daemonId,
                        daemonProjectId,
                        remote,
                        new Set(projectChats.map(chat => chat.id))
                    );
                }
            }
        }
        for (const chat of snapshot.chats) {
            this.chats.set(chat.id, chat);
            chatIds.add(chat.id);
            const ui = this.context.projectUi(chat.projectId);
            if (chatCompletions && chat.archivedAt === undefined) {
                ui.observeChatCompletion(chat);
            }
            if (chat.completion) this.#announcedCompletions.add(chat.completion.id);
            if (chat.intermediateReply) this.#announcedCompletions.add(chat.intermediateReply.id);
            const reply = { id: `reply:${chat.id}`, projectId: chat.projectId, completion: chat.intermediateReply };
            ui.observeChatCompletion(reply);
            if (!notificationPreferences.intermediateReply)
                ui.markChatCompletionSeen(reply, undefined, true, { sync: false });
        }
        for (const run of snapshot.runs) {
            this.runs.set(run.id, run);
            runIds.add(run.id);
        }
        for (const draft of snapshot.drafts ?? []) {
            this.remoteComposerDrafts.set(draft.key, draft);
            composerDraftKeys.add(draft.key);
        }
        for (const draft of snapshot.newDrafts ?? []) {
            this.remoteNewChatDrafts.set(draft.id, draft);
            newChatDraftIds.add(draft.id);
        }
    }

    applyEvent(event: ClowdyEvent): void {
        if (!this.supported || event.cursor <= this.cursor) return;
        this.cursor = event.cursor;
        this.#applyEventToSource(
            event,
            this.chatCompletions,
            this.#primaryChats,
            this.#primaryRuns,
            this.#primaryComposerDrafts,
            this.#primaryNewChatDrafts
        );
    }

    applyPeerEvent(daemonId: string, event: ClowdyEvent): void {
        const source = this.#peers.get(daemonId);
        if (!source?.supported || event.cursor <= source.cursor) return;
        source.cursor = event.cursor;
        this.#applyEventToSource(
            event,
            source.chatCompletions,
            source.chats,
            source.runs,
            source.composerDrafts,
            source.newChatDrafts,
            daemonId,
            source.readStates
        );
    }

    #applyEventToSource(
        event: ClowdyEvent,
        chatCompletions: boolean,
        chatIds: Set<string>,
        runIds: Set<string>,
        composerDraftKeys: Set<string>,
        newChatDraftIds: Set<string>,
        daemonId?: string,
        peerReadStates?: Map<ProjectId, ChatReadState>
    ): void {
        const { data } = event;
        switch (data.type) {
            case 'project.upserted': {
                const ui = this.context.projectUi(data.project.id);
                if (this.readSyncSupportedForDaemon(daemonId) && !ui.hasRemoteReadSince(data.project.id)) {
                    const isLocal = this.context.isLocalDaemon?.(daemonId) ?? false;
                    const update = ui.reconcileRemoteReadState(data.project.id, undefined, [], {
                        isLocal,
                        includeReplies: notificationPreferences.intermediateReply,
                    });
                    if (update) this.context.syncReadState?.(daemonId, data.project.id, update);
                }
                break;
            }
            case 'project.deleted':
                peerReadStates?.delete(event.projectId);
                for (const id of [...chatIds]) {
                    if (this.chats.get(id)?.projectId === event.projectId) {
                        this.chats.delete(id);
                        chatIds.delete(id);
                    }
                }
                for (const id of [...runIds]) {
                    if (this.runs.get(id)?.projectId === event.projectId) {
                        this.runs.delete(id);
                        runIds.delete(id);
                    }
                }
                for (const key of [...composerDraftKeys]) {
                    if (this.remoteComposerDrafts.get(key)?.projectId === event.projectId) {
                        this.remoteComposerDrafts.delete(key);
                        composerDraftKeys.delete(key);
                    }
                }
                for (const id of [...newChatDraftIds]) {
                    if (this.remoteNewChatDrafts.get(id)?.projectId === event.projectId) {
                        this.remoteNewChatDrafts.delete(id);
                        newChatDraftIds.delete(id);
                    }
                }
                break;
            case 'chatRead.upserted':
                peerReadStates?.set(event.projectId, data.readState);
                this.context.projectUi(event.projectId).applyRemoteReadState(event.projectId, data.readState);
                break;
            case 'composerDraft.upserted': {
                const { draft } = data;
                if (syncedComposerDocHasContent(draft.doc) || draft.files.length > 0 || draft.reply !== undefined) {
                    this.remoteComposerDrafts.set(draft.key, {
                        projectId: draft.projectId,
                        chatId: draft.chatId,
                        key: draft.key,
                        updatedAt: draft.updatedAt,
                    });
                    composerDraftKeys.add(draft.key);
                } else {
                    this.remoteComposerDrafts.delete(draft.key);
                    composerDraftKeys.delete(draft.key);
                }
                break;
            }
            case 'composerDraft.deleted':
                this.remoteComposerDrafts.delete(data.key);
                composerDraftKeys.delete(data.key);
                break;
            case 'newChatDraft.upserted': {
                const { draft } = data;
                this.remoteNewChatDrafts.set(draft.id, {
                    id: draft.id,
                    projectId: draft.projectId,
                    title: activityDraftTitle(draft.doc),
                    hasContent:
                        syncedComposerDocHasContent(draft.doc) ||
                        draft.files.length > 0 ||
                        draft.attachments.length > 0 ||
                        draft.reply !== undefined,
                    updatedAt: draft.updatedAt,
                });
                newChatDraftIds.add(draft.id);
                break;
            }
            case 'newChatDraft.deleted':
                this.remoteNewChatDrafts.delete(data.draftId);
                newChatDraftIds.delete(data.draftId);
                break;
            case 'chat.upserted': {
                const before = this.chats.get(data.chat.id);
                if (
                    before &&
                    before.archivedAt === undefined &&
                    chatCompletions &&
                    data.chat.completion &&
                    data.chat.completion.legacyFinishedAt === undefined &&
                    data.chat.completion.id !== before.completion?.id
                ) {
                    this.context.projectUi(event.projectId).noteChatCompletion(data.chat.id, data.chat.completion.id);
                }
                if (chatCompletions && data.chat.archivedAt === undefined) {
                    if (!data.chat.completion)
                        this.context.projectUi(event.projectId).clearKnownChatCompletion(data.chat.id);
                    else if (!before || before.archivedAt !== undefined) {
                        this.context.projectUi(event.projectId).observeChatCompletion(data.chat);
                    }
                }
                if (data.chat.intermediateReply && before?.intermediateReply?.id !== data.chat.intermediateReply.id) {
                    const reply = {
                        id: `reply:${data.chat.id}`,
                        projectId: data.chat.projectId,
                        completion: data.chat.intermediateReply,
                    };
                    const ui = this.context.projectUi(event.projectId);
                    if (before && before.archivedAt === undefined) ui.noteChatCompletion(reply.id, reply.completion.id);
                    else ui.observeChatCompletion(reply);
                    if (!notificationPreferences.intermediateReply)
                        ui.markChatCompletionSeen(reply, undefined, true, { sync: false });
                }
                this.chats.set(data.chat.id, data.chat);
                chatIds.add(data.chat.id);
                break;
            }
            case 'run.upserted':
                this.runs.set(data.run.id, data.run);
                runIds.add(data.run.id);
                break;
            case 'chat.deleted':
                this.chats.delete(data.chatId);
                chatIds.delete(data.chatId);
                for (const key of [...composerDraftKeys]) {
                    if (this.remoteComposerDrafts.get(key)?.chatId === data.chatId) {
                        this.remoteComposerDrafts.delete(key);
                        composerDraftKeys.delete(key);
                    }
                }
                for (const id of data.runIds) {
                    this.runs.delete(id);
                    runIds.delete(id);
                }
                break;
            case 'stream.truncated':
                for (const id of data.removedRunIds) {
                    this.runs.delete(id);
                    runIds.delete(id);
                }
                break;
        }
    }

    claimCompletion(id: string): boolean {
        if (this.#announcedCompletions.has(id)) return false;
        this.#announcedCompletions.add(id);
        return true;
    }

    get spaces(): SpaceActivity[] {
        // The draft journals use external-store subscriptions, not MobX observables.
        void this.draftRevision;
        const spaces = this.context.projects().map(project => ({
            projectId: project.id,
            working: false,
            unread: false,
            attention: false,
            entries: [] as ActivityEntry[],
        }));
        const byProject = new Map(spaces.map(space => [space.projectId, space]));
        const chats = [...this.chats.values()].filter(chat => chat.archivedAt === undefined);
        const byRoot = new Map(
            chats.flatMap(chat => (chat.orchestratorRunId ? [[chat.orchestratorRunId, chat] as const] : []))
        );
        const busyBelow = new Set<string>();
        const markAncestors = (chat: ActivityChat, includeSelf: boolean) => {
            let id = includeSelf ? chat.id : chat.parentChatId;
            const visited = new Set<string>();
            while (id && !visited.has(id)) {
                visited.add(id);
                busyBelow.add(id);
                id = this.chats.get(id)?.parentChatId;
            }
        };
        const working = (run: ActivityRun) => {
            const status = shownRunStatus(run);
            return run.archivedAt === undefined && (status === 'running' || status === 'waiting_background');
        };

        for (const chat of chats) {
            const run = chat.orchestratorRunId ? this.runs.get(chat.orchestratorRunId) : undefined;
            const space = byProject.get(this.#uiProjectId(chat.projectId));
            if (!run || !space) continue;
            if (!isTerminalRunStatus(run.status) || chat.workPending) markAncestors(chat, false);
            if (
                working(run) ||
                (run.archivedAt === undefined && shownRunStatus(run) === 'waiting_user') ||
                chat.workPending
            ) {
                // Older daemons omit the provider from the compact snapshot. Reuse a loaded Space, without opening one for this indicator.
                const loaded = this.context.projectState(chat.projectId);
                space.entries.push({
                    id: run.id,
                    chatId: chat.id,
                    title: chat.title,
                    kind: 'chat',
                    attention: shownRunStatus(run) === 'waiting_user',
                    engine:
                        chat.engine ??
                        loaded?.chats.get(chat.id)?.engine ??
                        run.engine ??
                        loaded?.runs.get(run.id)?.engine,
                });
            }
        }
        for (const run of this.runs.values()) {
            if (run.parentRunId === undefined || run.archivedAt !== undefined) continue;
            const chat = byRoot.get(run.rootRunId);
            const space = chat && byProject.get(this.#uiProjectId(chat.projectId));
            if (!chat || !space) continue;
            if (!isTerminalRunStatus(run.status)) markAncestors(chat, true);
            if (working(run) || shownRunStatus(run) === 'waiting_user')
                space.entries.push({
                    id: run.id,
                    chatId: chat.id,
                    runId: run.id,
                    title: run.summary || run.name,
                    kind: 'subagent',
                    attention: shownRunStatus(run) === 'waiting_user',
                });
        }
        const remoteDraftChatIds = new Set<string>();
        for (const remote of this.remoteComposerDrafts.values()) {
            remoteDraftChatIds.add(remote.chatId);
        }
        for (const chat of chats) {
            const run = chat.orchestratorRunId ? this.runs.get(chat.orchestratorRunId) : undefined;
            const space = byProject.get(this.#uiProjectId(chat.projectId));
            const completions = this.#chatCompletionsFor(chat.id);
            const comments = annotationDraftOf(chat.id);
            const localDraft =
                messageOf(draftOf(chat.id)) !== '' ||
                filesOf(chat.id).length > 0 ||
                !!replyQuoteOf(chat.id) ||
                hasQuestionDraftForChat(chat.id) ||
                comments.annotations.length > 0 ||
                !!existingState(chat.id).pendingQueueEdit ||
                !!comments.annotationEdit;
            const loaded = this.context.projectState(chat.projectId);
            const draft = localDraft || (loaded?.status !== 'ready' && remoteDraftChatIds.has(chat.id));
            if (space && draft) {
                const existing = space.entries.find(entry => entry.kind === 'chat' && entry.chatId === chat.id);
                if (existing) existing.draft = true;
                else
                    space.entries.push({
                        id: run?.id ?? `chat:${chat.id}`,
                        chatId: chat.id,
                        title: chat.title,
                        kind: 'chat',
                        engine: chat.engine ?? run?.engine,
                        draft: true,
                        draftOnly: true,
                    });
            }
            if (
                space &&
                run &&
                !draft &&
                !busyBelow.has(chat.id) &&
                this.context.projectUi(chat.projectId).hasUnreadChatCompletion(chat, run, completions)
            ) {
                if (chat.parentChatId) continue;
                space.unread = true;
                space.entries.push({
                    id: run.id,
                    chatId: chat.id,
                    title: chat.title,
                    kind: 'chat',
                    engine:
                        chat.engine ??
                        this.context.projectState(chat.projectId)?.chats.get(chat.id)?.engine ??
                        run.engine,
                    unread: true,
                    finishedAt: completions ? chat.completion?.at : run.finishedAt,
                    completionId: chat.completion?.id,
                });
            }
        }
        for (const chat of chats) {
            const run = chat.orchestratorRunId && this.runs.get(chat.orchestratorRunId);
            const space = byProject.get(this.#uiProjectId(chat.projectId));
            const reply = chat.intermediateReply;
            if (
                !run ||
                !space ||
                !reply ||
                !notificationPreferences.intermediateReply ||
                notificationPreferences.scope === 'none' ||
                notificationPreferences.scope === 'attention' ||
                (notificationPreferences.scope === 'chats' && !!chat.parentChatId) ||
                !!chat.completion ||
                !this.context
                    .projectUi(chat.projectId)
                    .hasUnreadChatCompletion(
                        { id: `reply:${chat.id}`, projectId: chat.projectId, completion: reply },
                        undefined,
                        true
                    )
            )
                continue;
            space.unread = true;
            const entry = space.entries.find(entry => entry.id === run.id);
            if (entry)
                Object.assign(entry, {
                    unread: true,
                    intermediateReply: true,
                    finishedAt: reply.at,
                    completionId: reply.id,
                });
            else
                space.entries.push({
                    id: run.id,
                    chatId: chat.id,
                    title: chat.title,
                    kind: 'chat',
                    unread: true,
                    intermediateReply: true,
                    finishedAt: reply.at,
                    completionId: reply.id,
                });
        }
        for (const space of spaces) {
            space.working = space.entries.some(
                entry =>
                    !entry.draftOnly &&
                    (!entry.unread ||
                        (entry.intermediateReply && !!this.runs.get(entry.id) && working(this.runs.get(entry.id)!))) &&
                    !entry.attention
            );
            space.attention = space.entries.some(entry => entry.attention);
            const selected = new Map(space.entries.map(entry => [entry.id, entry]));
            const nodes = new Map<string, { entry: ActivityEntry; parent?: string }>();
            for (const chat of chats) {
                if (this.#uiProjectId(chat.projectId) !== space.projectId) continue;
                const run = chat.orchestratorRunId ? this.runs.get(chat.orchestratorRunId) : undefined;
                const id = run?.id ?? `chat:${chat.id}`;
                nodes.set(`chat:${chat.id}`, {
                    entry: selected.get(id) ?? {
                        id,
                        chatId: chat.id,
                        title: chat.title,
                        kind: 'chat',
                        engine: chat.engine ?? run?.engine,
                        context: true,
                    },
                    parent: chat.parentChatId ? `chat:${chat.parentChatId}` : undefined,
                });
            }
            for (const run of this.runs.values()) {
                if (
                    !run.parentRunId ||
                    this.#uiProjectId(run.projectId) !== space.projectId ||
                    run.archivedAt !== undefined ||
                    isTerminalRunStatus(run.status)
                )
                    continue;
                const chat = byRoot.get(run.rootRunId);
                if (!chat) continue;
                nodes.set(`run:${run.id}`, {
                    entry: selected.get(run.id) ?? {
                        id: run.id,
                        chatId: chat.id,
                        runId: run.id,
                        title: run.summary || run.name,
                        kind: 'subagent',
                        context: true,
                    },
                    parent: run.parentRunId === run.rootRunId ? `chat:${chat.id}` : `run:${run.parentRunId}`,
                });
            }
            for (const [key, node] of nodes) {
                if (key.startsWith('run:') && node.parent && !nodes.has(node.parent)) {
                    node.parent = `chat:${node.entry.chatId}`;
                }
            }
            const included = new Set<string>();
            const askingInside = new Set<string>();
            const workingInside = new Set<string>();
            for (const [key, node] of nodes) {
                if (node.entry.context) continue;
                let current: string | undefined = key;
                const visited = new Set<string>();
                while (current && nodes.has(current) && !visited.has(current)) {
                    visited.add(current);
                    included.add(current);
                    current = nodes.get(current)?.parent;
                    if (current && node.entry.attention && node.entry.kind === 'chat') askingInside.add(current);
                    if (
                        current &&
                        !node.entry.draftOnly &&
                        (!node.entry.unread || node.entry.intermediateReply) &&
                        (!node.entry.attention || node.entry.kind === 'subagent')
                    )
                        workingInside.add(current);
                }
            }
            const ordered: ActivityEntry[] = [];
            const emitted = new Set<string>();
            const emit = (key: string, depth: number) => {
                if (emitted.has(key)) return;
                emitted.add(key);
                const node = nodes.get(key)!;
                ordered.push({
                    ...node.entry,
                    depth,
                    askingInside: askingInside.has(key),
                    workingInside: workingInside.has(key),
                });
                for (const [child, candidate] of nodes) {
                    if (included.has(child) && candidate.parent === key) emit(child, depth + 1);
                }
            };
            for (const key of included) {
                const parent = nodes.get(key)?.parent;
                if (!parent || !included.has(parent)) emit(key, 0);
            }
            for (const key of included) emit(key, 0);
            space.entries = ordered;
            const newChatDrafts = this.context.projectUi(space.projectId).newChatDrafts;
            const seenNewDraftIds = new Set<string>();
            for (const draft of newChatDrafts.drafts) {
                seenNewDraftIds.add(draft.id);
                if (draft.daemonId && this.context.isRemovedDevice?.(draft.daemonId)) continue;
                if (
                    !messageOf(draft.doc) &&
                    !draft.files?.length &&
                    !draft.hasFiles &&
                    !draft.annotations?.length &&
                    !draft.annotationEdit &&
                    !draft.annotationCaptures?.length &&
                    !draft.deleting &&
                    !draft.reply &&
                    !draft.firstMessage &&
                    !draft.operation &&
                    !draft.attachments?.length
                )
                    continue;
                const existing =
                    draft.createdChat &&
                    space.entries.find(entry => entry.kind === 'chat' && entry.chatId === draft.createdChat?.id);
                if (existing) {
                    existing.draft = true;
                    existing.newDraftId = draft.id;
                    continue;
                }
                space.entries.push({
                    id: `draft:${draft.id}`,
                    chatId: draft.createdChat?.id ?? '',
                    newDraftId: draft.id,
                    title:
                        draft.createdChat?.title ||
                        messageOf(draft.doc).split('\n')[0] ||
                        m.desktop_workspace_new_chat(),
                    kind: 'chat',
                    draft: true,
                    draftOnly: true,
                });
            }
            for (const remote of this.remoteNewChatDrafts.values()) {
                if (this.#uiProjectId(remote.projectId) !== space.projectId) continue;
                if (!remote.hasContent || seenNewDraftIds.has(remote.id) || newChatDrafts.isLocallyDeleted(remote.id))
                    continue;
                space.entries.push({
                    id: `draft:${remote.id}`,
                    chatId: '',
                    newDraftId: remote.id,
                    title: remote.title || m.desktop_workspace_new_chat(),
                    kind: 'chat',
                    draft: true,
                    draftOnly: true,
                });
            }
        }
        return spaces;
    }

    /** The same counts used by the window-wide activity indicator, scoped to one space. */
    countsForSpace(space: SpaceActivity) {
        const entries = space.entries;
        return {
            working: entries.filter(
                entry =>
                    !entry.draftOnly &&
                    (!entry.unread ||
                        (entry.intermediateReply &&
                            !!this.runs.get(entry.id) &&
                            !isTerminalRunStatus(this.runs.get(entry.id)!.status))) &&
                    !entry.context &&
                    !entry.attention
            ).length,
            unread: entries.filter(entry => entry.unread).length,
            attention: entries.filter(entry => entry.attention).length,
            drafts: entries.filter(entry => entry.draft).length,
        };
    }

    get total(): number {
        return this.spaces.reduce((total, space) => total + this.countsForSpace(space).working, 0);
    }

    get unreadTotal(): number {
        return this.spaces.reduce((total, space) => total + space.entries.filter(entry => entry.unread).length, 0);
    }

    get draftTotal(): number {
        return this.spaces.reduce((total, space) => total + space.entries.filter(entry => entry.draft).length, 0);
    }

    get attentionTotal(): number {
        return this.spaces.reduce((total, space) => total + space.entries.filter(entry => entry.attention).length, 0);
    }

    markSeen(projectId: ProjectId, runId: string, finishedAt: number | undefined, completionId?: string): void {
        const run = this.runs.get(runId);
        const targetUiId = this.#uiProjectId(projectId);
        const chat = [...this.chats.values()].find(
            chat =>
                (chat.projectId === projectId || this.#uiProjectId(chat.projectId) === targetUiId) &&
                chat.orchestratorRunId === runId
        );
        if (
            chat &&
            chat.intermediateReply &&
            chat.intermediateReply.id === completionId &&
            finishedAt === chat.intermediateReply.at
        ) {
            this.context
                .projectUi(chat.projectId)
                .markChatCompletionSeen(
                    { id: `reply:${chat.id}`, projectId: chat.projectId, completion: chat.intermediateReply },
                    undefined,
                    true
                );
            return;
        }
        const completions = chat ? this.#chatCompletionsFor(chat.id) : this.chatCompletions;
        if (
            chat &&
            finishedAt !== undefined &&
            (completions ? chat.completion?.id === completionId : run?.finishedAt === finishedAt)
        ) {
            this.context.projectUi(chat.projectId).markChatCompletionSeen(chat, run, completions);
        }
    }

    open(projectId: ProjectId, chatId: string, runId?: string): void {
        this.context.open(projectId, chatId, runId);
    }

    dispose(): void {
        this.#pausedPeers.clear();
        this.#unsubscribeDrafts();
        this.#unsubscribeAnnotations();
        this.#unsubscribeFiles();
        this.#unsubscribeQuotes();
    }
}
