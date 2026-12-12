import { type ComposerDoc, emptyComposerDoc } from '@clowdy/components/RichInput';
import { commandSchema } from '@clowdy/protocol';
import { makeAutoObservable, observableRef } from 'mobx';

import { samePath } from '../features/agents/workspaceChoice';
import { type AnnotationEdit, registerNewChatAnnotations } from '../features/chats/composerAnnotations';
import { hasDraftWords } from '../features/chats/composerDrafts';
import { saveDraftStorage } from '../features/chats/draftStorage';
import { registerNewChatFiles } from '../features/chats/newChatFileStore';
import { browserStorage, type KeyValueStorage, readStored } from './storage';

import type {
    Attachment,
    BrowserAnnotation,
    Chat,
    ChatWorkspaceChoice,
    Command,
    FolderId,
    ProjectId,
} from '@clowdy/protocol';
import type { DraftFile } from '../features/chats/composerFiles';
import type { ReplyMessage } from '../stream/MessageActions';

export interface NewChatDraft {
    readonly id: string;
    readonly daemonId?: string;
    readonly folderId: FolderId | null;
    readonly workspace: ChatWorkspaceChoice | null;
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
    /** The same draft was used in another window; keep this copy separate. */
    readonly boundChatId?: string;
    readonly boundChatMissing?: boolean;
    readonly reply?: ReplyMessage;
    readonly engine?: string;
    readonly model?: string;
    readonly effort?: string;
    readonly fast?: boolean;
    /** The task the chat is made for (`chat.create` carries it): the draft of a task's Start, found by the task and never by its place. */
    readonly taskId?: string;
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
        .filter((item): item is NewChatDraft => {
            if (
                !isObject(item) ||
                typeof item.id !== 'string' ||
                !item.id ||
                ids.has(item.id) ||
                (item.folderId !== null && typeof item.folderId !== 'string') ||
                !isWorkspace(item.workspace) ||
                !isNode(item.doc) ||
                item.doc.type !== 'doc' ||
                (!nonempty(item.doc) &&
                    item.operation === undefined &&
                    item.firstMessage === undefined &&
                    item.reply === undefined &&
                    (!Array.isArray(item.annotations) || item.annotations.length === 0) &&
                    item.annotationEdit === undefined &&
                    (!Array.isArray(item.annotationCaptures) || item.annotationCaptures.length === 0) &&
                    item.deleting !== true &&
                    item.boundChatId === undefined &&
                    (!Array.isArray(item.attachments) || item.attachments.length === 0) &&
                    item.hasFiles !== true &&
                    (!Array.isArray(item.files) || item.files.length === 0)) ||
                (item.hasFiles !== undefined && typeof item.hasFiles !== 'boolean') ||
                (item.boundChatId !== undefined && (typeof item.boundChatId !== 'string' || !item.boundChatId)) ||
                (item.boundChatMissing !== undefined && typeof item.boundChatMissing !== 'boolean') ||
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
        .map(
            ({
                id,
                daemonId,
                folderId,
                workspace,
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
                boundChatId,
                boundChatMissing,
                reply,
                engine,
                model,
                effort,
                fast,
                taskId,
            }) => ({
                id,
                ...(daemonId && { daemonId }),
                folderId,
                workspace,
                doc,
                ...(createdChat && { createdChat }),
                ...(operation && { operation }),
                ...(firstMessage && { firstMessage }),
                ...(attachments && { attachments }),
                ...(hasFiles && { hasFiles }),
                ...(files && { files }),
                ...(annotations && { annotations }),
                ...(annotationEdit && { annotationEdit }),
                ...(annotationCaptures && { annotationCaptures }),
                ...(deleting && { deleting }),
                ...(boundChatId && { boundChatId }),
                ...(boundChatMissing && { boundChatMissing }),
                ...(reply && { reply }),
                ...(engine && { engine }),
                ...(model && { model }),
                ...(effort && { effort }),
                ...(fast && { fast: true }),
                ...(taskId && { taskId }),
            })
        );
}

/** How long the lists that show the drafts wait, once the words of a draft stop changing, to be told of a letter (see `NewChatDrafts.updateDoc`). */
const DOC_NEWS_DELAY = 400;

export class NewChatDrafts {
    drafts: readonly NewChatDraft[];
    readonly #storage: KeyValueStorage | undefined;
    readonly #key: string;
    #news: ReturnType<typeof setTimeout> | undefined;

    constructor(projectId: ProjectId, storage: KeyValueStorage | undefined = browserStorage()) {
        this.#storage = storage;
        this.#key = `new-chat-drafts:${projectId}`;
        const raw = readStored(storage, this.#key);
        const migrated = Array.isArray(raw)
            ? raw.map(item => {
                  if (!isObject(item) || typeof item.id !== 'string' || Array.isArray(item.files)) return item;
                  const legacy = readStored(storage, `clowdy:composer-files:@new-chat:${projectId}:${item.id}`);
                  return Array.isArray(legacy) ? { ...item, files: legacy, hasFiles: legacy.length > 0 } : item;
              })
            : raw;
        this.drafts = restore(migrated);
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
        makeAutoObservable(this, { drafts: observableRef });
    }

    createOrOpen(folderId: FolderId | null, workspace: ChatWorkspaceChoice | null, daemonId?: string): NewChatDraft {
        const existing = this.findPlace(folderId, workspace, daemonId);
        if (existing) return existing;
        const draft: NewChatDraft = {
            id: crypto.randomUUID(),
            ...(daemonId && { daemonId }),
            folderId,
            workspace,
            doc: emptyComposerDoc(),
        };
        this.drafts = [...this.drafts, draft];
        this.persist();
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
        return draft;
    }

    get(id: string): NewChatDraft | undefined {
        return this.drafts.find(draft => draft.id === id);
    }

    updatePlace(
        id: string,
        folderId: FolderId | null,
        workspace: ChatWorkspaceChoice | null,
        daemonId?: string | null
    ): void {
        this.drafts = this.drafts.map(draft => {
            if (draft.id !== id) return draft;
            if (daemonId === undefined) return { ...draft, folderId, workspace };
            const next = { ...draft, folderId, workspace };
            if (daemonId === null) {
                delete next.daemonId;
            } else {
                next.daemonId = daemonId;
            }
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

            if (flips || draft.taskId) this.publish();
            else {
                clearTimeout(this.#news);
                this.#news = setTimeout(() => this.publish(), DOC_NEWS_DELAY);
            }
        }

        this.persist();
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
                        draft.boundChatId ||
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

    updateAttachments(id: string, attachments: readonly Attachment[]): void {
        this.drafts = this.drafts.map(draft => (draft.id === id ? { ...draft, attachments } : draft));
        this.persist();
    }

    updateFiles(id: string, files: readonly DraftFile[]): boolean {
        if (!this.get(id)) return false;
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
        return this.persist();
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
    }

    updateEngine(id: string, engine: string | null): void {
        this.drafts = this.drafts.map(draft =>
            draft.id === id
                ? { ...draft, engine: engine ?? undefined, ...(draft.engine !== engine && { fast: undefined }) }
                : draft
        );
        this.persist();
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
                        draft.boundChatId ||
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
        this.drafts = this.drafts.filter(draft => draft.id !== id);
        if (this.persist()) return true;
        this.drafts = previous;
        return false;
    }

    /** Persist the intent before the daemon can tombstone the draft, so an uncertain response can be retried. */
    beginDiscard(id: string): boolean {
        const draft = this.get(id);
        if (!draft || draft.createdChat || draft.boundChatId || draft.operation || draft.firstMessage) return false;
        if (draft.deleting) return true;
        // A capture or upload may finish after the close button was rendered.
        if (
            draft.annotations?.length ||
            draft.annotationEdit ||
            draft.annotationCaptures?.length ||
            draft.files?.length ||
            draft.attachments?.length ||
            draft.hasFiles ||
            draft.reply
        )
            return false;
        const previous = this.drafts;
        this.drafts = this.drafts.map(item => (item.id === id ? { ...item, deleting: true } : item));
        if (this.persist()) return true;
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

    /** No merge: this window may have unsent data or a delayed capture. */
    preserveBoundDraft(id: string, chatId: string, missing: boolean): boolean {
        const draft = this.get(id);
        if (!draft?.deleting) return false;
        const previous = this.drafts;
        this.drafts = this.drafts.map(item =>
            item.id === id ? { ...item, deleting: undefined, boundChatId: chatId, boundChatMissing: missing } : item
        );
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
                    draft.boundChatId ||
                    draft.hasFiles ||
                    draft.reply
            )
        );
    }
}
