import { type ComposerDoc, emptyComposerDoc } from '@clowdy/components/RichInput';
import { commandSchema, newChatAnnotationDraftKey, syncedComposerDocHasContent } from '@clowdy/protocol';
import { makeAutoObservable, observableRef, runInAction } from 'mobx';

import { TransportError } from '../daemon/transport';
import { samePath } from '../features/agents/workspaceChoice';
import { type AnnotationEdit, registerNewChatAnnotations } from '../features/chats/composerAnnotations';
import { draftOf, dropDraft, hasDraftWords, syncDraft } from '../features/chats/composerDrafts';
import { filesOf, syncFiles } from '../features/chats/composerFiles';
import { replyQuoteOf, syncReplyQuoteFor } from '../features/chats/composerQuotes';
import { saveDraftStorage } from '../features/chats/draftStorage';
import {
    COMPOSER_DRAFT_SYNC_DELAY_MS,
    mergeRemoteDraftFiles,
    sameSyncedDraftFiles,
    subscribeDraftBlur,
    subscribeDraftFlush,
    toSyncedComposerDoc,
    toSyncedDraftFiles,
    toSyncedReplyMessage,
} from '../features/chats/draftSync';
import { registerNewChatFiles } from '../features/chats/newChatFileStore';
import { browserStorage, type KeyValueStorage, readStored, writeStored } from './storage';

import type {
    Attachment,
    BrowserAnnotation,
    Chat,
    ChatWorkspaceChoice,
    Command,
    FolderId,
    ProjectId,
    SyncedNewChatDraft,
    SyncedNewChatDraftInput,
} from '@clowdy/protocol';
import type { Transport } from '../daemon/transport';
import type { DraftFile } from '../features/chats/composerFiles';
import type { ReplyMessage } from '../stream/MessageActions';

export interface NewChatDraftSyncTarget {
    daemonId: string;
    projectId: ProjectId;
    transport: Transport;
}

export interface NewChatDraftSync {
    localDaemonId?: string;
    deviceForProject?: (projectId: ProjectId) => string | undefined;
    resolveTarget: (uiProjectId: ProjectId, daemonId?: string) => NewChatDraftSyncTarget | undefined;
    onSynced?: (daemonId: string, draft: SyncedNewChatDraft) => void;
    onDeleted?: (daemonId: string, projectId: ProjectId, draftId: string) => void;
}

type DeferredNewDraftRemote =
    | { kind: 'upsert'; draft: SyncedNewChatDraft; stampedDaemonId: string | undefined; daemonId: string }
    | { kind: 'delete'; daemonId?: string; daemonProjectId?: ProjectId };

interface NewDraftSyncState {
    lastRevision: number;
    dirty: boolean;
    inFlight?: { target: NewChatDraftSyncTarget; kind: 'upsert' | 'delete' };
    pendingDelete?: NewChatDraftSyncTarget;
    movedFrom?: Set<string>;
    pendingImmediate: boolean;
    localVersion: number;
    timer?: ReturnType<typeof setTimeout>;
    deferredRemote?: DeferredNewDraftRemote;
    knownRemote?: boolean;
    knownRemoteDaemonId?: string;
    knownRemoteProjectId?: ProjectId;
    deletedLocally?: boolean;
}

function toSyncedWorkspaceChoice(workspace: ChatWorkspaceChoice | null): ChatWorkspaceChoice | null {
    if (!workspace) return null;
    if (workspace.mode === 'existing') {
        return workspace.path ? { mode: 'existing', path: workspace.path } : null;
    }
    if (workspace.mode === 'main') {
        return { mode: 'main', branch: workspace.branch };
    }
    return {
        mode: 'new',
        ...(workspace.base ? { base: workspace.base } : {}),
        ...(workspace.branchPrefix !== undefined && { branchPrefix: workspace.branchPrefix }),
        ...(workspace.branchName !== undefined && { branchName: workspace.branchName }),
    };
}

function toSyncedNewChatDraftInput(draft: NewChatDraft): SyncedNewChatDraftInput {
    const doc = toSyncedComposerDoc(draft.doc);
    const files = toSyncedDraftFiles(draft.files ?? []);
    const attachments: Attachment[] = (draft.attachments ?? []).map(({ id, name, mediaType, size }) => ({
        id,
        name,
        mediaType,
        size,
    }));
    const reply = toSyncedReplyMessage(draft.reply);
    return {
        folderId: draft.folderId,
        workspace: toSyncedWorkspaceChoice(draft.workspace),
        doc,
        files,
        attachments,
        ...(reply !== undefined && { reply }),
        ...(draft.engine ? { engine: draft.engine } : {}),
        ...(draft.model ? { model: draft.model } : {}),
        ...(draft.effort ? { effort: draft.effort } : {}),
        ...(draft.fast !== undefined && { fast: draft.fast }),
        ...(draft.taskId ? { taskId: draft.taskId } : {}),
    };
}

function hasSyncedNewChatContent(input: SyncedNewChatDraftInput): boolean {
    return (
        syncedComposerDocHasContent(input.doc) ||
        input.files.length > 0 ||
        input.attachments.length > 0 ||
        input.reply !== undefined
    );
}

export interface NewChatDraft {
    readonly id: string;
    readonly daemonId?: string;
    readonly folderId: FolderId | null;
    readonly workspace: ChatWorkspaceChoice | null;
    /** Local-only flag: whether `workspace: { mode: 'new' }` was chosen automatically as a fallback and has not yet been confirmed on a repository. */
    readonly automaticWorkspace?: true;
    readonly doc: ComposerDoc;
    readonly createdChat?: Chat;
    readonly firstMessage?: Omit<Extract<Command, { type: 'chat.send' }>, 'type' | 'requestId' | 'chatId'>;
    readonly operation?: Extract<Command, { type: 'chat.create' | 'chat.send' }>;
    readonly attachments?: readonly Attachment[];
    readonly hasFiles?: boolean;
    readonly files?: readonly DraftFile[];
    readonly annotations?: readonly BrowserAnnotation[];
    readonly annotationEdit?: AnnotationEdit;
    readonly annotationCaptures?: readonly string[];
    /** A deletion may already have reached the daemon; retry it before allowing edits. */
    readonly deleting?: true;
    readonly reply?: ReplyMessage;
    readonly engine?: string;
    readonly model?: string;
    readonly effort?: string;
    readonly fast?: boolean;
    /** The task the chat is made for (`chat.create` carries it): the draft of a task's Start, found by the task and never by its place. */
    readonly taskId?: string;
    /** Local-only flag: whether this draft has been hydrated from or saved to a daemon's synced new-chat drafts. */
    readonly synced?: true;
    /** Local-only flag: whether a previously synced draft has local edits not yet acknowledged by the daemon. */
    readonly unsyncedLocalEdit?: true;
}

