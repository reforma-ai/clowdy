import {
    closeSync,
    constants,
    copyFileSync,
    existsSync,
    fstatSync,
    mkdirSync,
    openSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import {
    browserAnnotationSchema,
    MAX_ATTACHMENT_BYTES,
    MAX_ATTACHMENTS_BYTES_PER_MESSAGE,
    MAX_ATTACHMENTS_PER_MESSAGE,
    MAX_BROWSER_COMMENT_IMAGE_BYTES,
    MAX_BROWSER_COMMENT_IMAGE_TOTAL_BYTES,
    MAX_BROWSER_COMMENTS,
    MAX_TASK_ATTACHMENTS,
} from '@clowdy/protocol';

import {
    type ActorContext,
    actorChatOwner,
    type ChatOwner,
    getChatOwner,
    isOwnerVisible,
    LOCAL_OWNER_ACTOR,
    memberActor,
} from '../actor';
import {
    allAttachmentIds,
    countTaskAttachments,
    deleteAttachment,
    deleteAttachmentsOfChat,
    deleteAttachmentsOfProject,
    getAttachment,
    insertAttachment,
    listTaskAttachments,
    markAttachmentsSent,
    markAttachmentsUnsent,
    setAttachmentTask,
    unsentAttachmentIdsBefore,
} from '../db/attachments';
import { getChat } from '../db/chats';
import { conflict, invalid, notFound, TooLargeError } from '../errors';
import { newId } from '../ids';
import { safeImageDimensions } from '../imageDimensions';
import { formatSize } from './message';
import { mediaTypeOf, safeFileName } from './names';

import type { FileHandle } from 'node:fs/promises';
import type { Actor, Attachment, BrowserAnnotation, Project, TaskAttachment, ToolImageMime } from '@clowdy/protocol';
import type { AttachmentRecord } from '../db/attachments';
import type { Store } from '../store';
import type { AgentFile } from './message';

/** A file that was uploaded and never sent is removed after this long. */
export const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

export const toAttachment = ({ id, name, mediaType, size }: AttachmentRecord): Attachment => ({
    id,
    name,
    mediaType,
    size,
});

/** A task's file as clients see it. Call it only for a row with `taskId`. */
export const toTaskAttachment = (record: AttachmentRecord): TaskAttachment => ({
    id: record.id,
    taskId: record.taskId as string,
    name: record.name,
    mediaType: record.mediaType,
    size: record.size,
    createdAt: record.createdAt,
    createdBy: record.taskCreatedBy ?? { kind: 'user' },
    fromChat: record.chatId !== undefined,
});

/** Where an upload goes when a task takes it: the task, and who uploads. */
export interface TaskUploadTarget {
    taskId: string;
    createdBy: Actor;
}

const tooManyTaskFiles = () => invalid(`A task may hold at most ${MAX_TASK_ATTACHMENTS} files`);

const tooLarge = () =>
    new TooLargeError(`A file may be at most ${formatSize(MAX_ATTACHMENT_BYTES)}`, { maxBytes: MAX_ATTACHMENT_BYTES });

function validAnnotationImage(bytes: Buffer, mime: string): boolean {
    const signature =
        mime === 'image/png'
            ? bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
            : mime === 'image/jpeg'
              ? bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))
              : mime === 'image/gif'
                ? ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii'))
                : mime === 'image/webp' &&
                  bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
                  bytes.subarray(8, 12).toString('ascii') === 'WEBP';
    return signature && safeImageDimensions(bytes, mime as ToolImageMime, 8000);
}

function isNewAnnotationDraft(projectId: string, draftId: string): boolean {
    const prefix = [`@new-chat:${projectId}:`, `@new-chat:ask-${projectId}:`].find(value => draftId.startsWith(value));
    return (
        !!prefix &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(draftId.slice(prefix.length))
    );
}

function readAnnotationBytes(path: string, expectedSize: number): Buffer | undefined {
    let fd: number | undefined;
    try {
        fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        const stat = fstatSync(fd);
        if (
            !stat.isFile() ||
            stat.size !== expectedSize ||
            stat.size < 1 ||
            stat.size > MAX_BROWSER_COMMENT_IMAGE_BYTES
        )
            return;
        return readFileSync(fd);
    } catch {
        return;
    } finally {
        if (fd !== undefined) closeSync(fd);
    }
}

/** What the HTTP route hands over: the request, reduced to what storing it needs. */
export interface Upload {
    /** The `name` query parameter, as sent. */
    name: string | null;
    /** The request's `Content-Type`. */
    contentType: string | null;
    /** `null` when the request had no body at all. */
    body: AsyncIterable<Uint8Array> | null;
    /** The `Content-Length` the client declared; 0 when it sent none. */
    declaredLength: number;
}

export type AnnotationDraftBinding = { state: 'unbound' } | { state: 'discarded' } | { state: 'bound'; chatId: string };

async function writeAll(handle: FileHandle, chunk: Uint8Array): Promise<void> {
    for (let offset = 0; offset < chunk.length; ) {
        offset += (await handle.write(chunk, offset, chunk.length - offset)).bytesWritten;
    }
}

/**
 * Files attached to messages. The bytes are `<dataDir>/attachments/<id>/<name>`: the folder is unique, so the file keeps the name the
 * person gave it, which is what the agent reads in the message. A row in `attachments` says whose it is and whether a message
 * has claimed it. Uploads never emit an event (only the uploader needs the answer); the message that sends a file does, and carries it.
 */
export class AttachmentsService {
    readonly root: string;
    /** Folders of uploads still being written: the sweep must not take them for strays. */
    private uploading = new Set<string>();
    private annotationUploads = new Map<string, Promise<Attachment>>();

    constructor(
        private store: Store,
        dataDir: string
    ) {
        this.root = join(dataDir, 'attachments');
    }

    /** Where the bytes of a file are. */
    pathOf(record: Pick<AttachmentRecord, 'id' | 'name'>): string {
        return join(this.root, record.id, record.name);
    }

    /** A file as the agent reads of it: where it is, its type and its size (`messageWithFiles`). */
    agentFile(record: Pick<AttachmentRecord, 'id' | 'name' | 'mediaType' | 'size' | 'annotationDraftId'>): AgentFile {
        return {
            id: record.id,
            path: this.pathOf(record),
            mediaType: record.mediaType,
            size: record.size,
            ...(record.annotationDraftId && { annotation: true }),
        };
    }

    /** Annotation images are scoped to one existing chat or one new-chat draft. */
    private draftRowOwner(row: {
        owner_backend_id: string | null;
        owner_user_id: string | null;
    }): ChatOwner | undefined {
        return row.owner_backend_id && row.owner_user_id
            ? { backendId: row.owner_backend_id, userId: row.owner_user_id }
            : undefined;
    }

