import { type ComposerDoc, emptyComposerDoc } from '@clowdy/components/RichInput';
import {
    chatIdFromComposerDraftKey,
    isValidSyncedComposerDoc,
    QUESTION_ANSWERED_REASON,
    syncedComposerDocHasContent,
} from '@clowdy/protocol';

import { TransportError } from '../../daemon/transport';
import { existingState, listExistingDraftKeys, updateExisting } from './existingChatJournal';

import type {
    ChatId,
    ProjectId,
    SyncedComposerDoc,
    SyncedComposerDraft,
    SyncedComposerDraftInput,
    SyncedDraftFile,
    SyncedReplyMessage,
} from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';
import type { ReplyMessage } from '../../stream/MessageActions';
import type { DraftFile } from './composerFiles';

/** How long typing waits before pushing a composer draft update to the daemon. */
export const COMPOSER_DRAFT_SYNC_DELAY_MS = 400;

export interface ComposerDraftSyncTarget {
    daemonId: string;
    projectId: ProjectId;
    transport: Transport;
}

export interface ComposerDraftSyncAdapter {
    resolveTarget: (chatId: ChatId) => ComposerDraftSyncTarget | undefined;
    onLocalDraftSynced?: (draft: SyncedComposerDraft) => void;
    onLocalDraftDeleted?: (daemonId: string, projectId: ProjectId, chatId: ChatId, key: string) => void;
}

interface LocalSyncBridge {
    syncDoc?: (key: string, doc: ComposerDoc) => void;
    syncFiles?: (key: string, files: readonly DraftFile[]) => void;
    syncReply?: () => void;
}

interface KeySyncState {
    lastRevision: number;
    dirty: boolean;
    inFlight: boolean;
    pendingImmediate: boolean;
    localVersion: number;
    timer?: ReturnType<typeof setTimeout>;
    /** A remote draft that came while this device had its own edit or request under way. */
    deferredRemote?: { draft: SyncedComposerDraft; daemonId?: string };
    knownRemote?: boolean;
    /** When the daemon last told of this draft, by an answer or an event (`performance.now`). A snapshot asked for earlier is older. */
    heardAt?: number;
}

/** Extracts only uploaded ready attachments into protocol `SyncedDraftFile` entries (never `uploading`, `error`, `source`, or `preview`). */
export function toSyncedDraftFiles(files: readonly DraftFile[]): SyncedDraftFile[] {
    return files.flatMap(file =>
        file.status === 'ready' && file.attachment
            ? [
                  {
                      key: file.key,
                      name: file.name,
                      mediaType: file.mediaType,
                      size: file.size,
                      attachment: {
                          id: file.attachment.id,
                          name: file.attachment.name,
                          mediaType: file.attachment.mediaType,
                          size: file.attachment.size,
                      },
                  },
              ]
            : []
    );
}

/** Whether two `DraftFile` lists have the exact same synced (ready, uploaded) attachment representation. */
export function sameSyncedDraftFiles(a: readonly DraftFile[], b: readonly DraftFile[]): boolean {
    const sa = toSyncedDraftFiles(a);
    const sb = toSyncedDraftFiles(b);
    if (sa.length !== sb.length) return false;
    for (let i = 0; i < sa.length; i++) {
        const fa = sa[i]!;
        const fb = sb[i]!;
        if (
            fa.key !== fb.key ||
            fa.name !== fb.name ||
            fa.mediaType !== fb.mediaType ||
            fa.size !== fb.size ||
            fa.attachment.id !== fb.attachment.id ||
            fa.attachment.name !== fb.attachment.name ||
            fa.attachment.mediaType !== fb.attachment.mediaType ||
            fa.attachment.size !== fb.attachment.size
        ) {
            return false;
        }
    }
    return true;
}

/** Sanitizes a `ReplyMessage` into a strict protocol `SyncedReplyMessage`. */
export function toSyncedReplyMessage(reply: ReplyMessage | undefined): SyncedReplyMessage | undefined {
    if (!reply) return undefined;
    return {
        role: reply.role,
        text: reply.text,
        ...(reply.itemId ? { itemId: reply.itemId } : {}),
        ...(reply.chatId ? { chatId: reply.chatId } : {}),
    };
}