/** Browser captures and draft comments belong to the daemon's annotation journal where they started. */
export function hasAnnotationDraftContent(draft?: NewChatDraft): boolean {
    return Boolean(draft?.annotations?.length || draft?.annotationEdit || draft?.annotationCaptures?.length);
}

/** Uploads and captures belong to the device on which they started. */
export function hasDeviceDraftContent(draft?: NewChatDraft): boolean {
    return Boolean(
        hasAnnotationDraftContent(draft) || draft?.files?.length || draft?.attachments?.length || draft?.hasFiles
    );
}

/** A draft that has already reached a chat or holds content needs a different exit than Close. */
export function canDiscardNewChatDraft(draft: NewChatDraft): boolean {
    return !(draft.createdChat || draft.operation || draft.firstMessage || draft.reply || hasDeviceDraftContent(draft));
}

function sameWorkspace(a: ChatWorkspaceChoice | null, b: ChatWorkspaceChoice | null): boolean {
    if (!a || !b) return a === b;
    if (a.mode !== b.mode) return false;
    if (a.mode === 'existing' && b.mode === 'existing') return samePath(a.path, b.path);
    if (a.mode === 'main' && b.mode === 'main') return a.branch === b.branch;
    if (a.mode === 'new' && b.mode === 'new')
        return a.base === b.base && a.branchPrefix === b.branchPrefix && a.branchName === b.branchName;
    return false;
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isWorkspace(value: unknown): value is ChatWorkspaceChoice | null {
    if (value === null) return true;
    if (!isObject(value)) return false;
    if (value.mode === 'existing') return typeof value.path === 'string';
    if (value.mode === 'main') return typeof value.branch === 'string';
    return (
        value.mode === 'new' &&
        (value.base === undefined || typeof value.base === 'string') &&
        (value.branchPrefix === undefined || typeof value.branchPrefix === 'string') &&
        (value.branchName === undefined || typeof value.branchName === 'string')
    );
}

function isNode(value: unknown): value is ComposerDoc {
    const pending = [value];
    while (pending.length) {
        const node = pending.pop();
        if (!isObject(node) || typeof node.type !== 'string') return false;
        if (node.text !== undefined && typeof node.text !== 'string') return false;
        if (node.attrs !== undefined && !isObject(node.attrs)) return false;
        if (node.marks !== undefined && (!Array.isArray(node.marks) || !node.marks.every(isMark))) return false;
        if (node.content !== undefined) {
            if (!Array.isArray(node.content)) return false;
            pending.push(...node.content);
        }
    }
    return true;
}

function isMark(value: unknown): boolean {
    return isObject(value) && typeof value.type === 'string' && (value.attrs === undefined || isObject(value.attrs));
}

function nonempty(doc: ComposerDoc): boolean {
    const pending = [doc];
    while (pending.length) {
        const node = pending.pop()!;
        if (node.type === 'composerMention' || (node.type === 'text' && node.text?.trim())) return true;
        if (node.content) pending.push(...node.content);
    }
    return false;
}

function restore(value: unknown): NewChatDraft[] {
    if (!Array.isArray(value)) return [];
    const ids = new Set<string>();
    return value
        .filter((item): item is Record<string, unknown> => {
            if (
                !isObject(item) ||
                typeof item.id !== 'string' ||
                !item.id ||
                ids.has(item.id) ||
                (item.folderId !== null && typeof item.folderId !== 'string') ||
                !isWorkspace(item.workspace) ||
                !isNode(item.doc) ||
                item.doc.type !== 'doc'
            )
                return false;
            const legacyBound = item.boundChatId !== undefined;
            if (
                (!nonempty(item.doc) &&
                    item.operation === undefined &&
                    item.firstMessage === undefined &&
                    item.reply === undefined &&
                    (legacyBound || !Array.isArray(item.annotations) || item.annotations.length === 0) &&
                    (legacyBound || item.annotationEdit === undefined) &&
                    (legacyBound || !Array.isArray(item.annotationCaptures) || item.annotationCaptures.length === 0) &&
                    item.deleting !== true &&
                    (!Array.isArray(item.attachments) || item.attachments.length === 0) &&
                    item.hasFiles !== true &&
                    (!Array.isArray(item.files) || item.files.length === 0)) ||
                (item.hasFiles !== undefined && typeof item.hasFiles !== 'boolean') ||
                (item.createdChat !== undefined &&
                    (!isObject(item.createdChat) || typeof item.createdChat.id !== 'string')) ||
                (item.reply !== undefined &&
                    (!isObject(item.reply) ||
                        !['user', 'assistant'].includes(String(item.reply.role)) ||
                        typeof item.reply.text !== 'string')) ||
                (item.engine !== undefined && typeof item.engine !== 'string') ||
                (item.model !== undefined && typeof item.model !== 'string') ||
                (item.effort !== undefined && typeof item.effort !== 'string') ||
                (item.fast !== undefined && typeof item.fast !== 'boolean') ||
                (item.daemonId !== undefined && typeof item.daemonId !== 'string') ||
                (item.taskId !== undefined && typeof item.taskId !== 'string') ||
                (item.attachments !== undefined &&
                    (!Array.isArray(item.attachments) ||
                        !item.attachments.every(
                            file =>
                                isObject(file) &&
                                typeof file.id === 'string' &&
                                typeof file.name === 'string' &&
                                typeof file.mediaType === 'string' &&
                                typeof file.size === 'number'
                        ))) ||
                (item.firstMessage !== undefined &&
                    (!isObject(item.firstMessage) ||
                        !commandSchema.safeParse({
                            ...item.firstMessage,
                            type: 'chat.send',
                            chatId: 'pending',
                            requestId: 'pending-1',
                        }).success)) ||
                (item.operation !== undefined &&
                    (!commandSchema.safeParse(item.operation).success ||
                        !isObject(item.operation) ||
                        !['chat.create', 'chat.send'].includes(String(item.operation.type))))
            )
                return false;
            ids.add(item.id);
            return true;
        })
        .map(item => {
            const legacyBound = item.boundChatId !== undefined;
            let id = item.id as string;
            if (legacyBound) {
                let nextId = crypto.randomUUID();
                while (ids.has(nextId)) nextId = crypto.randomUUID();
                ids.add(nextId);
                id = nextId;
            }
            const typed = item as unknown as NewChatDraft;
            const {
                daemonId,
                folderId,
                workspace,
                automaticWorkspace,
                doc,
                createdChat,
                operation,
                firstMessage,
                attachments,
                hasFiles,
                files,
                annotations,
                annotationEdit,
                annotationCaptures,
                deleting,
                reply,
                engine,
                model,
                effort,
                fast,
                taskId,
                synced,
                unsyncedLocalEdit,
            } = typed;
            return {
                id,
                ...(daemonId && { daemonId }),
                folderId,
                workspace,
                ...(automaticWorkspace === true && workspace?.mode === 'new' && { automaticWorkspace: true as const }),
                doc,
                ...(createdChat && { createdChat }),
                ...(operation && { operation }),
                ...(firstMessage && { firstMessage }),
                ...(attachments && { attachments }),
                ...(hasFiles && { hasFiles }),
                ...(files && { files }),
                ...(!legacyBound && annotations && { annotations }),
                ...(!legacyBound && annotationEdit && { annotationEdit }),
                ...(!legacyBound && annotationCaptures && { annotationCaptures }),
                ...(deleting && { deleting }),
                ...(reply && { reply }),
                ...(engine && { engine }),
                ...(model && { model }),
                ...(effort && { effort }),
                ...(fast && { fast: true }),
                ...(taskId && { taskId }),
                ...(!legacyBound && synced === true && { synced: true as const }),
                ...(!legacyBound &&
                    synced === true &&
                    unsyncedLocalEdit === true && { unsyncedLocalEdit: true as const }),
            };
        });
}

/** How long the lists that show the drafts wait, once the words of a draft stop changing, to be told of a letter (see `NewChatDrafts.updateDoc`). */
const DOC_NEWS_DELAY = 400;

export class NewChatDrafts {
    drafts: readonly NewChatDraft[];
    readonly #projectId: ProjectId;
    readonly #storage: KeyValueStorage | undefined;
    readonly #key: string;
    readonly #sync: NewChatDraftSync | undefined;
    readonly #syncState = new Map<string, NewDraftSyncState>();
    readonly #migratedProjects = new Set<string>();
    readonly #renamedDevices = new Map<string, string>();
    readonly #remoteIdsByProject = new Map<string, Set<string>>();
    readonly #unsupportedDaemons = new Set<string>();
    readonly #unsubscribeBlur: () => void;
    readonly #unsubscribeFlush: () => void;
    #news: ReturnType<typeof setTimeout> | undefined;
    #disposed = false;
    #onRekeyed?: (oldId: string, newId: string) => void;
    #onRemoteDeleted?: (draftId: string) => void;

    /** Registers UI-level callbacks when a bound draft is re-keyed or a deferred remote delete completes. */
    setLifecycleHooks(hooks: {
        onRekeyed?: (oldId: string, newId: string) => void;
        onRemoteDeleted?: (draftId: string) => void;
    }): void {
        this.#onRekeyed = hooks.onRekeyed;
        this.#onRemoteDeleted = hooks.onRemoteDeleted;
    }

    constructor(
        projectId: ProjectId,
        storage: KeyValueStorage | undefined = browserStorage(),
        sync?: NewChatDraftSync
    ) {
        this.#projectId = projectId;
        this.#storage = storage;
        this.#key = `new-chat-drafts:${projectId}`;
        this.#sync = sync;
        const raw = readStored(storage, this.#key);
        const migrated = Array.isArray(raw)
            ? raw.map(item => {
                  if (isObject(item) && item.daemonId === null) item = { ...item, daemonId: undefined };
                  if (!isObject(item) || typeof item.id !== 'string' || Array.isArray(item.files)) return item;
                  const legacy = readStored(storage, `clowdy:composer-files:@new-chat:${projectId}:${item.id}`);
                  return Array.isArray(legacy) ? { ...item, files: legacy, hasFiles: legacy.length > 0 } : item;
              })
            : raw;
        const deviceIdsMigrated = readStored(storage, `${this.#key}:device-ids`) === true;
        this.drafts = restore(migrated).map(draft =>
            !deviceIdsMigrated &&
            !draft.daemonId &&
            sync?.localDaemonId &&
            (draft.folderId || draft.workspace || draft.operation || draft.createdChat)
                ? { ...draft, daemonId: sync.localDaemonId }
                : draft
        );
        if (!deviceIdsMigrated && sync?.localDaemonId) {
            if (this.drafts.length > 0) this.persist();
            writeStored(storage, `${this.#key}:device-ids`, true);
        }
        if (Array.isArray(raw) && raw.some(item => isObject(item) && item.boundChatId !== undefined)) {
            this.persist();
        }
        registerNewChatFiles(projectId, {
            read: id => this.get(id)?.files ?? [],
            write: (id, files) => this.updateFiles(id, files),
        });
        registerNewChatAnnotations(projectId, {
            readDoc: id => this.get(id)?.doc,
            writeDoc: (id, doc) => this.updateDoc(id, doc),
            read: id => {
                const draft = this.get(id);
                return (
                    draft && {
                        annotations: draft.annotations ?? [],
                        annotationEdit: draft.annotationEdit,
                        annotationCaptures: draft.annotationCaptures,
                    }
                );
            },
            write: (id, state) =>
                this.updateAnnotations(id, state.annotations, state.annotationEdit, state.annotationCaptures),
        });
        const prefix = `@new-chat:${projectId}:`;
        this.#unsubscribeBlur = subscribeDraftBlur(key => {
            if (key.startsWith(prefix)) this.#handleBlur(key.slice(prefix.length));
        });
        this.#unsubscribeFlush = subscribeDraftFlush(key => {
            if (key.startsWith(prefix)) void this.flushSync(key.slice(prefix.length));
        });
        makeAutoObservable(this, { drafts: observableRef });
    }

    #draftKey(id: string): string {
        return `@new-chat:${this.#projectId}:${id}`;
    }

    #syncStateOf(id: string): NewDraftSyncState {
        let state = this.#syncState.get(id);
        if (!state) {
            state = { lastRevision: 0, dirty: false, pendingImmediate: false, localVersion: 0 };
            this.#syncState.set(id, state);
        }
        return state;
    }

    #resolveTarget(savedDaemonId?: string): NewChatDraftSyncTarget | undefined {
        const daemonId = savedDaemonId && (this.#renamedDevices.get(savedDaemonId) ?? savedDaemonId);
        if (this.#disposed || !this.#sync) return undefined;
        const target = this.#sync.resolveTarget(this.#projectId, daemonId);
        if (!target || this.#unsupportedDaemons.has(target.daemonId)) return undefined;
        return target;
    }

    #markUnsyncedLocalEdit(draft: NewChatDraft): void {
        if (!draft.synced || draft.unsyncedLocalEdit) return;
        (draft as { unsyncedLocalEdit?: true }).unsyncedLocalEdit = true;
    }

    #scheduleSync(id: string, { immediate = false }: { immediate?: boolean } = {}): void {
        if (this.#disposed) return;
        const draft = this.get(id);
        if (!draft || draft.deleting || draft.createdChat || draft.operation || draft.firstMessage) return;

        if (draft.synced && !draft.unsyncedLocalEdit) {
            this.#markUnsyncedLocalEdit(draft);
            this.persist();
        }
        if (!this.#sync) return;

        const target = this.#resolveTarget(draft.daemonId);
        if (!target) return;

        const state = this.#syncStateOf(id);
        state.localVersion++;
        state.dirty = true;
        state.deletedLocally = false;
        state.deferredRemote = undefined;

        if (immediate) {
            state.pendingImmediate = true;
            clearTimeout(state.timer);
            state.timer = undefined;
            void this.flushSync(id);
            return;
        }

        clearTimeout(state.timer);
        state.timer = setTimeout(() => {
            state.timer = undefined;
            void this.flushSync(id);
        }, COMPOSER_DRAFT_SYNC_DELAY_MS);
    }

    #handleBlur(id: string): void {
        const state = this.#syncState.get(id);
        if (!state) return;
        if (state.dirty) {
            state.pendingImmediate = true;
            clearTimeout(state.timer);
            state.timer = undefined;
            void this.flushSync(id);
            return;
        }
        if (!state.inFlight && state.deferredRemote) {
            const deferred = state.deferredRemote;
            state.deferredRemote = undefined;
            runInAction(() => {
                if (deferred.kind === 'upsert') {
                    this.applyRemoteDraft(deferred.draft, deferred.stampedDaemonId, deferred.daemonId);
                } else {
                    this.applyRemoteDelete(id, deferred.daemonId, deferred.daemonProjectId);
                }
            });
        }
    }

    async flushSync(id: string): Promise<void> {
        if (this.#disposed || !this.#sync) return;
        const state = this.#syncState.get(id);
        if (!state || state.inFlight) return;

        const deletedTarget = state.pendingDelete;
        if (deletedTarget) {
            state.pendingDelete = undefined;
            state.inFlight = { target: deletedTarget, kind: 'delete' };
            try {
                await deletedTarget.transport.deleteNewChatDraft?.(deletedTarget.projectId, id);
            } catch {
                // This is background cleanup and may fail when the previous device goes offline.
            } finally {
                state.inFlight = undefined;
            }
            return this.flushSync(id);
        }

        if (!state.dirty) return;

        clearTimeout(state.timer);
        state.timer = undefined;

        const draft = this.get(id);
        if (!draft || draft.deleting || draft.createdChat || draft.operation || draft.firstMessage) {
            state.dirty = false;
            return;
        }

        const target = this.#resolveTarget(draft.daemonId);
        if (!target) {
            state.dirty = false;
            return;
        }

        const body = toSyncedNewChatDraftInput(draft);
        const hasContent = hasSyncedNewChatContent(body);

        if (!hasContent && !state.knownRemote && state.lastRevision === 0) {
            state.dirty = false;
            return;
        }

        const sendVersion = state.localVersion;
        state.dirty = false;
        state.pendingImmediate = false;
        state.inFlight = { target, kind: hasContent ? 'upsert' : 'delete' };
        let rekeyedOnConflict = false;

        try {
            if (!hasContent) {
                const deleteFn = target.transport.deleteNewChatDraft;
                if (typeof deleteFn !== 'function') return;
                this.#sync.onDeleted?.(target.daemonId, target.projectId, id);
                await deleteFn.call(target.transport, target.projectId, id);
                state.lastRevision = 0;
                state.knownRemote = false;
                this.#remoteIdsByProject.get(`${target.daemonId}\0${target.projectId}`)?.delete(id);
            } else {
                const upsertFn = target.transport.upsertNewChatDraft;
                if (typeof upsertFn !== 'function') return;
                const saved = await upsertFn.call(target.transport, target.projectId, id, body);
                if (!state.pendingDelete) {
                    state.lastRevision = Math.max(state.lastRevision, saved.revision);
                    state.knownRemote = true;
                    state.knownRemoteDaemonId = target.daemonId;
                    state.knownRemoteProjectId = target.projectId;
                    state.deletedLocally = false;
                    this.#trackRemoteId(target.daemonId, target.projectId, id);
                    const current = this.get(id);
                    if (current) {
                        const clearDirty = state.localVersion === sendVersion;
                        const changed = !current.synced || (clearDirty && Boolean(current.unsyncedLocalEdit));
                        (current as { synced?: true }).synced = true;
                        if (clearDirty) delete (current as { unsyncedLocalEdit?: true }).unsyncedLocalEdit;
                        if (changed) this.persist();
                    }
                    this.#sync.onSynced?.(target.daemonId, saved);
                }
            }
        } catch (error) {
            if (error instanceof TransportError && error.status === 404 && !error.message.includes('Project')) {
                this.#unsupportedDaemons.add(target.daemonId);
            } else if (error instanceof TransportError && error.status === 409 && hasContent) {
                state.lastRevision = 0;
                state.knownRemote = false;
                state.dirty = false;
                state.pendingImmediate = false;
                this.#remoteIdsByProject.get(`${target.daemonId}\0${target.projectId}`)?.delete(id);
                this.#sync.onDeleted?.(target.daemonId, target.projectId, id);
                if (!this.#disposed && !state.pendingDelete && !state.deletedLocally) {
                    runInAction(() => {
                        if (this.rekey(id)) rekeyedOnConflict = true;
                    });
                }
            } else if (
                !(
                    error instanceof TransportError &&
                    error.status !== undefined &&
                    error.status >= 400 &&
                    error.status < 500
                )
            ) {
                if (state.localVersion === sendVersion) state.dirty = true;
            }
        } finally {
            state.inFlight = undefined;
        }

        if (this.#disposed || rekeyedOnConflict) return;
        if (state.pendingDelete) return this.flushSync(id);

        if (state.localVersion > sendVersion) {
            state.dirty = true;
            if (state.pendingImmediate) {
                clearTimeout(state.timer);
                state.timer = undefined;
                void this.flushSync(id);
            } else if (!state.timer) {
                state.timer = setTimeout(() => {
                    state.timer = undefined;
                    void this.flushSync(id);
                }, COMPOSER_DRAFT_SYNC_DELAY_MS);
            }
            return;
        }

        if (state.deferredRemote && !state.dirty) {
            const deferred = state.deferredRemote;
            state.deferredRemote = undefined;
            if (deferred.kind === 'upsert') {
                runInAction(() => {
                    if (deferred.draft.revision > state.lastRevision) {
                        this.applyRemoteDraft(deferred.draft, deferred.stampedDaemonId, deferred.daemonId);
                    }
                });
            } else if (!state.knownRemote) {
                runInAction(() => {
                    if (this.applyRemoteDelete(id, deferred.daemonId, deferred.daemonProjectId)) {
                        this.#onRemoteDeleted?.(id);
                    }
                });
            } else if (
                typeof target.transport.getProjectSnapshot === 'function' ||
                typeof target.transport.getAnnotationDraft === 'function'
            ) {
                // Confirm with the daemon whether the draft was actually deleted (bound, discarded, or cleared) after our upsert committed.
                let confirmedDeleted = false;
                if (typeof target.transport.getProjectSnapshot === 'function') {
                    const snapshot = await target.transport.getProjectSnapshot(target.projectId).catch(() => undefined);
                    if (snapshot?.newChatDrafts !== undefined) {
                        confirmedDeleted = !snapshot.newChatDrafts.some(item => item.id === id);
                    }
                } else if (typeof target.transport.getAnnotationDraft === 'function') {
                    const status = await target.transport
                        .getAnnotationDraft(target.projectId, newChatAnnotationDraftKey(target.projectId, id))
                        .catch(() => undefined);
                    confirmedDeleted = status?.state === 'bound' || status?.state === 'discarded';
                }
                if (
                    confirmedDeleted &&
                    !this.#disposed &&
                    !state.inFlight &&
                    !state.dirty &&
                    state.localVersion === sendVersion
                ) {
                    runInAction(() => {
                        if (this.applyRemoteDelete(id, deferred.daemonId, deferred.daemonProjectId)) {
                            this.#onRemoteDeleted?.(id);
                        }
                    });
                }
            }
        }
    }

    #deleteRemote(id: string, daemonId?: string, knownProjectId?: ProjectId): void {
        if (this.#disposed || !this.#sync) return;
        const state = this.#syncStateOf(id);
        clearTimeout(state.timer);
        state.timer = undefined;
        state.dirty = false;
        state.deferredRemote = undefined;
        state.deletedLocally = true;

        const writing = state.inFlight?.kind === 'upsert' ? state.inFlight.target : undefined;
        const targetDaemonId = state.knownRemote ? state.knownRemoteDaemonId : daemonId;
        const target = writing ?? this.#resolveTarget(targetDaemonId);
        const remoteProjectId = writing?.projectId ?? state.knownRemoteProjectId ?? knownProjectId ?? target?.projectId;
        const shouldSend = Boolean(writing || state.knownRemote || state.lastRevision > 0);
        state.lastRevision = 0;
        state.knownRemote = false;
        state.knownRemoteDaemonId = undefined;
        state.knownRemoteProjectId = undefined;

        if (target && remoteProjectId) {
            const draft = this.get(id);
            if (shouldSend && draft && this.#isOtherDevice(draft, target.daemonId)) {
                state.movedFrom ??= new Set();
                state.movedFrom.add(target.daemonId);
            }
            this.#remoteIdsByProject.get(`${target.daemonId}\0${remoteProjectId}`)?.delete(id);
            this.#sync.onDeleted?.(target.daemonId, remoteProjectId, id);
            if (shouldSend && typeof target.transport.deleteNewChatDraft === 'function') {
                // The daemon may still be saving this draft. Delete after the write settles.
                state.pendingDelete = { ...target, projectId: remoteProjectId };
                void this.flushSync(id);
            }
        }
    }

    /** Two IDs were one device: its drafts keep their place and their copy there, which a change of device would delete. */
    renameDevice(from: string, to: string): void {
        this.#renamedDevices.set(from, to);
        if (!this.drafts.some(draft => draft.daemonId === from)) return;
        this.drafts = this.drafts.map(draft => (draft.daemonId === from ? { ...draft, daemonId: to } : draft));
        this.persist();
    }

    #trackRemoteId(daemonId: string, daemonProjectId: ProjectId, id: string): void {
        const key = `${daemonId}\0${daemonProjectId}`;
        let ids = this.#remoteIdsByProject.get(key);
        if (!ids) {
            ids = new Set();
            this.#remoteIdsByProject.set(key, ids);
        }
        ids.add(id);
    }

    /** Whether this draft was deleted or promoted locally (prevents stale remote activity entries while DELETE is in flight). */
    isLocallyDeleted(id: string): boolean {
        return Boolean(this.#syncState.get(id)?.deletedLocally);
    }

    /** Hydrates a remote `SyncedNewChatDraft` from a snapshot or `newChatDraft.upserted` event safely. */
    applyRemoteDraft(remote: SyncedNewChatDraft, stampedDaemonId: string | undefined, daemonId: string): boolean {
        const existing = this.get(remote.id);
        const state = this.#syncStateOf(remote.id);
        if (
            state.deletedLocally ||
            (existing && state.movedFrom?.has(daemonId) && this.#isOtherDevice(existing, daemonId)) ||
            remote.revision <= state.lastRevision
        ) {
            return false;
        }

        this.#trackRemoteId(daemonId, remote.projectId, remote.id);
        state.knownRemote = true;
        state.knownRemoteDaemonId = daemonId;
        state.knownRemoteProjectId = remote.projectId;
        state.deletedLocally = false;

        if (existing && (existing.operation || existing.createdChat || existing.firstMessage || existing.deleting)) {
            return false;
        }

        const draftKey = this.#draftKey(remote.id);
        if (state.inFlight || state.dirty || existing?.unsyncedLocalEdit) {
            if (
                !state.deferredRemote ||
                state.deferredRemote.kind === 'delete' ||
                remote.revision > state.deferredRemote.draft.revision
            ) {
                state.deferredRemote = { kind: 'upsert', draft: remote, stampedDaemonId, daemonId };
            }
            return false;
        }

        const nextDoc = toSyncedComposerDoc(remote.doc);
        const localLiveFiles = filesOf(draftKey);
        const mergedFiles = mergeRemoteDraftFiles(
            localLiveFiles.length > 0 ? localLiveFiles : (existing?.files ?? []),
            remote.files
        );
        const serialFiles = mergedFiles.map(({ key, name, mediaType, size, attachment }) => ({
            key,
            name,
            mediaType,
            size,
            status: attachment ? ('ready' as const) : ('error' as const),
            attachment,
        }));

        const next: NewChatDraft = {
            id: remote.id,
            ...(stampedDaemonId && { daemonId: this.#renamedDevices.get(stampedDaemonId) ?? stampedDaemonId }),
            folderId: remote.folderId,
            workspace: remote.workspace,
            doc: nextDoc,
            ...(existing?.createdChat && { createdChat: existing.createdChat }),
            ...(existing?.operation && { operation: existing.operation }),
            ...(existing?.firstMessage && { firstMessage: existing.firstMessage }),
            ...(remote.attachments.length > 0 && { attachments: remote.attachments.map(att => ({ ...att })) }),
            ...(serialFiles.length > 0 && { hasFiles: true, files: serialFiles }),
            ...(existing?.annotations && { annotations: existing.annotations }),
            ...(existing?.annotationEdit && { annotationEdit: existing.annotationEdit }),
            ...(existing?.annotationCaptures && { annotationCaptures: existing.annotationCaptures }),
            ...(existing?.deleting && { deleting: existing.deleting }),
            ...(remote.reply && { reply: { ...remote.reply } }),
            ...(remote.engine && { engine: remote.engine }),
            ...(remote.model && { model: remote.model }),
            ...(remote.effort && { effort: remote.effort }),
            ...(remote.fast && { fast: true }),
            ...(remote.taskId && { taskId: remote.taskId }),
            synced: true as const,
        };

        state.lastRevision = remote.revision;
        this.drafts = existing
            ? this.drafts.map(item => (item.id === remote.id ? next : item))
            : [...this.drafts, next];
        this.persist();

        syncDraft(draftKey, nextDoc);
        syncFiles(draftKey, mergedFiles);
        syncReplyQuoteFor(draftKey, remote.reply ? { ...remote.reply } : undefined);
        return true;
    }

    /** Applies a remote `newChatDraft.deleted` event without disturbing local recovery or active edits. */
    applyRemoteDelete(draftId: string, daemonId?: string, daemonProjectId?: ProjectId): boolean {
        const state = this.#syncStateOf(draftId);
        // A move's DELETE can arrive after a new copy has already been saved back on this device.
        if (daemonId && state.movedFrom?.delete(daemonId)) return false;
        if (daemonId && daemonProjectId) {
            this.#remoteIdsByProject.get(`${daemonId}\0${daemonProjectId}`)?.delete(draftId);
        }
        const existing = this.get(draftId);
        if (existing && daemonId && this.#isOtherDevice(existing, daemonId)) return false;
        state.knownRemote = false;

        if (
            state.inFlight ||
            state.dirty ||
            existing?.operation ||
            existing?.createdChat ||
            existing?.firstMessage ||
            existing?.deleting ||
            existing?.annotationCaptures?.length
        ) {
            if (
                state.inFlight?.kind === 'upsert' &&
                !state.dirty &&
                !existing?.operation &&
                !existing?.createdChat &&
                !existing?.firstMessage &&
                !existing?.deleting &&
                !existing?.annotationCaptures?.length
            ) {
                state.deferredRemote = { kind: 'delete', daemonId, daemonProjectId };
            }
            state.lastRevision = 0;
            return false;
        }

        state.lastRevision = 0;
        if (!existing) return false;

        this.drafts = this.drafts.filter(item => item.id !== draftId);
        this.persist();

        const draftKey = this.#draftKey(draftId);
        syncDraft(draftKey, emptyComposerDoc());
        syncFiles(draftKey, []);
        syncReplyQuoteFor(draftKey, undefined);
        return true;
    }

    /** A draft that names no device, as an older version kept one with only words, is of this computer. */
    #deviceOf(draft: NewChatDraft): string | undefined {
        return draft.daemonId ?? this.#sync?.localDaemonId;
    }

    #isOtherDevice(draft: NewChatDraft, daemonId: string): boolean {
        const current = this.#resolveTarget(draft.daemonId)?.daemonId ?? this.#deviceOf(draft);
        return current !== undefined && (this.#renamedDevices.get(current) ?? current) !== daemonId;
    }

    /**
     * Hydrates `ProjectSnapshot.newChatDrafts`, removes previously-synced drafts absent from the snapshot,
     * and pushes non-empty local drafts once when the daemon does not hold them yet.
     */
    reconcileRemoteSnapshot(
        daemonId: string,
        daemonProjectId: ProjectId,
        remoteDrafts: readonly SyncedNewChatDraft[]
    ): void {
        const stampedDaemonId = daemonId;
        const projectKey = `${daemonId}\0${daemonProjectId}`;
        const previousRemote = this.#remoteIdsByProject.get(projectKey);
        const remoteById = new Map<string, SyncedNewChatDraft>();

        for (const remote of remoteDrafts) {
            remoteById.set(remote.id, remote);
            this.applyRemoteDraft(remote, stampedDaemonId, daemonId);
        }

        if (previousRemote) {
            for (const id of [...previousRemote]) {
                if (!remoteById.has(id)) {
                    this.applyRemoteDelete(id, daemonId, daemonProjectId);
                }
            }
        }
        this.#remoteIdsByProject.set(projectKey, new Set(remoteById.keys()));

        if (!this.#migratedProjects.has(projectKey)) {
            this.#migratedProjects.add(projectKey);
            for (const draft of [...this.drafts]) {
                if (this.#deviceOf(draft) !== stampedDaemonId) continue;
                if (draft.deleting || draft.createdChat || draft.operation || draft.firstMessage) continue;
                if (remoteById.has(draft.id)) {
                    if (draft.unsyncedLocalEdit) {
                        this.#scheduleSync(draft.id, { immediate: true });
                    }
                    continue;
                }
                if (draft.synced && !draft.unsyncedLocalEdit) {
                    this.applyRemoteDelete(draft.id, daemonId, daemonProjectId);
                    continue;
                }
                if (!hasSyncedNewChatContent(toSyncedNewChatDraftInput(draft))) continue;
                this.#scheduleSync(draft.id, { immediate: true });
            }
        }

        for (const [id, state] of this.#syncState) {
            if (!state.dirty || state.inFlight) continue;
            const draft = this.get(id);
            if (draft && this.#deviceOf(draft) === stampedDaemonId) {
                void this.flushSync(id);
            }
        }
    }

    dispose(): void {
        this.#disposed = true;
        clearTimeout(this.#news);
        this.#news = undefined;
        for (const state of this.#syncState.values()) clearTimeout(state.timer);
        this.#syncState.clear();
        this.#unsubscribeBlur();
        this.#unsubscribeFlush();
    }

    createOrOpen(
        folderId: FolderId | null,
        workspace: ChatWorkspaceChoice | null,
        daemonId?: string,
        automaticWorkspace?: boolean
    ): NewChatDraft {
        const existing = this.findPlace(folderId, workspace, daemonId);
        if (existing) return existing;
        return this.createWithDoc(folderId, workspace, emptyComposerDoc(), daemonId, automaticWorkspace);
    }

    createWithDoc(
        folderId: FolderId | null,
        workspace: ChatWorkspaceChoice | null,
        doc: ComposerDoc,
        daemonId?: string,
        automaticWorkspace?: boolean
    ): NewChatDraft {
        const draft: NewChatDraft = {
            id: crypto.randomUUID(),
            ...(daemonId && { daemonId }),
            folderId,
            workspace,
            ...(automaticWorkspace === true && workspace?.mode === 'new' && { automaticWorkspace: true as const }),
            doc,
        };
        this.drafts = [...this.drafts, draft];
        this.persist();
        if (nonempty(doc)) this.#scheduleSync(draft.id, { immediate: true });
        return draft;
    }

    findPlace(
        folderId: FolderId | null,
        workspace: ChatWorkspaceChoice | null,
        daemonId?: string
    ): NewChatDraft | undefined {
        return this.findPlaces(folderId, workspace, daemonId)[0];
    }

    /** A task's draft is not the page of a place: a chat opened in that place must not be made for the task. */
    findPlaces(
        folderId: FolderId | null,
        workspace: ChatWorkspaceChoice | null,
        daemonId?: string
    ): readonly NewChatDraft[] {
        return this.drafts.filter(
            draft =>
                !draft.taskId &&
                !draft.deleting &&
                (draft.daemonId ?? undefined) === (daemonId ?? undefined) &&
                draft.folderId === folderId &&
                sameWorkspace(draft.workspace, workspace)
        );
    }

    /** The draft of the chat for a task: the one that is open for it already, with what was written in it, else a new one that starts with `doc`. */
    forTask(
        taskId: string,
        doc: ComposerDoc,
        workspace: ChatWorkspaceChoice | null,
        daemonId?: string | null
    ): NewChatDraft {
        const existing = this.drafts.find(draft => draft.taskId === taskId);
        if (existing) {
            if (daemonId !== undefined && (existing.daemonId ?? null) !== daemonId) {
                this.updatePlace(existing.id, null, existing.workspace, daemonId);
                return this.get(existing.id) ?? existing;
            }
            return existing;
        }
        const draft: NewChatDraft = {
            id: crypto.randomUUID(),
            ...(daemonId && { daemonId }),
            folderId: null,
            workspace,
            doc,
            taskId,
        };
        this.drafts = [...this.drafts, draft];
        this.persist();
        if (nonempty(doc)) this.#scheduleSync(draft.id, { immediate: true });
        return draft;
    }

    get(id: string): NewChatDraft | undefined {
        return this.drafts.find(draft => draft.id === id);
    }

    /**
     * Replaces a bound or closed draft's ID with a fresh UUID while preserving its unsent words,
     * files, reply quote, place, model choice and task link. Refuses drafts with pending sends or
     * browser annotations that belong to the daemon's annotation journal under the old ID.
     */
    rekey(id: string): NewChatDraft | undefined {
        const draft = this.get(id);
        if (
            !draft ||
            draft.deleting ||
            draft.createdChat ||
            draft.operation ||
            draft.firstMessage ||
            hasAnnotationDraftContent(draft)
        ) {
            return undefined;
        }
        let nextId = crypto.randomUUID();
        while (this.get(nextId)) nextId = crypto.randomUUID();

        const oldKey = this.#draftKey(id);
        const newKey = this.#draftKey(nextId);
        const liveDoc = draftOf(oldKey);
        const doc = hasDraftWords(draft.doc) ? draft.doc : liveDoc;
        const liveFiles = filesOf(oldKey);
        const serialFiles = liveFiles.length
            ? liveFiles.map(({ key, name, mediaType, size, attachment }) => ({
                  key,
                  name,
                  mediaType,
                  size,
                  status: attachment ? ('ready' as const) : ('error' as const),
                  attachment,
              }))
            : draft.files;
        const reply = replyQuoteOf(oldKey) ?? draft.reply;

        const next: NewChatDraft = {
            id: nextId,
            ...(draft.daemonId && { daemonId: draft.daemonId }),
            folderId: draft.folderId,
            workspace: draft.workspace,
            ...(draft.automaticWorkspace && draft.workspace?.mode === 'new' && { automaticWorkspace: true as const }),
            doc,
            ...(draft.attachments?.length && { attachments: draft.attachments }),
            ...(serialFiles?.length
                ? { hasFiles: true, files: serialFiles }
                : draft.hasFiles
                  ? { hasFiles: true }
                  : {}),
            ...(reply && { reply }),
            ...(draft.engine && { engine: draft.engine }),
            ...(draft.model && { model: draft.model }),
            ...(draft.effort && { effort: draft.effort }),
            ...(draft.fast && { fast: true }),
            ...(draft.taskId && { taskId: draft.taskId }),
        };

        const oldState = this.#syncState.get(id);
        if (oldState) {
            clearTimeout(oldState.timer);
            this.#syncState.delete(id);
        }
        for (const ids of this.#remoteIdsByProject.values()) ids.delete(id);

        this.drafts = this.drafts.map(item => (item.id === id ? next : item));
        this.persist();

        syncDraft(newKey, doc);
        dropDraft(oldKey);
        syncFiles(newKey, liveFiles);
        syncFiles(oldKey, []);
        syncReplyQuoteFor(newKey, reply);
        syncReplyQuoteFor(oldKey, undefined);

        this.#onRekeyed?.(id, nextId);

        if (hasSyncedNewChatContent(toSyncedNewChatDraftInput(next))) {
            this.#scheduleSync(nextId, { immediate: true });
        }
        return next;
    }

    updatePlace(
        id: string,
        folderId: FolderId | null,
        workspace: ChatWorkspaceChoice | null,
        daemonId?: string | null,
        automaticWorkspace?: boolean
    ): void {
        const previous = this.get(id);
        const prevDaemonId = previous?.daemonId;
        this.drafts = this.drafts.map(draft => {
            if (draft.id !== id) return draft;
            const next: NewChatDraft & { daemonId?: string; automaticWorkspace?: true } = {
                ...draft,
                folderId,
                workspace,
            };
            if (automaticWorkspace === true && workspace?.mode === 'new') {
                next.automaticWorkspace = true;
            } else {
                delete next.automaticWorkspace;
            }
            if (daemonId !== undefined) {
                if (daemonId === null) {
                    delete next.daemonId;
                } else {
                    next.daemonId = daemonId;
                }
            }
            return next;
        });
        this.persist();
        const updated = this.get(id);
        if (previous && updated) {
            if (daemonId !== undefined && prevDaemonId !== updated.daemonId) {
                this.#deleteRemote(id, prevDaemonId);
            }
            this.#scheduleSync(id, { immediate: true });
        }
    }

    clearAutomaticWorkspace(id: string): void {
        if (!this.get(id)?.automaticWorkspace) return;
        this.drafts = this.drafts.map(draft => {
            if (draft.id !== id || !draft.automaticWorkspace) return draft;
            const next = { ...draft };
            delete next.automaticWorkspace;
            return next;
        });
        this.persist();
    }

    /**
     * The words of a draft, kept for every letter. A page of drafts (the Agents list, the activity) draws itself again when `drafts` changes, which a letter
     * typed on the new-chat page did on every key: the whole list, with its rows, buttons and tooltips. So the words are put in the draft itself, where
     * every read finds the last letter and the storage has it at once, and the lists are told when the draft gains its first words or loses its last, and
     * once the words stop changing for a moment. A draft of a task is told of each letter: its list shows whether its words are still the ones Start wrote.
     */
    updateDoc(id: string, doc: ComposerDoc): void {
        const draft = this.drafts.find(item => item.id === id);

        if (draft && !draft.deleting) {
            const flips = hasDraftWords(draft.doc) !== hasDraftWords(doc);

            (draft as { doc: ComposerDoc }).doc = doc;

            if (draft.synced && !draft.unsyncedLocalEdit) {
                (draft as { unsyncedLocalEdit?: true }).unsyncedLocalEdit = true;
            }
            if (flips || draft.taskId) this.publish();
            else {
                clearTimeout(this.#news);
                this.#news = setTimeout(() => this.publish(), DOC_NEWS_DELAY);
            }
        }

        this.persist();
        if (draft && !draft.deleting) this.#scheduleSync(id, { immediate: false });
    }

    /** Tells the lists that show the drafts that the words of one changed. */
    private publish(): void {
        clearTimeout(this.#news);
        this.#news = undefined;
        this.drafts = [...this.drafts];
    }

    updateOperation(
        id: string,
        operation: NewChatDraft['operation'],
        createdChat?: Chat,
        firstMessage?: NewChatDraft['firstMessage'],
        attachments?: readonly Attachment[],
        reply?: ReplyMessage
    ): boolean {
        const before = this.drafts;
        this.drafts = this.drafts.map(draft =>
            draft.id === id
                ? {
                      ...draft,
                      operation,
                      createdChat: createdChat ?? draft.createdChat,
                      firstMessage: firstMessage ?? draft.firstMessage,
                      attachments: attachments ?? draft.attachments,
                      reply: reply ?? draft.reply,
                  }
                : draft
        );
        try {
            if (!this.#storage) throw new Error('Storage unavailable');
            const value = JSON.stringify(
                this.drafts.filter(
                    draft =>
                        nonempty(draft.doc) ||
                        draft.operation ||
                        draft.firstMessage ||
                        draft.attachments?.length ||
                        draft.files?.length ||
                        draft.annotations?.length ||
                        draft.annotationEdit ||
                        draft.annotationCaptures?.length ||
                        draft.deleting ||
                        draft.hasFiles ||
                        draft.reply
                )
            );
            this.#storage.setItem(this.#key, value);
            if (this.#storage.getItem(this.#key) !== value) throw new Error('Storage unavailable');
            if (createdChat) this.#deleteRemote(id, before.find(item => item.id === id)?.daemonId);
            return true;
        } catch {
            this.drafts = before;
            return false;
        }
    }

    updateFiles(id: string, files: readonly DraftFile[]): boolean {
        const previous = this.get(id);
        if (!previous) return false;
        const serial = files.map(({ key, name, mediaType, size, attachment }) => ({
            key,
            name,
            mediaType,
            size,
            status: attachment ? ('ready' as const) : ('error' as const),
            attachment,
        }));
        this.drafts = this.drafts.map(draft =>
            draft.id === id
                ? {
                      ...draft,
                      files: serial,
                      hasFiles: serial.length > 0,
                      attachments: draft.operation || draft.firstMessage ? draft.attachments : undefined,
                  }
                : draft
        );
        const saved = this.persist();
        if (saved && !sameSyncedDraftFiles(previous.files ?? [], serial)) {
            this.#scheduleSync(id, { immediate: true });
        }
        return saved;
    }

    updateAnnotations(
        id: string,
        annotations: readonly BrowserAnnotation[],
        annotationEdit?: AnnotationEdit,
        annotationCaptures?: readonly string[]
    ): boolean {
        if (!this.get(id) || this.get(id)?.deleting) return false;
        const before = this.drafts;
        this.drafts = this.drafts.map(draft =>
            draft.id === id ? { ...draft, annotations, annotationEdit, annotationCaptures } : draft
        );
        if (this.persist()) return true;
        this.drafts = before;
        return false;
    }

    updateHasFiles(id: string, hasFiles: boolean): void {
        if (this.get(id)?.hasFiles === hasFiles) return;
        this.drafts = this.drafts.map(draft => (draft.id === id ? { ...draft, hasFiles } : draft));
        this.persist();
    }

    updateReply(id: string, reply?: ReplyMessage): void {
        this.drafts = this.drafts.map(draft => (draft.id === id ? { ...draft, reply } : draft));
        this.persist();
        this.#scheduleSync(id, { immediate: true });
    }

    updateEngine(id: string, engine: string | null): void {
        this.drafts = this.drafts.map(draft =>
            draft.id === id
                ? { ...draft, engine: engine ?? undefined, ...(draft.engine !== engine && { fast: undefined }) }
                : draft
        );
        this.persist();
        this.#scheduleSync(id, { immediate: true });
    }

    updateHandoffChoice(
        id: string,
        engine: string | undefined,
        model: string | undefined,
        effort: string | undefined,
        fast?: boolean
    ): void {
        this.drafts = this.drafts.map(draft => (draft.id === id ? { ...draft, engine, model, effort, fast } : draft));
        this.persist();
        this.#scheduleSync(id, { immediate: true });
    }

    clearRefused(id: string): boolean {
        const before = this.drafts;
        this.drafts = this.drafts.map(draft =>
            draft.id === id ? { ...draft, operation: undefined, firstMessage: undefined } : draft
        );
        try {
            if (!this.#storage) throw new Error('Storage unavailable');
            const value = JSON.stringify(
                this.drafts.filter(
                    draft =>
                        nonempty(draft.doc) ||
                        draft.operation ||
                        draft.firstMessage ||
                        draft.attachments?.length ||
                        draft.files?.length ||
                        draft.annotations?.length ||
                        draft.annotationEdit ||
                        draft.annotationCaptures?.length ||
                        draft.deleting ||
                        draft.hasFiles ||
                        draft.reply
                )
            );
            this.#storage.setItem(this.#key, value);
            if (this.#storage.getItem(this.#key) !== value) throw new Error('Storage unavailable');
            return true;
        } catch {
            this.drafts = before;
            return false;
        }
    }

    remove(id: string): boolean {
        const previous = this.drafts;
        const removed = previous.find(draft => draft.id === id);
        this.drafts = this.drafts.filter(draft => draft.id !== id);
        if (this.persist()) {
            this.#deleteRemote(id, removed?.daemonId);
            return true;
        }
        this.drafts = previous;
        return false;
    }

    /** Persist the intent before the daemon can tombstone the draft, so an uncertain response can be retried. */
    beginDiscard(id: string): boolean {
        const draft = this.get(id);
        if (!draft || !canDiscardNewChatDraft(draft)) return false;
        if (draft.deleting) return true;
        const previous = this.drafts;
        this.drafts = this.drafts.map(item => (item.id === id ? { ...item, deleting: true } : item));
        if (this.persist()) {
            const state = this.#syncState.get(id);
            if (state) {
                clearTimeout(state.timer);
                state.timer = undefined;
                state.dirty = false;
            }
            return true;
        }
        this.drafts = previous;
        return false;
    }

    /** A definite refusal means the daemon did not discard this draft. */
    cancelDiscard(id: string): boolean {
        const draft = this.get(id);
        if (!draft?.deleting) return false;
        const previous = this.drafts;
        this.drafts = this.drafts.map(item => (item.id === id ? { ...item, deleting: undefined } : item));
        if (this.persist()) return true;
        this.drafts = previous;
        return false;
    }

    private persist(): boolean {
        return saveDraftStorage(
            this.#storage,
            this.#key,
            this.drafts.filter(
                draft =>
                    nonempty(draft.doc) ||
                    draft.operation ||
                    draft.firstMessage ||
                    draft.attachments?.length ||
                    draft.files?.length ||
                    draft.annotations?.length ||
                    draft.annotationEdit ||
                    draft.annotationCaptures?.length ||
                    draft.deleting ||
                    draft.hasFiles ||
                    draft.reply
            )
        );
    }
}