    private recordOwner(record: Pick<AttachmentRecord, 'ownerBackendId' | 'ownerUserId'>): ChatOwner | undefined {
        return record.ownerBackendId && record.ownerUserId
            ? { backendId: record.ownerBackendId, userId: record.ownerUserId }
            : undefined;
    }

    private canAccessAttachment(record: AttachmentRecord, actor: ActorContext): boolean {
        if (record.chatId) {
            return isOwnerVisible(getChatOwner(this.store.db, record.chatId), actor);
        }

        return isOwnerVisible(this.recordOwner(record), actor);
    }

    private unboundDraftOwner(projectId: string, draftId: string): ChatOwner | undefined {
        const row = this.store.db
            .query(
                `SELECT owner_backend_id, owner_user_id FROM annotation_draft_state WHERE project_id = ? AND draft_id = ?
                 UNION ALL
                 SELECT owner_backend_id, owner_user_id FROM annotation_capture_pins WHERE project_id = ? AND draft_id = ?
                 UNION ALL
                 SELECT owner_backend_id, owner_user_id FROM attachments WHERE project_id = ? AND annotation_draft_id = ?
                 LIMIT 1`
            )
            .get(projectId, draftId, projectId, draftId, projectId, draftId) as {
            owner_backend_id: string | null;
            owner_user_id: string | null;
        } | null;

        return row ? this.draftRowOwner(row) : undefined;
    }

    private hasUnboundDraftRows(projectId: string, draftId: string): boolean {
        return (
            this.store.db
                .query(
                    `SELECT 1 FROM annotation_draft_state WHERE project_id = ? AND draft_id = ?
                     UNION ALL
                     SELECT 1 FROM annotation_capture_pins WHERE project_id = ? AND draft_id = ?
                     UNION ALL
                     SELECT 1 FROM attachments WHERE project_id = ? AND annotation_draft_id = ?
                     LIMIT 1`
                )
                .get(projectId, draftId, projectId, draftId, projectId, draftId) !== null
        );
    }

    private draftSweepActor(projectId: string, draftId: string): ActorContext {
        if (isNewAnnotationDraft(projectId, draftId)) {
            const binding = this.store.db
                .query(
                    'SELECT chat_id, owner_backend_id, owner_user_id FROM annotation_draft_bindings WHERE project_id = ? AND draft_id = ?'
                )
                .get(projectId, draftId) as {
                chat_id: string;
                owner_backend_id: string | null;
                owner_user_id: string | null;
            } | null;
            const owner =
                (binding?.chat_id ? getChatOwner(this.store.db, binding.chat_id) : undefined) ??
                (binding ? this.draftRowOwner(binding) : this.unboundDraftOwner(projectId, draftId));
            return owner ? memberActor(owner.backendId, owner.userId, new Set([projectId])) : LOCAL_OWNER_ACTOR;
        }
        const owner = getChatOwner(this.store.db, draftId);
        return owner ? memberActor(owner.backendId, owner.userId, new Set([projectId])) : LOCAL_OWNER_ACTOR;
    }

    private requireDraft(projectId: string, draftId: string, actor: ActorContext = LOCAL_OWNER_ACTOR): string {
        if (isNewAnnotationDraft(projectId, draftId)) {
            const binding = this.store.db
                .query(
                    'SELECT chat_id, owner_backend_id, owner_user_id FROM annotation_draft_bindings WHERE project_id = ? AND draft_id = ?'
                )
                .get(projectId, draftId) as {
                chat_id: string;
                owner_backend_id: string | null;
                owner_user_id: string | null;
            } | null;
            if (!binding) {
                if (
                    this.hasUnboundDraftRows(projectId, draftId) &&
                    !isOwnerVisible(this.unboundDraftOwner(projectId, draftId), actor)
                ) {
                    throw notFound('Draft', draftId);
                }
                return draftId;
            }
            if (!binding.chat_id) throw notFound('Draft', draftId);
            draftId = binding.chat_id;
        }
        if (
            getChat(this.store.db, draftId)?.projectId !== projectId ||
            !isOwnerVisible(getChatOwner(this.store.db, draftId), actor)
        ) {
            throw notFound('Draft', draftId);
        }
        return draftId;
    }

    /** Read the daemon's version of the annotations for one draft. */
    annotationDraftState(
        projectId: string,
        draftId: string,
        actor: ActorContext = LOCAL_OWNER_ACTOR
    ): { revision: number; annotations: BrowserAnnotation[] } {
        draftId = this.requireDraft(projectId, draftId, actor);
        const row = this.store.db
            .query('SELECT revision, annotations FROM annotation_draft_state WHERE project_id = ? AND draft_id = ?')
            .get(projectId, draftId) as { revision: number; annotations: string } | null;
        return row
            ? { revision: row.revision, annotations: JSON.parse(row.annotations) }
            : { revision: 0, annotations: [] };
    }

    /** Reject stale replacements instead of allowing a second window to overwrite newer comments. */
    replaceAnnotationDraft(
        projectId: string,
        draftId: string,
        revision: number,
        annotations: readonly BrowserAnnotation[],
        actor: ActorContext = LOCAL_OWNER_ACTOR
    ): { revision: number; annotations: BrowserAnnotation[] } {
        return this.store.tx(() => {
            const owner = this.requireDraft(projectId, draftId, actor);
            const current = this.annotationDraftState(projectId, owner, actor);
            if (!Number.isSafeInteger(revision) || revision !== current.revision) throw conflict('Draft changed');
            if (
                annotations.length > MAX_BROWSER_COMMENTS ||
                new Set(annotations.map(item => item.id)).size !== annotations.length ||
                new Set(annotations.map(item => item.screenshotId)).size !== annotations.length ||
                annotations.some(
                    item =>
                        !browserAnnotationSchema.safeParse(item).success ||
                        item.owner.projectId !== projectId ||
                        this.requireDraft(projectId, item.owner.draftId, actor) !== owner
                )
            )
                throw invalid('Invalid browser comments');
            this.annotationRecords(
                projectId,
                owner,
                annotations.map(item => item.screenshotId),
                actor
            );
            const saved = annotations.map(item => ({ ...item, owner: { projectId, draftId: owner } }));
            const next = revision + 1;
            const chatOwner = actorChatOwner(actor);
            this.store.db
                .query(`INSERT INTO annotation_draft_state (project_id, draft_id, revision, annotations, owner_backend_id, owner_user_id)
                    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(project_id, draft_id)
                    DO UPDATE SET revision = excluded.revision, annotations = excluded.annotations`)
                .run(
                    projectId,
                    owner,
                    next,
                    JSON.stringify(saved),
                    chatOwner?.backendId ?? null,
                    chatOwner?.userId ?? null
                );
            const referenced = new Set(saved.map(item => item.screenshotId));
            // Referenced captures no longer need a separate pin, even if the renderer loses the response.
            for (const id of referenced)
                this.store.db
                    .query('UPDATE annotation_capture_pins SET active = 0 WHERE project_id = ? AND image_id = ?')
                    .run(projectId, id);
            for (const item of current.annotations) {
                if (referenced.has(item.screenshotId)) continue;
                const held = this.store.db
                    .query('SELECT 1 FROM annotation_capture_pins WHERE project_id = ? AND image_id = ? AND active = 1')
                    .get(projectId, item.screenshotId);
                if (!held) this.removeAnnotation(projectId, owner, item.screenshotId, actor);
            }
            return { revision: next, annotations: saved };
        });
    }