/** Validates and normalizes a `ComposerDoc` into a protocol-safe `SyncedComposerDoc`. */
export function toSyncedComposerDoc(doc: ComposerDoc | undefined): SyncedComposerDoc {
    if (doc && isValidSyncedComposerDoc(doc)) return doc;
    return emptyComposerDoc() as SyncedComposerDoc;
}

/** What a stored draft would be saved as. */
function localContent({ doc, files, reply }: ReturnType<typeof existingState>) {
    return { doc: toSyncedComposerDoc(doc), files: toSyncedDraftFiles(files), reply: toSyncedReplyMessage(reply) };
}

/** Whether the synced portion of a composer draft has no text/mentions, no ready files, and no reply quote. */
export function isSyncedComposerDraftEmpty(
    doc: SyncedComposerDoc,
    files: readonly SyncedDraftFile[],
    reply: SyncedReplyMessage | undefined
): boolean {
    return !syncedComposerDocHasContent(doc) && files.length === 0 && reply === undefined;
}

/** The same text for the same synced content, whatever order the daemon gives the fields in. */
function draftContent({ doc, files, reply }: Pick<SyncedComposerDraft, 'doc' | 'files' | 'reply'>): string {
    return JSON.stringify([
        doc,
        files.map(file => [file.key, file.attachment.id]),
        reply && [reply.role, reply.text, reply.itemId, reply.chatId],
    ]);
}

export function mergeRemoteDraftFiles(
    localFiles: readonly DraftFile[],
    remoteFiles: readonly SyncedDraftFile[]
): DraftFile[] {
    const previews = new Map<string, string>();
    for (const file of localFiles) {
        if (file.preview && file.attachment) {
            previews.set(`${file.key}\0${file.attachment.id}`, file.preview);
        }
    }
    const hydrated: DraftFile[] = remoteFiles.map(file => {
        const preview = previews.get(`${file.key}\0${file.attachment.id}`);
        return {
            key: file.key,
            name: file.name,
            mediaType: file.mediaType,
            size: file.size,
            status: 'ready' as const,
            attachment: { ...file.attachment },
            ...(preview && { preview }),
        };
    });
    const hydratedKeys = new Set(hydrated.map(file => file.key));
    const uploading = localFiles.filter(file => file.status === 'uploading' && !hydratedKeys.has(file.key));
    return [...hydrated, ...uploading];
}

/** Tracks active focused draft keys (both existing-chat/question keys and `@new-chat:<projectId>:<draftId>` keys). */
const focusedKeys = new Set<string>();
const blurListeners = new Set<(key: string) => void>();
const flushListeners = new Set<(key: string) => void>();

export function subscribeDraftBlur(listener: (key: string) => void): () => void {
    blurListeners.add(listener);
    return () => void blurListeners.delete(listener);
}

export function subscribeDraftFlush(listener: (key: string) => void): () => void {
    flushListeners.add(listener);
    return () => void flushListeners.delete(listener);
}

export function setComposerDraftFocused(key: string, focused: boolean): void {
    if (focused) {
        focusedKeys.add(key);
        return;
    }
    const wasFocused = focusedKeys.delete(key);
    if (!wasFocused) return;
    composerDraftSync.handleBlur(key);
    for (const listener of blurListeners) listener(key);
}

/** Immediately flushes any pending debounced sync for `key` (used on unmount / chat switch). */
export function flushComposerDraft(key: string): void {
    void composerDraftSync.flushKey(key);
    for (const listener of flushListeners) listener(key);
}

/** The daemon refuses a draft of a question that has its answer: what is left here is a copy of what was sent, or words nobody can send. */
const isAnsweredQuestion = (error: unknown): boolean =>
    error instanceof TransportError &&
    error.status === 409 &&
    (error.details as { reason?: unknown } | undefined)?.reason === QUESTION_ANSWERED_REASON;

const localBridge: LocalSyncBridge = {};

export function registerComposerDraftBridge(patch: LocalSyncBridge): void {
    Object.assign(localBridge, patch);
}

/**
 * Coordinates debounced pushes, immediate flushes, revision tracking, one-time local migration, and
 * focus-safe remote hydration for existing-chat (`<chatId>`) and `ask_user` (`question:<chatId>:*`) drafts.
 */
