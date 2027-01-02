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
import { existingState } from '../features/chats/existingChatJournal';
import { hasQuestionDraftForChat } from '../features/chats/questionDraftStatus';
import { notificationPreferences } from '../features/notifications/notificationPreferences';
import { AutomationChats } from './automationChats';

import type {
    ActivityChat,
    ActivityComposerDraft,
    ActivityNewChatDraft,
    ActivityRun,
    ActivitySnapshot,
    Chat,
    ChatReadState,
    ChatReadUpdate,
    ClowdyEvent,
    Project,
    ProjectId,
    Run,
    SyncedComposerDoc,
    SyncedComposerDraft,
    SyncedNewChatDraft,
} from '@clowdy/protocol';
import type { ProjectState } from './ProjectState';
import type { ProjectUi } from './UiStore';

/** An event to announce, and its chat when that `began` out of sight. */
export interface MissedActivity {
    event: ClowdyEvent;
    began?: ActivityChat;
}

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
    connected: (daemonId?: string) => boolean;
    loading?: () => boolean;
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

interface ActivitySource {
    supported: boolean;
    chatCompletions: boolean;
    failureReads: boolean;
    questionReads: boolean;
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
    source: ActivitySource;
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
    get supported(): boolean {
        return this.#sources.get(this.primaryId)?.supported ?? false;
    }
    get chatCompletions(): boolean {
        return this.#sources.get(this.primaryId)?.chatCompletions ?? false;
    }
    set chatCompletions(value: boolean) {
        const source = this.#sources.get(this.primaryId);
        if (source) source.chatCompletions = value;
    }
    loaded = false;
    get cursor(): number {
        return this.#sources.get(this.primaryId)?.cursor ?? 0;
    }
    draftRevision = 0;
    readonly #announcedCompletions = new Set<string>();
    readonly #automationChats = new AutomationChats();
    readonly #sources = observable.map<string, ActivitySource>();
    readonly #pausedPeers = new Map<string, PausedPeerActivity>();
    readonly #unsubscribeDrafts: () => void;
    readonly #unsubscribeFiles: () => void;
    readonly #unsubscribeQuotes: () => void;
    readonly #unsubscribeAnnotations: () => void;