    /** Accept only the current revision, then clear exactly that snapshot in the message transaction. */
    acceptAnnotationDraft(
        projectId: string,
        chatId: string,
        revision: number,
        submitted: readonly BrowserAnnotation[],
        actor: ActorContext = LOCAL_OWNER_ACTOR
    ): void {
        const current = this.annotationDraftState(projectId, chatId, actor);
        if (current.revision !== revision || JSON.stringify(current.annotations) !== JSON.stringify(submitted))
            throw conflict('Browser comments changed; review the draft before sending');
        if (submitted.length) this.replaceAnnotationDraft(projectId, chatId, revision, [], actor);
    }

    /** Queue removal returns the immutable images to the authoritative draft transactionally. */
    restoreQueuedAnnotations(projectId: string, chatId: string, annotations: readonly BrowserAnnotation[]): void {
        if (!annotations.length) return;
        const actor = this.draftSweepActor(projectId, chatId);
        const current = this.annotationDraftState(projectId, chatId, actor);
        const ids = new Set(current.annotations.map(item => item.id));
        const restored = annotations.map(item => (ids.has(item.id) ? { ...item, id: crypto.randomUUID() } : item));
        this.replaceAnnotationDraft(projectId, chatId, current.revision, [...restored, ...current.annotations], actor);
    }

    private pinKey(projectId: string, pinId: string): string {
        return `${projectId}:${pinId}`;
    }

    private pin(
        projectId: string,
        draftId: string,
        pinId: string,
        actor: ActorContext = LOCAL_OWNER_ACTOR
    ): { active: number; image_id: string | null; touched_at: number } | undefined {
        const owner = this.requireDraft(projectId, draftId, actor);
        const row = this.store.db
            .query(
                'SELECT draft_id, active, image_id, touched_at, owner_backend_id, owner_user_id FROM annotation_capture_pins WHERE project_id = ? AND pin_id = ?'
            )
            .get(projectId, pinId) as {
            draft_id: string;
            active: number;
            image_id: string | null;
            touched_at: number;
            owner_backend_id: string | null;
            owner_user_id: string | null;
        } | null;
        if (
            row &&
            (!isOwnerVisible(this.draftRowOwner(row), actor) ||
                this.requireDraft(projectId, row.draft_id, actor) !== owner)
        )
            throw notFound('Capture pin', pinId);
        return row ?? undefined;
    }

    /** Distinguish a consumed or expired pin from an acquisition whose outcome is not yet known. */
    annotationPinStatus(
        projectId: string,
        draftId: string,
        pinId: string,
        actor: ActorContext = LOCAL_OWNER_ACTOR
    ): 'active' | 'inactive' | 'missing' {
        const pin = this.pin(projectId, draftId, pinId, actor);
        if (!pin) return 'missing';
        if (
            pin.active &&
            pin.touched_at < Date.now() - STALE_AFTER_MS &&
            !this.annotationUploads.has(this.pinKey(projectId, pinId))
        ) {
            this.expireAnnotationPin(projectId, draftId, pinId, pin.image_id);
            return 'inactive';
        }
        return pin.active ? 'active' : 'inactive';
    }

    /** The image attached to this live capture, within its draft. */
    annotationPinImage(
        projectId: string,
        draftId: string,
        pinId: string,
        actor: ActorContext = LOCAL_OWNER_ACTOR
    ): Attachment | undefined {
        const pin = this.pin(projectId, draftId, pinId, actor);
        if (!pin?.active) throw conflict('An active capture pin is required');
        return pin.image_id
            ? toAttachment(this.readAnnotation(projectId, draftId, pin.image_id, actor).record)
            : undefined;
    }