export class ComposerDraftSync {
    readonly #adapters = new Set<ComposerDraftSyncAdapter>();
    readonly #keys = new Map<string, KeySyncState>();
    readonly #migratedProjects = new Set<string>();
    readonly #remoteKeysByProject = new Map<string, Set<string>>();
    readonly #unsupportedDaemons = new Set<string>();

    registerAdapter(adapter: ComposerDraftSyncAdapter): () => void {
        this.#adapters.add(adapter);
        return () => {
            this.#adapters.delete(adapter);
            if (this.#adapters.size === 0) {
                for (const state of this.#keys.values()) clearTimeout(state.timer);
                this.#keys.clear();
                this.#migratedProjects.clear();
                this.#remoteKeysByProject.clear();
                this.#unsupportedDaemons.clear();
            }
        };
    }

    #resolveAdapterAndTarget(
        chatId: ChatId
    ): { adapter: ComposerDraftSyncAdapter; target: ComposerDraftSyncTarget } | undefined {
        for (const adapter of this.#adapters) {
            const target = adapter.resolveTarget(chatId);
            if (target && !this.#unsupportedDaemons.has(target.daemonId)) {
                return { adapter, target };
            }
        }
        return undefined;
    }

    #stateOf(key: string): KeySyncState {
        let state = this.#keys.get(key);
        if (!state) {
            state = { lastRevision: 0, dirty: false, inFlight: false, pendingImmediate: false, localVersion: 0 };
            this.#keys.set(key, state);
        }
        return state;
    }

    /** Records a local user edit to an existing-chat or `question:*` draft and schedules or flushes sync. */
    notifyLocalChange(key: string, { immediate = false }: { immediate?: boolean } = {}): void {
        // First of all, so that an edit made with no daemon to send it to is not taken for a saved one later.
        const { synced } = existingState(key);
        if (synced && !synced.edited) updateExisting(key, { synced: { ...synced, edited: true } });
        const chatId = chatIdFromComposerDraftKey(key);
        if (!chatId) return;
        const resolved = this.#resolveAdapterAndTarget(chatId);
        if (!resolved) return;

        const state = this.#stateOf(key);
        state.localVersion++;
        state.dirty = true;
        state.deferredRemote = undefined;

        if (immediate) {
            state.pendingImmediate = true;
            clearTimeout(state.timer);
            state.timer = undefined;
            void this.flushKey(key);
            return;
        }

        clearTimeout(state.timer);
        state.timer = setTimeout(() => {
            state.timer = undefined;
            void this.flushKey(key);
        }, COMPOSER_DRAFT_SYNC_DELAY_MS);
    }

    /** Called when an editor loses focus or unmounts; flushes pending local edits and applies any deferred remote update if idle. */
    handleBlur(key: string): void {
        const state = this.#keys.get(key);
        if (!state) return;
        if (state.dirty) {
            state.pendingImmediate = true;
            clearTimeout(state.timer);
            state.timer = undefined;
            void this.flushKey(key);
            return;
        }
        if (!state.inFlight && state.deferredRemote) {
            const deferred = state.deferredRemote;
            state.deferredRemote = undefined;
            this.#applyDraft(deferred.draft, deferred.daemonId);
        }
    }

    /** Immediately flushes any dirty local draft for `key` to its daemon. */
    async flushKey(key: string): Promise<void> {
        const chatId = chatIdFromComposerDraftKey(key);
        if (!chatId) return;
        const state = this.#keys.get(key);
        if (!state || !state.dirty) return;
        if (state.inFlight) return;

        clearTimeout(state.timer);
        state.timer = undefined;

        const resolved = this.#resolveAdapterAndTarget(chatId);
        if (!resolved) {
            state.dirty = false;
            return;
        }

        const { adapter, target } = resolved;
        const { doc, files, reply } = localContent(existingState(key));
        const empty = isSyncedComposerDraftEmpty(doc, files, reply);

        // If the draft is empty and was never known to exist remotely, skip a redundant DELETE.
        if (empty && !state.knownRemote && state.lastRevision === 0) {
            state.dirty = false;
            return;
        }

        const sendVersion = state.localVersion;
        state.dirty = false;
        state.pendingImmediate = false;
        state.inFlight = true;
        let answered = false;

        try {
            if (empty) {
                const deleteFn = target.transport.deleteComposerDraft;
                if (typeof deleteFn !== 'function') return;
                adapter.onLocalDraftDeleted?.(target.daemonId, target.projectId, chatId, key);
                await deleteFn.call(target.transport, target.projectId, key);
                state.lastRevision = 0;
                state.knownRemote = false;
                state.heardAt = performance.now();
                if (state.localVersion === sendVersion) updateExisting(key, { synced: undefined, sending: undefined });
                this.#remoteKeysByProject.get(`${target.daemonId}\0${target.projectId}`)?.delete(key);
            } else {
                const upsertFn = target.transport.upsertComposerDraft;
                if (typeof upsertFn !== 'function') return;
                const body: SyncedComposerDraftInput = {
                    chatId,
                    doc,
                    files,
                    ...(reply !== undefined && { reply }),
                };
                updateExisting(key, { sending: { daemonId: target.daemonId, content: draftContent(body) } });
                const saved = await upsertFn.call(target.transport, target.projectId, key, body);
                state.lastRevision = Math.max(state.lastRevision, saved.revision);
                state.knownRemote = true;
                // The echo of this save can come before its response. Kept, it would bring the draft back after a delete resets the revision.
                if (state.deferredRemote && state.deferredRemote.draft.revision <= saved.revision) {
                    state.deferredRemote = undefined;
                }
                state.heardAt = performance.now();
                updateExisting(key, {
                    synced: {
                        daemonId: target.daemonId,
                        revision: saved.revision,
                        updatedAt: saved.updatedAt,
                        ...(state.localVersion !== sendVersion && { edited: true }),
                    },
                    sending: undefined,
                });
                this.#trackRemoteKey(target.daemonId, target.projectId, key);
                adapter.onLocalDraftSynced?.(saved);
            }
        } catch (error) {
            if (isAnsweredQuestion(error)) {
                answered = true;
            } else if (
                error instanceof TransportError &&
                error.status === 404 &&
                !error.message.includes('Chat') &&
                !error.message.includes('Project')
            ) {
                this.#unsupportedDaemons.add(target.daemonId);
            } else if (
                !(
                    error instanceof TransportError &&
                    error.status !== undefined &&
                    error.status >= 400 &&
                    error.status < 500
                )
            ) {
                // Keep dirty on transient failure so the next edit, blur, or reconnect retries.
                if (state.localVersion === sendVersion) state.dirty = true;
            }
        } finally {
            state.inFlight = false;
        }

        // If the user typed or cleared again while the request was in flight, push the newer local version.
        if (state.localVersion > sendVersion) {
            state.dirty = true;
            if (state.pendingImmediate) {
                clearTimeout(state.timer);
                state.timer = undefined;
                void this.flushKey(key);
            } else if (!state.timer) {
                state.timer = setTimeout(() => {
                    state.timer = undefined;
                    void this.flushKey(key);
                }, COMPOSER_DRAFT_SYNC_DELAY_MS);
            }
            return;
        }

        if (answered) {
            this.#applyDelete(key, target.daemonId, target.projectId, true);
            return;
        }

        // Apply any newer remote update that arrived while our request was in flight.
        if (state.deferredRemote && !state.dirty) {
            const deferred = state.deferredRemote;
            state.deferredRemote = undefined;
            this.#applyDraft(deferred.draft, deferred.daemonId);
        }
    }

    #trackRemoteKey(daemonId: string, projectId: ProjectId, key: string): void {
        const projectKey = `${daemonId}\0${projectId}`;
        let keys = this.#remoteKeysByProject.get(projectKey);
        if (!keys) {
            keys = new Set();
            this.#remoteKeysByProject.set(projectKey, keys);
        }
        keys.add(key);
    }

    /** Takes in a `composerDraft.upserted` event. */
    applyRemoteDraft(draft: SyncedComposerDraft, daemonId?: string): boolean {
        this.#stateOf(draft.key).heardAt = performance.now();
        return this.#applyDraft(draft, daemonId);
    }

    /** Takes in a `composerDraft.deleted` event. */
    applyRemoteDelete(key: string, daemonId?: string, projectId?: ProjectId): boolean {
        this.#stateOf(key).heardAt = performance.now();
        return this.#applyDelete(key, daemonId, projectId);
    }

    /** Hydrates a remote `SyncedComposerDraft` from a snapshot or an event safely. */
    #applyDraft(draft: SyncedComposerDraft, daemonId?: string): boolean {
        const state = this.#stateOf(draft.key);
        if (draft.revision <= state.lastRevision) return false;

        if (daemonId) this.#trackRemoteKey(daemonId, draft.projectId, draft.key);
        state.knownRemote = true;

        // Pending unsent local edits (focused or debouncing), in-flight syncs, and local PendingSend recovery
        // must never be clobbered by a remote echo or update.
        if (state.inFlight || state.dirty || existingState(draft.key).pending) {
            if (!state.deferredRemote || draft.revision > state.deferredRemote.draft.revision) {
                state.deferredRemote = { draft, daemonId };
            }
            return false;
        }

        const current = existingState(draft.key);

        // The app closed before it saved the last edit, and the daemon still has the draft that edit was made to: the edit goes on, words or none.
        const { synced, sending } = current;
        const editedHere =
            synced?.edited &&
            synced.daemonId === daemonId &&
            synced.revision === draft.revision &&
            synced.updatedAt === draft.updatedAt;
        const content = draftContent(draft);
        const savedHere = sending?.daemonId === daemonId && sending?.content === content;
        if (editedHere || (savedHere && draftContent(localContent(current)) !== content)) {
            state.lastRevision = draft.revision;
            this.notifyLocalChange(draft.key, { immediate: true });
            return false;
        }

        const nextDoc = toSyncedComposerDoc(draft.doc);
        const nextFiles = mergeRemoteDraftFiles(current.files, draft.files);
        const nextReply = draft.reply ? { ...draft.reply } : undefined;

        state.lastRevision = draft.revision;
        updateExisting(draft.key, {
            doc: nextDoc,
            files: nextFiles,
            reply: nextReply,
            synced: daemonId ? { daemonId, revision: draft.revision, updatedAt: draft.updatedAt } : undefined,
            sending: undefined,
        });
        localBridge.syncDoc?.(draft.key, nextDoc);
        localBridge.syncFiles?.(draft.key, nextFiles);
        localBridge.syncReply?.();
        return true;
    }

    /** Clears a draft the daemon no longer has without clobbering unsaved edits or recovery state. `discard`: its question is answered, so edits go too. */
    #applyDelete(key: string, daemonId?: string, projectId?: ProjectId, discard = false): boolean {
        if (daemonId && projectId) {
            this.#remoteKeysByProject.get(`${daemonId}\0${projectId}`)?.delete(key);
        }
        const state = this.#stateOf(key);
        state.knownRemote = false;
        state.deferredRemote = undefined;

        if (state.inFlight || state.dirty || existingState(key).pending) {
            state.lastRevision = 0;
            return false;
        }

        state.lastRevision = 0;
        const current = existingState(key);
        const local = localContent(current);
        // Words the app closed on before saving them were never in the draft that is gone.
        if (!discard && current.synced?.edited && !isSyncedComposerDraftEmpty(local.doc, local.files, local.reply)) {
            this.notifyLocalChange(key, { immediate: true });
            return false;
        }
        const uploading = current.files.filter(file => file.status === 'uploading');
        const empty = emptyComposerDoc();
        // The echo of this device's own delete finds the box empty, and the person may be writing the message anew; words taken away here went elsewhere.
        const takenAway = !isSyncedComposerDraftEmpty(local.doc, local.files, local.reply);
        updateExisting(key, {
            doc: empty,
            files: uploading,
            reply: undefined,
            synced: undefined,
            sending: undefined,
            ...(takenAway && { queuePlace: undefined }),
        });
        localBridge.syncDoc?.(key, empty);
        localBridge.syncFiles?.(key, uploading);
        localBridge.syncReply?.();
        return true;
    }

    /**
     * Hydrates `ProjectSnapshot.composerDrafts`, removes previously-synced drafts that vanished between snapshots,
     * and performs one-time migration of non-empty local drafts that the daemon does not yet hold. `requestedAt` (`performance.now`) is when the
     * snapshot was asked for: it says nothing of a draft the daemon told of since.
     */
    reconcileProjectSnapshot(
        daemonId: string,
        projectId: ProjectId,
        remoteDrafts: readonly SyncedComposerDraft[],
        chatIds: ReadonlySet<ChatId>,
        requestedAt = Infinity
    ): void {
        const projectKey = `${daemonId}\0${projectId}`;
        const previousRemote = this.#remoteKeysByProject.get(projectKey);
        const remoteByKey = new Map<string, SyncedComposerDraft>();

        const newerHere = (key: string) => (this.#keys.get(key)?.heardAt ?? -1) > requestedAt;
        const remoteKeys = new Set([...(previousRemote ?? [])].filter(newerHere));

        for (const draft of remoteDrafts) {
            remoteByKey.set(draft.key, draft);
            if (newerHere(draft.key)) continue;
            remoteKeys.add(draft.key);
            this.#applyDraft(draft, daemonId);
        }

        // Keys that existed remotely on an earlier snapshot and are now gone were deleted elsewhere.
        if (previousRemote) {
            for (const key of [...previousRemote]) {
                if (!remoteByKey.has(key) && !newerHere(key)) {
                    this.#applyDelete(key, daemonId, projectId);
                }
            }
        }
        this.#remoteKeysByProject.set(projectKey, remoteKeys);

        // One-time migration of non-empty local drafts belonging to loaded chats in this project.
        if (!this.#migratedProjects.has(projectKey)) {
            this.#migratedProjects.add(projectKey);
            for (const draftKey of listExistingDraftKeys()) {
                if (remoteByKey.has(draftKey) || newerHere(draftKey)) continue;
                const chatId = chatIdFromComposerDraftKey(draftKey);
                if (!chatId || !chatIds.has(chatId)) continue;
                // A chat two daemons know keeps its drafts on one of them, and only that one can say a draft is gone.
                const target = this.#resolveAdapterAndTarget(chatId)?.target;
                if (target && target.daemonId !== daemonId) continue;
                const local = existingState(draftKey);
                const { doc, files, reply } = localContent(local);
                if (isSyncedComposerDraftEmpty(doc, files, reply)) continue;
                // The daemon had this draft and it is gone: it was sent or cleared while this device was away.
                if (local.synced?.daemonId === daemonId && !local.synced.edited) {
                    this.#applyDelete(draftKey, daemonId, projectId);
                    continue;
                }
                this.notifyLocalChange(draftKey, { immediate: true });
            }
        }

        // Retry any dirty drafts for chats in this project (e.g., after reconnect).
        for (const [key, state] of this.#keys) {
            if (!state.dirty || state.inFlight) continue;
            const chatId = chatIdFromComposerDraftKey(key);
            if (chatId && chatIds.has(chatId)) {
                void this.flushKey(key);
            }
        }
    }

    /** Cancels timers and drops tracking state for a deleted chat and all its `question:<chatId>:*` keys. */
    forgetChat(chatId: ChatId): void {
        const questionPrefix = `question:${chatId}:`;
        for (const [key, state] of [...this.#keys.entries()]) {
            if (key === chatId || key.startsWith(questionPrefix)) {
                clearTimeout(state.timer);
                this.#keys.delete(key);
            }
        }
        for (const keys of this.#remoteKeysByProject.values()) {
            for (const key of [...keys]) {
                if (key === chatId || key.startsWith(questionPrefix)) keys.delete(key);
            }
        }
    }

    /** Clears all timers and in-memory sync state (for tests and hot reload). */
    dispose(): void {
        for (const state of this.#keys.values()) clearTimeout(state.timer);
        this.#keys.clear();
        this.#migratedProjects.clear();
        this.#remoteKeysByProject.clear();
        this.#unsupportedDaemons.clear();
        this.#adapters.clear();
        focusedKeys.clear();
    }
}

export const composerDraftSync = new ComposerDraftSync();

export function notifyComposerDraftChanged(key: string, options?: { immediate?: boolean }): void {
    composerDraftSync.notifyLocalChange(key, options);
}