    constructor(
        private readonly context: ActivityContext,
        readonly primaryId = 'local'
    ) {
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
        if ([...this.#sources].some(([id, source]) => source.supported && this.context.connected(id))) return 'ready';
        if ((!this.loaded && this.#sources.size === 0) || this.context.loading?.()) return 'loading';
        return 'unavailable';
    }

    chatCompletionsForDaemon(daemonId = this.primaryId): boolean {
        return (this.#sources.get(daemonId) ?? this.#pausedPeers.get(daemonId)?.source)?.chatCompletions ?? false;
    }

    failureReadsForDaemon(daemonId: string): boolean {
        return (this.#sources.get(daemonId) ?? this.#pausedPeers.get(daemonId)?.source)?.failureReads ?? false;
    }

    questionReadsForDaemon(daemonId: string): boolean {
        return (this.#sources.get(daemonId) ?? this.#pausedPeers.get(daemonId)?.source)?.questionReads ?? false;
    }

    readSyncSupportedForDaemon(daemonId = this.primaryId): boolean {
        return (this.#sources.get(daemonId) ?? this.#pausedPeers.get(daemonId)?.source)?.readSyncSupported ?? false;
    }

    draftSyncSupportedForDaemon(daemonId = this.primaryId): boolean {
        return (this.#sources.get(daemonId) ?? this.#pausedPeers.get(daemonId)?.source)?.draftSyncSupported ?? false;
    }

    /** Updates the cached remote composer-draft summary after a local push succeeds. */
    recordRemoteComposerDraft(daemonId: string | undefined, draft: SyncedComposerDraft): void {
        const id = daemonId ?? this.primaryId;
        const paused = this.#pausedPeers.get(id);
        const source = this.#sources.get(id) ?? paused?.source;
        const targetSet = source?.composerDrafts;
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
        for (const peer of this.#sources.values()) peer.composerDrafts.delete(key);
        for (const paused of this.#pausedPeers.values()) {
            paused.source.composerDrafts.delete(key);
            paused.composerDrafts.delete(key);
        }
    }

    /** Updates the cached remote new-chat-draft summary after a local push succeeds. */
    recordRemoteNewChatDraft(daemonId: string | undefined, draft: SyncedNewChatDraft): void {
        const id = daemonId ?? this.primaryId;
        const paused = this.#pausedPeers.get(id);
        const source = this.#sources.get(id) ?? paused?.source;
        const targetSet = source?.newChatDrafts;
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
        for (const peer of this.#sources.values()) peer.newChatDrafts.delete(draftId);
        for (const paused of this.#pausedPeers.values()) {
            paused.source.newChatDrafts.delete(draftId);
            paused.newChatDrafts.delete(draftId);
        }
    }

    /** Re-applies cached enrolled-peer read states after `uiProjectIdFor` resolves shared Spaces. */
    rehydratePeerReadStates(): void {
        for (const source of this.#sources.values()) {
            for (const [daemonProjectId, readState] of source.readStates) {
                this.context.projectUi(daemonProjectId).applyRemoteReadState(daemonProjectId, readState);
            }
        }
    }

    /** The cached read document before the next activity event is applied. */
    readStateForDaemon(projectId: ProjectId, daemonId: string): ChatReadState | undefined {
        return (this.#sources.get(daemonId) ?? this.#pausedPeers.get(daemonId)?.source)?.readStates.get(projectId);
    }

    /** Records a successful peer read update for later rehydration. */
    recordPeerReadState(daemonId: string, projectId: ProjectId, readState: ChatReadState): void {
        const source = this.#sources.get(daemonId) ?? this.#pausedPeers.get(daemonId)?.source;
        source?.readStates.set(projectId, readState);
    }

    #uiProjectId(projectId: ProjectId): ProjectId {
        return this.context.uiProjectId?.(projectId) ?? projectId;
    }

    #chatCompletionsFor(chatId: string): boolean {
        for (const peer of this.#sources.values()) {
            if (peer.chats.has(chatId)) return peer.chatCompletions;
        }
        return false;
    }

    /** One activity source per daemon, including this computer. */
    applySnapshot(
        snapshot: ActivitySnapshot | undefined,
        projects: readonly Project[],
        cursor: number,
        daemonId = this.primaryId
    ): void {
        this.dropPeer(daemonId);
        const chats = new Set<string>();
        const runs = new Set<string>();
        const readStates = new Map<ProjectId, ChatReadState>();
        const composerDrafts = new Set<string>();
        const newChatDrafts = new Set<string>();
        let source: ActivitySource = {
            supported: snapshot !== undefined,
            chatCompletions: snapshot?.chatCompletions === true,
            failureReads: snapshot?.failureReads === true,
            questionReads: snapshot?.questionReads === true,
            readSyncSupported: snapshot?.readStates !== undefined,
            draftSyncSupported: snapshot?.drafts !== undefined || snapshot?.newDrafts !== undefined,
            cursor,
            chats,
            runs,
            readStates,
            composerDrafts,
            newChatDrafts,
        };
        this.#sources.set(daemonId, source);
        source = this.#sources.get(daemonId)!;
        this.loaded = true;
        if (!snapshot) return;

        for (const project of projects) this.context.projectUi(project.id);
        this.#ingestSnapshot(
            snapshot,
            source.chatCompletions,
            source.chats,
            source.runs,
            source.composerDrafts,
            source.newChatDrafts,
            projects,
            daemonId,
            source.readStates
        );
    }

    /** Hides an offline peer's activity while retaining its feed cursor and cached objects for a resumable reconnect. */
    pausePeer(daemonId: string): void {
        const source = this.#sources.get(daemonId);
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
        this.#sources.set(daemonId, paused.source);
        for (const [id, chat] of paused.chats) this.chats.set(id, chat);
        for (const [id, run] of paused.runs) this.runs.set(id, run);
        for (const [key, draft] of paused.composerDrafts) this.remoteComposerDrafts.set(key, draft);
        for (const [id, draft] of paused.newChatDrafts) this.remoteNewChatDrafts.set(id, draft);
        this.flushPendingReadState(daemonId);
        return true;
    }

    flushPendingReadState(daemonId: string): void {
        const source = this.#sources.get(daemonId);
        if (!source?.readSyncSupported) return;
        for (const [projectId, remote] of source.readStates) {
            const chats = [...source.chats].filter(id => this.chats.get(id)?.projectId === projectId);
            this.context.flushPendingReadState?.(daemonId, projectId, remote, new Set(chats));
        }
    }

    /** Forgets an enrolled peer's visible and paused activity when it is revoked, replaced, or requires a full resync. */
    dropPeer(daemonId: string): void {
        this.#pausedPeers.delete(daemonId);
        const previous = this.#sources.get(daemonId);
        if (!previous) return;
        for (const id of previous.chats) this.chats.delete(id);
        for (const id of previous.runs) this.runs.delete(id);
        for (const key of previous.composerDrafts) this.remoteComposerDrafts.delete(key);
        for (const id of previous.newChatDrafts) this.remoteNewChatDrafts.delete(id);
        this.#sources.delete(daemonId);
    }

    /** Whether a peer's activity event is newer than its last applied cursor and ready for notifications. */
    peerAcceptsEvent(daemonId: string, cursor: number): boolean {
        const source = this.#sources.get(daemonId);
        return Boolean(source?.supported && cursor > source.cursor);
    }

    /**
     * What a snapshot tells that was not known, as the events to announce: at most one for each chat, and only what still holds. A question that is still open comes before a failure, and
     * that before an answer nobody has read. Takes the read marks of the snapshot, so an answer read on another device is not announced. A chat that `began` meanwhile is
     * announced only when it waits for the person: its failure may be an old one, of a chat that came back from the archive.
     */
    missed(snapshot: ActivitySnapshot | undefined, cursor: number, daemonId: string): MissedActivity[] {
        if (!snapshot || !this.#sources.get(daemonId)?.supported) return [];
        const chats = this.#automationChats.without(snapshot.chats);
        const completions = snapshot.chatCompletions === true;
        const runs = Map.groupBy(
            snapshot.runs.filter(run => run.parentRunId === undefined),
            run => run.chatId
        );
        return chats.flatMap((chat): MissedActivity[] => {
            const before = this.chats.get(chat.id);
            if (before?.archivedAt !== undefined || chat.archivedAt !== undefined) return [];
            const ui = this.context.projectUi(chat.projectId);
            const readState = snapshot.readStates?.[chat.projectId];
            if (readState) ui.applyRemoteReadState(chat.projectId, readState);
            const isNews = (
                key: string,
                completion: ActivityChat['completion'],
                previous: { id: string } | undefined
            ) => {
                if (!completion || completion.id === previous?.id) return false;
                ui.noteChatCompletion(key, completion.id);
                return ui.hasUnreadChatCompletion({ id: key, completion }, undefined, true);
            };
            const changed = (is: (run: ActivityRun) => boolean) =>
                runs.get(chat.id)?.find(run => {
                    const known = this.runs.get(run.id);
                    return is(run) && (known ? !is(known) : !before);
                });
            const run =
                changed(candidate => shownRunStatus(candidate) === 'waiting_user') ??
                (before && changed(candidate => candidate.status === 'failed')) ??
                (completions || !before
                    ? undefined
                    : changed(candidate => candidate.status === 'succeeded' && ui.hasUnreadCompletion(candidate)));
            const event = { cursor, at: Date.now(), projectId: chat.projectId };
            if (run)
                return [
                    {
                        event: { ...event, data: { type: 'run.upserted', run: run as Run } },
                        ...(!before && { began: chat }),
                    },
                ];
            if (!before) return [];
            const isDone = completions && isNews(chat.id, chat.completion, before.completion);
            const { intermediateReply, ...finished } = chat;
            if (isDone) return [{ event: { ...event, data: { type: 'chat.upserted', chat: finished as Chat } } }];
            return isNews(`reply:${chat.id}`, intermediateReply, before.intermediateReply)
                ? [{ event: { ...event, data: { type: 'chat.upserted', chat: chat as Chat } } }]
                : [];
        });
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
        const chats = this.#automationChats.without(snapshot.chats);
        if (snapshot.readStates !== undefined) {
            const chatsByProject = new Map<ProjectId, ActivityChat[]>();
            for (const chat of chats) {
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
        for (const chat of chats) {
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
            if (this.#automationChats.ownsRun(run)) continue;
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

    applyEvent(event: ClowdyEvent, daemonId = this.primaryId): void {
        const source = this.#sources.get(daemonId);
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
                if (this.#automationChats.owns(data.chat)) break;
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
                if (this.#automationChats.ownsRun(data.run)) break;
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
        const disconnectedSources: ActivitySource[] = [];
        const connectedSources: ActivitySource[] = [];
        for (const [id, source] of this.#sources) {
            if (this.context.connected(id)) connectedSources.push(source);
            else disconnectedSources.push(source);
        }
        let disconnectedChats: Set<string> | undefined;
        let disconnectedRuns: Set<string> | undefined;
        let disconnectedComposerDrafts: Set<string> | undefined;
        let disconnectedNewChatDrafts: Set<string> | undefined;
        if (disconnectedSources.length > 0) {
            disconnectedChats = new Set<string>();
            disconnectedRuns = new Set<string>();
            disconnectedComposerDrafts = new Set<string>();
            disconnectedNewChatDrafts = new Set<string>();
            for (const source of disconnectedSources) {
                for (const id of source.chats) disconnectedChats.add(id);
                for (const id of source.runs) disconnectedRuns.add(id);
                for (const key of source.composerDrafts) disconnectedComposerDrafts.add(key);
                for (const id of source.newChatDrafts) disconnectedNewChatDrafts.add(id);
            }
            for (const source of connectedSources) {
                for (const id of source.chats) disconnectedChats.delete(id);
                for (const id of source.runs) disconnectedRuns.delete(id);
                for (const key of source.composerDrafts) disconnectedComposerDrafts.delete(key);
                for (const id of source.newChatDrafts) disconnectedNewChatDrafts.delete(id);
            }
        }
        const liveRun = (id: string) => (disconnectedRuns?.has(id) ? undefined : this.runs.get(id));
        const byProject = new Map(spaces.map(space => [space.projectId, space]));
        const chats = [...this.chats.values()].filter(
            chat => chat.archivedAt === undefined && !disconnectedChats?.has(chat.id)
        );
        const byRoot = new Map(
            chats.flatMap(chat => (chat.orchestratorRunId ? [[chat.orchestratorRunId, chat] as const] : []))
        );
        const busyBelow = new Set<string>();
        const markAncestors = (chat: ActivityChat, includeSelf: boolean) => {
            let id = includeSelf ? chat.id : chat.parentChatId;
            const visited = new Set<string>();
            while (id && !visited.has(id) && !disconnectedChats?.has(id)) {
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
            const run = chat.orchestratorRunId ? liveRun(chat.orchestratorRunId) : undefined;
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
            if (run.parentRunId === undefined || run.archivedAt !== undefined || disconnectedRuns?.has(run.id))
                continue;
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
            if (!disconnectedComposerDrafts?.has(remote.key)) remoteDraftChatIds.add(remote.chatId);
        }
        for (const chat of chats) {
            const run = chat.orchestratorRunId ? liveRun(chat.orchestratorRunId) : undefined;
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
            const run = chat.orchestratorRunId && liveRun(chat.orchestratorRunId);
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
            space.working = space.entries.some(entry => {
                if (entry.draftOnly || entry.attention) return false;
                if (!entry.unread) return true;
                const run = entry.intermediateReply ? liveRun(entry.id) : undefined;
                return Boolean(run && working(run));
            });
            space.attention = space.entries.some(entry => entry.attention);
            const selected = new Map(space.entries.map(entry => [entry.id, entry]));
            const nodes = new Map<string, { entry: ActivityEntry; parent?: string }>();
            for (const chat of chats) {
                if (this.#uiProjectId(chat.projectId) !== space.projectId) continue;
                const run = chat.orchestratorRunId ? liveRun(chat.orchestratorRunId) : undefined;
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
                    disconnectedRuns?.has(run.id) ||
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
            const workingInside = new Set<string>();
            for (const [key, node] of nodes) {
                if (node.entry.context) continue;
                let current: string | undefined = key;
                const visited = new Set<string>();
                while (current && nodes.has(current) && !visited.has(current)) {
                    visited.add(current);
                    included.add(current);
                    current = nodes.get(current)?.parent;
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
                if (disconnectedNewChatDrafts?.has(remote.id)) continue;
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

    /** Whether a daemon currently has any non-archived running or working chat (optionally scoped to one Space). */
    hasWorkingChatsOnDevice(daemonId: string, projectId?: ProjectId): boolean {
        const source = this.#sources.get(daemonId);
        if (!source || !this.context.connected(daemonId)) return false;
        const matchesProject = (chatProjectId: ProjectId) =>
            projectId === undefined || chatProjectId === projectId || this.#uiProjectId(chatProjectId) === projectId;
        const byRoot = new Map<string, ActivityChat>();
        for (const chatId of source.chats) {
            const chat = this.chats.get(chatId);
            if (!chat) continue;
            if (chat.orchestratorRunId) byRoot.set(chat.orchestratorRunId, chat);
            if (chat.archivedAt !== undefined || !matchesProject(chat.projectId)) continue;
            if (chat.workPending === true) return true;
            const run = chat.orchestratorRunId ? this.runs.get(chat.orchestratorRunId) : undefined;
            if (run && run.archivedAt === undefined && !isTerminalRunStatus(run.status)) return true;
        }
        for (const runId of source.runs) {
            const run = this.runs.get(runId);
            if (!run || run.archivedAt !== undefined || isTerminalRunStatus(run.status)) continue;
            const chat = byRoot.get(run.rootRunId);
            if (chat) {
                if (chat.archivedAt !== undefined || !matchesProject(chat.projectId)) continue;
                return true;
            }
            if (projectId === undefined) return true;
        }
        return false;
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