    acquireAnnotationPin(
        projectId: string,
        draftId: string,
        pinId: string,
        actor: ActorContext = LOCAL_OWNER_ACTOR
    ): void {
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(pinId))
            throw invalid('Invalid capture pin');
        const chatOwner = actorChatOwner(actor);
        this.store.tx(() => {
            const row = this.pin(projectId, draftId, pinId, actor);
            if (row && !row.active) throw conflict('This capture pin was released');
            if (row)
                this.store.db
                    .query('UPDATE annotation_capture_pins SET touched_at = ? WHERE project_id = ? AND pin_id = ?')
                    .run(Date.now(), projectId, pinId);
            if (!row)
                this.store.db
                    .query(
                        'INSERT INTO annotation_capture_pins (project_id, pin_id, draft_id, active, touched_at, owner_backend_id, owner_user_id) VALUES (?, ?, ?, 1, ?, ?, ?)'
                    )
                    .run(
                        projectId,
                        pinId,
                        draftId,
                        Date.now(),
                        chatOwner?.backendId ?? null,
                        chatOwner?.userId ?? null
                    );
        });
    }

    releaseAnnotationPin(
        projectId: string,
        draftId: string,
        pinId: string,
        onlyEmpty = false,
        actor: ActorContext = LOCAL_OWNER_ACTOR
    ): void {
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(pinId))
            throw invalid('Invalid capture pin');
        const chatOwner = actorChatOwner(actor);
        this.store.tx(() => {
            const row = this.pin(projectId, draftId, pinId, actor);
            if (this.annotationUploads.has(this.pinKey(projectId, pinId)))
                throw conflict('This capture is still uploading');
            if (onlyEmpty && row?.image_id) throw conflict('This capture already has an image');
            if (row)
                this.store.db
                    .query('UPDATE annotation_capture_pins SET active = 0 WHERE project_id = ? AND pin_id = ?')
                    .run(projectId, pinId);
            else
                this.store.db
                    .query(
                        'INSERT INTO annotation_capture_pins (project_id, pin_id, draft_id, active, owner_backend_id, owner_user_id) VALUES (?, ?, ?, 0, ?, ?)'
                    )
                    .run(projectId, pinId, draftId, chatOwner?.backendId ?? null, chatOwner?.userId ?? null);
        });
    }

    /** Release from the renderer only after association, or explicitly abandon an unused capture. */
    finishAnnotationCapture(
        projectId: string,
        draftId: string,
        pinId: string,
        onlyEmpty: boolean,
        discard: boolean,
        actor: ActorContext = LOCAL_OWNER_ACTOR
    ): void {
        this.store.tx(() => {
            const pin = this.pin(projectId, draftId, pinId, actor);
            if (pin?.active && pin.image_id) {
                if (onlyEmpty || !discard) throw conflict('This capture already has an image');
                this.releaseAnnotationPin(projectId, draftId, pinId, false, actor);
                this.removeAnnotation(projectId, draftId, pin.image_id, actor);
            } else {
                this.releaseAnnotationPin(projectId, draftId, pinId, onlyEmpty, actor);
            }
        });
    }

    async uploadAnnotation(
        project: Project,
        draftId: string,
        upload: Upload,
        pinId: string,
        actor: ActorContext = LOCAL_OWNER_ACTOR
    ): Promise<Attachment> {
        const pin = this.pin(project.id, draftId, pinId, actor);
        if (!pin?.active) throw conflict('An active capture pin is required');
        if (pin.image_id) return this.verifyAnnotationRetry(project.id, draftId, pin.image_id, upload, actor);
        const key = this.pinKey(project.id, pinId);
        const existing = this.annotationUploads.get(key);
        if (existing) {
            const previous = await existing;
            return this.verifyAnnotationRetry(project.id, draftId, previous.id, upload, actor);
        }
        const pending = this.upload(project, upload, draftId, pinId, undefined, actor);
        this.annotationUploads.set(key, pending);
        try {
            return await pending;
        } finally {
            this.annotationUploads.delete(key);
        }
    }

    /** A pin names one capture: a retry must contain exactly the image it already stored. */
    private async verifyAnnotationRetry(
        projectId: string,
        draftId: string,
        id: string,
        upload: Upload,
        actor: ActorContext = LOCAL_OWNER_ACTOR
    ): Promise<Attachment> {
        const { record, path } = this.readAnnotation(projectId, draftId, id, actor);
        if (
            !upload.body ||
            !upload.name?.trim() ||
            upload.declaredLength > MAX_BROWSER_COMMENT_IMAGE_BYTES ||
            safeFileName(upload.name) !== record.name ||
            mediaTypeOf(upload.contentType, record.name) !== record.mediaType
        )
            throw conflict('This capture already has a different image');
        const stored = readAnnotationBytes(path, record.size);
        if (!stored) throw notFound('Attachment', id);
        let offset = 0;
        for await (const chunk of upload.body) {
            if (offset + chunk.length > stored.length || !stored.subarray(offset, offset + chunk.length).equals(chunk))
                throw conflict('This capture already has a different image');
            offset += chunk.length;
        }
        if (offset !== stored.length) throw conflict('This capture already has a different image');
        return toAttachment(record);
    }

    readAnnotation(
        projectId: string,
        draftId: string,
        id: string,
        actor: ActorContext = LOCAL_OWNER_ACTOR
    ): { record: AttachmentRecord; path: string } {
        draftId = this.requireDraft(projectId, draftId, actor);
        const record = this.require(projectId, id);
        if (
            record.annotationDraftId !== draftId ||
            !this.canAccessAttachment(record, actor) ||
            !existsSync(this.pathOf(record))
        )
            throw notFound('Attachment', id);
        return { record, path: this.pathOf(record) };
    }

    readAnnotationContent(
        projectId: string,
        draftId: string,
        id: string,
        actor: ActorContext = LOCAL_OWNER_ACTOR
    ): { record: AttachmentRecord; bytes: Buffer } {
        const { record, path } = this.readAnnotation(projectId, draftId, id, actor);
        const bytes = readAnnotationBytes(path, record.size);
        if (!bytes || !validAnnotationImage(bytes, record.mediaType)) throw notFound('Attachment', id);
        return { record, bytes };
    }

    removeAnnotation(projectId: string, draftId: string, id: string, actor: ActorContext = LOCAL_OWNER_ACTOR): void {
        this.store.tx(() => {
            draftId = this.requireDraft(projectId, draftId, actor);
            const record = this.require(projectId, id);
            if (record.annotationDraftId !== draftId || !this.canAccessAttachment(record, actor))
                throw notFound('Attachment', id);
            if (record.chatId) throw conflict('This image belongs to a message');
            if (this.annotationDraftState(projectId, draftId, actor).annotations.some(item => item.screenshotId === id))
                throw conflict('This comment image is still in use');
            if (
                this.store.db
                    .query('SELECT 1 FROM annotation_capture_pins WHERE project_id = ? AND image_id = ? AND active = 1')
                    .get(projectId, id)
            )
                throw conflict('This comment image is still in use');
            deleteAttachment(this.store.db, id);
            this.store.afterCommit(() => this.removeFolder(id));
        });
    }

    /** Read the exact draft's durable binding, including a deleted chat's historic ID. */
    annotationDraftBinding(
        projectId: string,
        draftId: string,
        actor: ActorContext = LOCAL_OWNER_ACTOR
    ): AnnotationDraftBinding {
        if (!isNewAnnotationDraft(projectId, draftId)) throw invalid('Invalid new chat draft');
        const binding = this.store.db
            .query(
                'SELECT chat_id, owner_backend_id, owner_user_id FROM annotation_draft_bindings WHERE project_id = ? AND draft_id = ?'
            )
            .get(projectId, draftId) as {
            chat_id: string;
            owner_backend_id: string | null;
            owner_user_id: string | null;
        } | null;
        if (binding) {
            const owner =
                (binding.chat_id ? getChatOwner(this.store.db, binding.chat_id) : undefined) ??
                this.draftRowOwner(binding);
            if (!isOwnerVisible(owner, actor)) throw notFound('Draft', draftId);
            return binding.chat_id ? { state: 'bound', chatId: binding.chat_id } : { state: 'discarded' };
        }
        if (
            this.hasUnboundDraftRows(projectId, draftId) &&
            !isOwnerVisible(this.unboundDraftOwner(projectId, draftId), actor)
        ) {
            throw notFound('Draft', draftId);
        }
        return { state: 'unbound' };
    }

    /** Permanently discards an unstarted draft; the tombstone refuses late uploads and later binding. */
    discardAnnotationDraft(projectId: string, draftId: string, actor: ActorContext = LOCAL_OWNER_ACTOR): void {
        if (!isNewAnnotationDraft(projectId, draftId)) throw invalid('Invalid new chat draft');
        const chatOwner = actorChatOwner(actor);
        this.store.tx(() => {
            const binding = this.store.db
                .query(
                    'SELECT chat_id, owner_backend_id, owner_user_id FROM annotation_draft_bindings WHERE project_id = ? AND draft_id = ?'
                )
                .get(projectId, draftId) as {
                chat_id: string;
                owner_backend_id: string | null;
                owner_user_id: string | null;
            } | null;
            if (binding?.chat_id) {
                const owner = getChatOwner(this.store.db, binding.chat_id) ?? this.draftRowOwner(binding);
                if (!isOwnerVisible(owner, actor)) throw notFound('Draft', draftId);
                throw conflict('This draft belongs to a chat');
            }
            if (binding) {
                if (!isOwnerVisible(this.draftRowOwner(binding), actor)) throw notFound('Draft', draftId);
                return;
            }
            if (
                this.hasUnboundDraftRows(projectId, draftId) &&
                !isOwnerVisible(this.unboundDraftOwner(projectId, draftId), actor)
            ) {
                throw notFound('Draft', draftId);
            }
            if (this.annotationDraftState(projectId, draftId, actor).annotations.length)
                throw conflict('This draft has browser comments');
            if (
                this.store.db
                    .query('SELECT 1 FROM annotation_capture_pins WHERE project_id = ? AND draft_id = ? AND active = 1')
                    .get(projectId, draftId)
            )
                throw conflict('This draft has an active comment capture');
            this.store.db
                .query(
                    'INSERT INTO annotation_draft_bindings (project_id, draft_id, chat_id, owner_backend_id, owner_user_id) VALUES (?, ?, ?, ?, ?)'
                )
                .run(projectId, draftId, '', chatOwner?.backendId ?? null, chatOwner?.userId ?? null);
            this.store.db
                .query('DELETE FROM annotation_draft_state WHERE project_id = ? AND draft_id = ?')
                .run(projectId, draftId);
            const ids = (
                this.store.db
                    .query(
                        'SELECT id FROM attachments WHERE project_id = ? AND annotation_draft_id = ? AND chat_id IS NULL'
                    )
                    .all(projectId, draftId) as { id: string }[]
            ).map(row => row.id);
            ids.forEach(id => deleteAttachment(this.store.db, id));
            this.store.afterCommit(() => ids.forEach(id => this.removeFolder(id)));
        });
    }

    /** Call in the transaction creating the new chat, before its first message. */
    bindAnnotationDraft(
        projectId: string,
        chatId: string,
        draftId: string,
        ids: readonly string[],
        actor: ActorContext = LOCAL_OWNER_ACTOR
    ): void {
        if (
            ![`@new-chat:${projectId}:`, `@new-chat:ask-${projectId}:`].some(prefix => draftId.startsWith(prefix)) ||
            this.requireDraft(projectId, draftId, actor) !== draftId ||
            getChat(this.store.db, chatId)?.projectId !== projectId ||
            !isOwnerVisible(getChatOwner(this.store.db, chatId), actor)
        )
            throw invalid('The annotation draft does not belong to the new chat');
        this.annotationRecords(projectId, draftId, ids, actor);
        const draft = this.annotationDraftState(projectId, draftId, actor);
        const destination = this.annotationDraftState(projectId, chatId, actor);
        if (destination.revision !== 0) throw conflict('The chat already has browser comments');
        const chatOwner = getChatOwner(this.store.db, chatId) ?? actorChatOwner(actor);
        this.store.db
            .query(
                'INSERT INTO annotation_draft_bindings (project_id, draft_id, chat_id, owner_backend_id, owner_user_id) VALUES (?, ?, ?, ?, ?)'
            )
            .run(projectId, draftId, chatId, chatOwner?.backendId ?? null, chatOwner?.userId ?? null);
        if (draft.revision !== 0) {
            this.store.db
                .query('DELETE FROM annotation_draft_state WHERE project_id = ? AND draft_id = ?')
                .run(projectId, draftId);
            this.store.db
                .query(
                    'INSERT INTO annotation_draft_state (project_id, draft_id, revision, annotations, owner_backend_id, owner_user_id) VALUES (?, ?, ?, ?, ?, ?)'
                )
                .run(
                    projectId,
                    chatId,
                    draft.revision + 1,
                    JSON.stringify(draft.annotations.map(item => ({ ...item, owner: { projectId, draftId: chatId } }))),
                    chatOwner?.backendId ?? null,
                    chatOwner?.userId ?? null
                );
        }
        this.store.db
            .query(
                'UPDATE attachments SET annotation_draft_id = ? WHERE project_id = ? AND annotation_draft_id = ? AND chat_id IS NULL'
            )
            .run(chatId, projectId, draftId);
    }

    /** Validate within the send transaction, then markSent with the rest of the message. */
    claimAnnotations(
        projectId: string,
        chatId: string,
        ids: readonly string[],
        actor: ActorContext = LOCAL_OWNER_ACTOR
    ): AttachmentRecord[] {
        this.requireDraft(projectId, chatId, actor);
        return this.annotationRecords(projectId, chatId, ids, actor);
    }

    /** Copies each draft image for a message, leaving the draft's original available to concurrent edits. */
    copyAnnotationsForSend(
        projectId: string,
        chatId: string,
        ids: readonly string[],
        actor: ActorContext = LOCAL_OWNER_ACTOR
    ): {
        files: AttachmentRecord[];
        copies: Map<string, string>;
    } {
        const originals = this.claimAnnotations(projectId, chatId, ids, actor);
        const folders: string[] = [];
        const copies = new Map<string, string>();
        this.store.afterRollback(() => folders.forEach(id => this.removeFolder(id)));
        try {
            const files = originals.map(original => {
                const bytes = readAnnotationBytes(this.pathOf(original), original.size);
                if (!bytes || !validAnnotationImage(bytes, original.mediaType))
                    throw invalid('The comment image is invalid or unsupported');
                const id = newId('att');
                const folder = join(this.root, id);
                mkdirSync(folder, { recursive: true, mode: 0o700 });
                folders.push(id);
                writeFileSync(join(folder, original.name), bytes, { flag: 'wx', mode: 0o600 });
                const copy: AttachmentRecord = { ...original, id, createdAt: Date.now() };
                insertAttachment(this.store.db, copy);
                this.store.db.query('UPDATE attachments SET annotation_retained = 1 WHERE id = ?').run(original.id);
                copies.set(original.id, id);
                return copy;
            });
            return { files, copies };
        } catch (error) {
            folders.forEach(id => this.removeFolder(id));
            throw error;
        }
    }

    private annotationRecords(
        projectId: string,
        draftId: string,
        ids: readonly string[],
        actor: ActorContext = LOCAL_OWNER_ACTOR
    ): AttachmentRecord[] {
        if (ids.length > MAX_BROWSER_COMMENTS || new Set(ids).size !== ids.length)
            throw invalid('Invalid comment image list');
        const records = ids.map(id => {
            const { record } = this.readAnnotation(projectId, draftId, id, actor);
            if (record.chatId) throw conflict('The comment image is already in use');
            const bytes = readAnnotationBytes(this.pathOf(record), record.size);
            if (!bytes || bytes.length !== record.size || !validAnnotationImage(bytes, record.mediaType))
                throw invalid('The comment image is invalid or unsupported');
            return record;
        });
        if (records.reduce((sum, record) => sum + record.size, 0) > MAX_BROWSER_COMMENT_IMAGE_TOTAL_BYTES)
            throw invalid('Comment images may total at most 8 MB');
        return records;
    }

    /**
     * Stores the body as a file of the project and returns it. A declared length over the limit is refused unread; the body is also
     * read in chunks and cut off at `MAX_ATTACHMENT_BYTES`, so a client that lies about, or hides, its length cannot fill the disk.
     * A failed or refused upload leaves nothing behind.
     */
    async upload(
        project: Project,
        { name: rawName, contentType, body, declaredLength }: Upload,
        annotationDraftId?: string,
        pinId?: string,
        task?: TaskUploadTarget,
        actor: ActorContext = LOCAL_OWNER_ACTOR
    ): Promise<Attachment> {
        if (annotationDraftId && !pinId) throw conflict('An active capture pin is required');
        if (annotationDraftId && task) throw invalid('A browser comment image cannot go to a task');
        if (annotationDraftId) this.requireDraft(project.id, annotationDraftId, actor);
        const maxBytes = annotationDraftId ? MAX_BROWSER_COMMENT_IMAGE_BYTES : MAX_ATTACHMENT_BYTES;
        if (rawName === null || !rawName.trim()) {
            throw invalid('The file needs a name: pass it as ?name=');
        }

        if (declaredLength > maxBytes) {
            throw annotationDraftId
                ? new TooLargeError('A comment image may be at most 3 MB', { maxBytes })
                : tooLarge();
        }

        if (body === null) {
            throw invalid('The file is empty');
        }

        this.sweep();

        const name = safeFileName(rawName);
        const id = newId('att');
        const folder = join(this.root, id);
        let size = 0;

        this.uploading.add(id);

        try {
            // Screenshots and documents of the person: readable by them alone, like the other files the daemon keeps.
            mkdirSync(folder, { recursive: true, mode: 0o700 });

            const handle = await open(join(folder, name), 'wx', 0o600);

            try {
                for await (const chunk of body) {
                    size += chunk.length;

                    if (size > maxBytes) {
                        throw annotationDraftId
                            ? new TooLargeError('A comment image may be at most 3 MB', { maxBytes })
                            : tooLarge();
                    }

                    await writeAll(handle, chunk);
                }
            } finally {
                await handle.close();
            }

            if (size === 0) {
                throw invalid('The file is empty');
            }

            const chatOwner = actorChatOwner(actor);
            const record: AttachmentRecord = {
                id,
                name,
                mediaType: mediaTypeOf(contentType, name),
                size,
                projectId: project.id,
                createdAt: Date.now(),
                ...(annotationDraftId && { annotationDraftId }),
                ...(task && { taskId: task.taskId, taskCreatedBy: task.createdBy }),
                ...(chatOwner && { ownerBackendId: chatOwner.backendId, ownerUserId: chatOwner.userId }),
            };

            if (annotationDraftId) {
                const bytes = readFileSync(join(folder, name));
                if (!validAnnotationImage(bytes, record.mediaType)) {
                    throw invalid('The comment image is invalid or unsupported');
                }
            }
            this.store.tx(() => {
                if (annotationDraftId) {
                    const pin = this.pin(project.id, annotationDraftId, pinId!, actor);
                    if (!pin?.active || pin.image_id) throw conflict('This capture pin is unavailable');
                    record.annotationDraftId = this.requireDraft(project.id, annotationDraftId, actor);
                    const used = this.store.db
                        .query(`SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes,
                            COALESCE(SUM(CASE WHEN annotation_retained = 0 THEN 1 ELSE 0 END), 0) AS active_n,
                            COALESCE(SUM(CASE WHEN annotation_retained = 0 THEN size ELSE 0 END), 0) AS active_bytes
                            FROM attachments WHERE project_id = ? AND annotation_draft_id = ? AND chat_id IS NULL`)
                        .get(project.id, record.annotationDraftId) as {
                        n: number;
                        bytes: number;
                        active_n: number;
                        active_bytes: number;
                    };
                    if (used.n >= 256 || used.bytes + size > 100 * 1024 * 1024)
                        throw invalid(
                            'The comment draft image storage is full; remove unused comments or delete the chat'
                        );
                    if (
                        used.active_n >= MAX_BROWSER_COMMENTS ||
                        used.active_bytes + size > MAX_BROWSER_COMMENT_IMAGE_TOTAL_BYTES
                    )
                        throw invalid('The comment draft has reached its image limit');
                }
                if (task && countTaskAttachments(this.store.db, task.taskId) >= MAX_TASK_ATTACHMENTS)
                    throw tooManyTaskFiles();
                insertAttachment(this.store.db, record);
                if (task)
                    this.store.emit(project.id, {
                        type: 'task.attachment.upserted',
                        attachment: toTaskAttachment(record),
                    });
                if (annotationDraftId)
                    this.store.db
                        .query(
                            'UPDATE annotation_capture_pins SET image_id = ?, touched_at = ? WHERE project_id = ? AND pin_id = ?'
                        )
                        .run(id, Date.now(), project.id, pinId!);
            });

            return toAttachment(record);
        } catch (error) {
            this.removeFolder(id);
            throw error;
        } finally {
            this.uploading.delete(id);
        }
    }

    /** A file of the project and where its bytes are; `not_found` for an unknown id, for another project's file and for one whose bytes are gone. */
    read(
        projectId: string,
        attachmentId: string,
        actor: ActorContext = LOCAL_OWNER_ACTOR
    ): { record: AttachmentRecord; path: string } {
        const record = this.require(projectId, attachmentId);
        if (record.annotationDraftId || !this.canAccessAttachment(record, actor)) {
            throw notFound('Attachment', attachmentId);
        }
        const path = this.pathOf(record);

        if (!existsSync(path)) {
            throw notFound('The file of attachment', attachmentId);
        }

        return { record, path };
    }

    /** Removes a file that no message has claimed. */
    remove(projectId: string, attachmentId: string, actor: ActorContext = LOCAL_OWNER_ACTOR): void {
        this.store.tx(() => {
            const record = this.require(projectId, attachmentId);

            if (record.annotationDraftId || !isOwnerVisible(this.recordOwner(record), actor)) {
                throw notFound('Attachment', attachmentId);
            }

            if (record.chatId) {
                throw conflict('This file was sent with a message and stays with it');
            }

            if (record.taskId) {
                throw conflict('This file belongs to a task: remove it from the task');
            }

            deleteAttachment(this.store.db, attachmentId);
            this.store.afterCommit(() => this.removeFolder(attachmentId));
        });
    }

    /**
     * The files a message to a chat of this project may carry, in the order given. The same checks whether the chat is new or not:
     * at most `MAX_ATTACHMENTS_PER_MESSAGE`, each listed once, each uploaded to this project and not sent yet, and the total size
     * within `MAX_ATTACHMENTS_BYTES_PER_MESSAGE`. A file already sent is refused, unless its id is in `reusable`: the files of messages that an edit is
     * about to drop, which the edited message may carry on (the caller gives them back with `release` before it claims them for real).
     */
    claim(
        projectId: string,
        ids: readonly string[],
        reusable: ReadonlySet<string> = new Set(),
        actor: ActorContext = LOCAL_OWNER_ACTOR
    ): AttachmentRecord[] {
        if (ids.length > MAX_ATTACHMENTS_PER_MESSAGE) {
            throw invalid(`A message may carry at most ${MAX_ATTACHMENTS_PER_MESSAGE} files`);
        }

        if (new Set(ids).size !== ids.length) {
            throw invalid('A file is listed more than once');
        }

        const records = ids.map(id => {
            const record = getAttachment(this.store.db, id);

            if (record?.projectId !== projectId || !isOwnerVisible(this.recordOwner(record), actor)) {
                throw notFound('Attachment', id);
            }

            if (record.annotationDraftId) throw notFound('Attachment', id);

            if (record.chatId && !reusable.has(id)) {
                throw conflict(`Attachment ${id} was sent with another message already`);
            }

            if (record.taskId && !record.chatId && !reusable.has(id)) {
                throw conflict(`Attachment ${id} belongs to a task`);
            }

            return record;
        });

        if (records.reduce((total, record) => total + record.size, 0) > MAX_ATTACHMENTS_BYTES_PER_MESSAGE) {
            throw invalid(`A message may carry at most ${formatSize(MAX_ATTACHMENTS_BYTES_PER_MESSAGE)} of files`);
        }

        return records;
    }

    /** Marks claimed files as sent with this chat and run. Call it in the transaction that adds the message. */
    markSent(records: readonly AttachmentRecord[], chatId: string, runId: string): void {
        if (
            markAttachmentsSent(
                this.store.db,
                records.map(record => record.id),
                chatId,
                runId
            ) !== records.length
        ) {
            throw conflict('A file was sent with another message already');
        }
    }

    /**
     * Gives the files of a message that will not be sent back to the project, unsent: a message box takes them again (the person edits a queued message).
     * They count as uploaded now, so the sweep of unsent files gives the person as long as for any upload. Call it in the transaction that drops the message.
     */
    release(ids: readonly string[]): void {
        markAttachmentsUnsent(this.store.db, [...ids], Date.now());
    }

    /** Drops the files of a message that will not be sent (a queued message the person removed): the rows now, the folders once the transaction commits. */
    discard(ids: readonly string[]): void {
        ids.forEach(id => deleteAttachment(this.store.db, id));
        this.store.afterCommit(() => ids.forEach(id => this.removeFolder(id)));
    }

    /**
     * The files among `ids` that were sent in this chat, as the records of their rows: what an edit may drop with its messages, or let the edited message
     * keep. An id with no row, or sent in another chat, is not one of them.
     */
    sentIn(chatId: string, ids: Iterable<string>): AttachmentRecord[] {
        return [...new Set(ids)].flatMap(id => {
            const record = getAttachment(this.store.db, id);

            return record?.chatId === chatId ? [record] : [];
        });
    }

    /**
     * Gives a chat its own copy of files sent in another chat of the project (the messages a fork inherits): each file gets a new id, its own bytes and a
     * row sent with `chatId` and `runId`, so deleting the source takes none of the fork's files, and the other way round. Returns the copy of each file by
     * the id it had, and `undo`, which removes the folders again when the transaction the caller is in fails after this (the rows go with the rollback).
     * A file that cannot be copied (the source's row or bytes are gone, or the disk refuses) is left out of `copies`: it was no better in the source, and
     * the message keeps naming the file it had. Call it in the transaction that makes the chat.
     */
    copyInto(
        files: readonly Attachment[],
        target: { projectId: string; chatId: string; runId: string }
    ): { copies: Map<string, Attachment>; undo: () => void } {
        const copies = new Map<string, Attachment>();
        const folders: string[] = [];
        const now = Date.now();

        for (const file of files) {
            const record = getAttachment(this.store.db, file.id);

            if (copies.has(file.id) || record?.projectId !== target.projectId || !existsSync(this.pathOf(record))) {
                continue;
            }

            const id = newId('att');
            const folder = join(this.root, id);

            try {
                mkdirSync(folder, { recursive: true, mode: 0o700 });
                folders.push(id);
                // A copy-on-write clone where the disk has them, a plain copy where it does not.
                copyFileSync(this.pathOf(record), join(folder, record.name), constants.COPYFILE_FICLONE);
                const { taskId: _taskId, taskCreatedBy: _taskCreatedBy, ...source } = record;
                // The fork's copy is the chat's alone: the task keeps the original.
                insertAttachment(this.store.db, {
                    ...source,
                    id,
                    chatId: target.chatId,
                    runId: target.runId,
                    ...(record.annotationDraftId && { annotationDraftId: target.chatId }),
                    createdAt: now,
                });
                copies.set(file.id, { ...toAttachment(record), id });
            } catch (error) {
                console.warn(`[clowdy] copying attachment ${file.id} into a fork failed:`, error);
                this.removeFolder(id);
            }
        }

        return { copies, undo: () => folders.forEach(id => this.removeFolder(id)) };
    }

    /** Drops the files sent in a chat: the rows now, the folders once the transaction commits. Call it in the transaction that deletes the chat. */
    removeOfChat(chatId: string): void {
        const ids = deleteAttachmentsOfChat(this.store.db, chatId);
        this.store.db.query('DELETE FROM annotation_draft_state WHERE draft_id = ?').run(chatId);
        this.store.db
            .query(
                'DELETE FROM annotation_capture_pins WHERE draft_id = ? OR draft_id IN (SELECT draft_id FROM annotation_draft_bindings WHERE chat_id = ?)'
            )
            .run(chatId, chatId);

        this.store.afterCommit(() => ids.forEach(id => this.removeFolder(id)));
    }

    /** The file the task holds and where its bytes are; `not_found` for a file of another task and for one whose bytes are gone. */
    readOfTask(taskId: string, attachmentId: string): { record: AttachmentRecord; path: string } {
        const record = getAttachment(this.store.db, attachmentId);

        if (!record || record.taskId !== taskId) {
            throw notFound('Attachment', attachmentId);
        }

        const path = this.pathOf(record);

        if (!existsSync(path)) {
            throw notFound('The file of attachment', attachmentId);
        }

        return { record, path };
    }

    /** The files the task holds, oldest first. */
    listOfTask(taskId: string): AttachmentRecord[] {
        return listTaskAttachments(this.store.db, taskId);
    }

    /**
     * Puts a file of the project on the task and returns the task's row. An unsent upload or a chat's file is linked: the bytes stay where they are, and a
     * chat's file is then held by both. A file another task holds is copied, because one row holds one task. A file the task holds already comes back as
     * it is. Call it in a transaction; the caller announces the change.
     */
    linkToTask(
        projectId: string,
        taskId: string,
        attachmentId: string,
        createdBy: Actor,
        now = Date.now()
    ): AttachmentRecord {
        const record = this.require(projectId, attachmentId);

        if (record.annotationDraftId) {
            throw conflict('A browser comment image cannot go to a task');
        }

        if (!existsSync(this.pathOf(record))) {
            throw notFound('The file of attachment', attachmentId);
        }

        if (record.taskId === taskId) {
            return record;
        }

        if (countTaskAttachments(this.store.db, taskId) >= MAX_TASK_ATTACHMENTS) {
            throw tooManyTaskFiles();
        }

        if (!record.taskId) {
            setAttachmentTask(this.store.db, record.id, taskId, now, createdBy);

            return { ...record, taskId, taskCreatedBy: createdBy, createdAt: now };
        }

        const id = newId('att');
        const folder = join(this.root, id);

        this.store.afterRollback(() => this.removeFolder(id));

        try {
            mkdirSync(folder, { recursive: true, mode: 0o700 });
            copyFileSync(this.pathOf(record), join(folder, record.name), constants.COPYFILE_FICLONE);
        } catch (error) {
            this.removeFolder(id);
            throw error;
        }

        const { chatId: _chatId, runId: _runId, ...source } = record;
        const copy: AttachmentRecord = { ...source, id, taskId, taskCreatedBy: createdBy, createdAt: now };

        insertAttachment(this.store.db, copy);

        return copy;
    }

    /**
     * Takes the file off the task. A file no chat holds becomes an unsent upload again, stamped now, so it is kept a day (an undo links it back) and then
     * swept; a chat's file only loses the task. `not_found` for a file the task does not hold. Call it in a transaction.
     */
    unlinkFromTask(taskId: string, attachmentId: string, now = Date.now()): AttachmentRecord {
        const record = getAttachment(this.store.db, attachmentId);

        if (!record || record.taskId !== taskId) {
            throw notFound('Attachment', attachmentId);
        }

        setAttachmentTask(this.store.db, record.id, null, record.chatId ? undefined : now);

        return record;
    }

    /**
     * Lets go of the files of a task that is being deleted: a file no chat holds goes, the row now and the folder once the transaction commits; a chat's
     * file stays with its chat. Call it in the transaction that deletes the task.
     */
    removeOfTask(taskId: string): void {
        const records = listTaskAttachments(this.store.db, taskId);
        const removed = records.filter(record => !record.chatId).map(record => record.id);

        records.filter(record => record.chatId).forEach(record => setAttachmentTask(this.store.db, record.id, null));
        removed.forEach(id => deleteAttachment(this.store.db, id));
        this.store.afterCommit(() => removed.forEach(id => this.removeFolder(id)));
    }

    /** Drops every file of a project, unsent ones too: the rows now, the folders once the transaction commits. Call it in the transaction that deletes the project. */
    removeOfProject(projectId: string): void {
        const ids = deleteAttachmentsOfProject(this.store.db, projectId);

        this.store.afterCommit(() => ids.forEach(id => this.removeFolder(id)));
    }

    private expireAnnotationPin(projectId: string, draftId: string, pinId: string, imageId: string | null): void {
        const actor = this.draftSweepActor(projectId, draftId);
        this.store.tx(() => {
            this.releaseAnnotationPin(projectId, draftId, pinId, false, actor);
            if (
                imageId &&
                !this.annotationDraftState(projectId, draftId, actor).annotations.some(
                    item => item.screenshotId === imageId
                )
            ) {
                const record = getAttachment(this.store.db, imageId);
                if (record && !record.chatId) this.removeAnnotation(projectId, draftId, imageId, actor);
            }
        });
    }

    /**
     * Removes files uploaded before `now - STALE_AFTER_MS` that no message claimed, and folders no row knows (a crash between the
     * folder and the row, a row removed by hand). Runs at start and before every upload; best effort.
     */
    sweep(now = Date.now()): void {
        try {
            const abandoned = this.store.db
                .query(
                    'SELECT project_id, draft_id, pin_id, image_id FROM annotation_capture_pins WHERE active = 1 AND touched_at < ?'
                )
                .all(now - STALE_AFTER_MS) as {
                project_id: string;
                draft_id: string;
                pin_id: string;
                image_id: string | null;
            }[];
            for (const pin of abandoned) {
                if (this.annotationUploads.has(this.pinKey(pin.project_id, pin.pin_id))) continue;
                try {
                    this.expireAnnotationPin(pin.project_id, pin.draft_id, pin.pin_id, pin.image_id);
                } catch {
                    this.store.db
                        .query('UPDATE annotation_capture_pins SET active = 0 WHERE project_id = ? AND pin_id = ?')
                        .run(pin.project_id, pin.pin_id);
                }
            }
            const stale = unsentAttachmentIdsBefore(this.store.db, now - STALE_AFTER_MS);

            if (stale.length > 0) {
                this.store.tx(() => {
                    const confirmed = unsentAttachmentIdsBefore(this.store.db, now - STALE_AFTER_MS);
                    confirmed.forEach(id => deleteAttachment(this.store.db, id));
                    this.store.afterCommit(() => confirmed.forEach(id => this.removeFolder(id)));
                });
            }

            const known = allAttachmentIds(this.store.db);

            for (const entry of existsSync(this.root) ? readdirSync(this.root) : []) {
                if (!known.has(entry) && !this.uploading.has(entry)) {
                    this.removeFolder(entry);
                }
            }
        } catch (error) {
            console.warn('[clowdy] sweeping attachments failed:', error);
        }
    }

    private require(projectId: string, attachmentId: string): AttachmentRecord {
        const record = getAttachment(this.store.db, attachmentId);

        if (record?.projectId !== projectId) {
            throw notFound('Attachment', attachmentId);
        }

        return record;
    }

    private removeFolder(id: string): void {
        try {
            rmSync(join(this.root, id), { recursive: true, force: true });
        } catch (error) {
            console.warn(`[clowdy] removing the folder of attachment ${id} failed:`, error);
        }
    }
}
