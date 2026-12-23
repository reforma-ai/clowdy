import { formatFileSize } from '@clowdy/lib';
import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_BYTES_PER_MESSAGE, MAX_ATTACHMENTS_PER_MESSAGE } from '@clowdy/protocol';
import { useSyncExternalStore } from 'react';

import { isPicture } from '../../shared/pictures';
import { browserStorage, readStored } from '../../stores/storage';
import { saveDraftStorage } from './draftStorage';
import { notifyComposerDraftChanged, registerComposerDraftBridge, sameSyncedDraftFiles } from './draftSync';
import { existingChatKey, existingState, updateExisting } from './existingChatJournal';
import { readNewChatFiles, writeNewChatFiles } from './newChatFileStore';

import type { LightboxImage } from '@clowdy/components/Lightbox';
import type { Attachment } from '@clowdy/protocol';

/** One file in the message box: picked, uploading, or uploaded and waiting for the message. */
export interface DraftFile {
    /** Tells the tile apart; the daemon's id only exists once the upload is done. */
    key: string;
    name: string;
    mediaType: string;
    size: number;
    /** A `blob:` URL of an image, for as long as the composer holds the file. */
    preview?: string;
    status: 'uploading' | 'ready' | 'error';
    /** Why the upload failed. */
    error?: string;
    /** The daemon's record, once the file is uploaded. */
    attachment?: Attachment;
    /** The file belongs to a message that was sent already (an edit started from it): taking it off the box or letting go of it must never delete the daemon's copy. */
    sent?: true;
    /** Kept so a failed upload can be tried again. */
    source?: File;
}

/**
 * The files of each message box (one per chat, and one per project for the new-chat page, since a file belongs to the project it
 * was uploaded to), kept apart from the component: an upload ends after the person went to another chat.
 */
const drafts = new Map<string, readonly DraftFile[]>();
const listeners = new Set<() => void>();
const NONE: readonly DraftFile[] = [];
let revision = 0;

const changed = () => {
    revision++;
    listeners.forEach(listener => listener());
};

export function subscribeDraftFiles(listener: () => void): () => void {
    listeners.add(listener);

    return () => void listeners.delete(listener);
}

export function filesOf(key: string): readonly DraftFile[] {
    const cached = drafts.get(key);
    if (cached) return cached;
    if (key.startsWith('edit:')) return NONE;
    const stored = existingChatKey(key)
        ? existingState(key).files
        : (readNewChatFiles(key) ?? readStored(browserStorage(), `clowdy:composer-files:${key}`));
    if (!Array.isArray(stored)) return NONE;
    const files: DraftFile[] = stored.flatMap(value => {
        if (
            !value ||
            typeof value !== 'object' ||
            typeof value.key !== 'string' ||
            typeof value.name !== 'string' ||
            typeof value.mediaType !== 'string' ||
            typeof value.size !== 'number'
        )
            return [];
        const attachment = value.attachment;
        const ready =
            attachment &&
            typeof attachment.id === 'string' &&
            typeof attachment.name === 'string' &&
            typeof attachment.mediaType === 'string' &&
            typeof attachment.size === 'number';
        return [
            {
                key: value.key,
                name: value.name,
                mediaType: value.mediaType,
                size: value.size,
                status: ready ? ('ready' as const) : ('error' as const),
                ...(ready ? { attachment } : { error: 'Upload interrupted; remove and attach the file again' }),
            },
        ];
    });
    if (files.length) drafts.set(key, files);
    return files.length ? files : NONE;
}

export function setFiles(key: string, files: readonly DraftFile[]): boolean {
    const previous = drafts.get(key) ?? (existingChatKey(key) ? existingState(key).files : NONE);
    drafts.set(key, files.length ? files : NONE);

    let saved = true;
    if (existingChatKey(key)) {
        saved = updateExisting(key, { files });
        if (!sameSyncedDraftFiles(previous, files)) {
            notifyComposerDraftChanged(key, { immediate: true });
        }
    } else if (!key.startsWith('edit:') && !key.startsWith('question:')) {
        const storage = browserStorage();
        const storageKey = `clowdy:composer-files:${key}`;
        saved =
            writeNewChatFiles(key, files) ??
            saveDraftStorage(
                storage,
                storageKey,
                files.map(({ key, name, mediaType, size, attachment }) => ({ key, name, mediaType, size, attachment }))
            );
    }

    changed();
    return saved;
}

export function syncFiles(key: string, files: readonly DraftFile[]): void {
    drafts.set(key, files.length ? files : NONE);
    changed();
}

registerComposerDraftBridge({ syncFiles });

/** Changes one file, if it is still there. */
export function patchFile(key: string, fileKey: string, patch: Partial<DraftFile>): boolean {
    const files = filesOf(key);

    if (!files.some(file => file.key === fileKey)) return false;

    setFiles(
        key,
        files.map(file => (file.key === fileKey ? { ...file, ...patch } : file))
    );

    return true;
}

/** Hands the files over for sending, and leaves the box without them. */
export function takeFiles(key: string): readonly DraftFile[] {
    const files = filesOf(key);

    setFiles(key, NONE);

    return files;
}

/** Puts files back in front of what was added meanwhile, when their message did not go. */
export function restoreFiles(key: string, files: readonly DraftFile[]): void {
    setFiles(key, [...files, ...filesOf(key)]);
}

/** Lets go of what the composer held for a file that is not shown any more. */
export function releaseFiles(files: readonly DraftFile[]): void {
    for (const file of files) {
        if (file.preview) URL.revokeObjectURL(file.preview);
    }
}

export function useDraftFiles(key: string): readonly DraftFile[] {
    return useSyncExternalStore(subscribeDraftFiles, () => filesOf(key));
}

export function useDraftFilesRevision() {
    return useSyncExternalStore(subscribeDraftFiles, () => revision);
}

export function draftFileOf(file: File): DraftFile {
    const mediaType = file.type || 'application/octet-stream';

    return {
        key: crypto.randomUUID(),
        name: file.name,
        mediaType,
        size: file.size,
        preview: isPicture(mediaType) ? URL.createObjectURL(file) : undefined,
        status: 'uploading',
        source: file,
    };
}

/** Gallery entries for ready, previewable image attachments in a draft list. */
export function draftImageGallery(files: readonly DraftFile[]): LightboxImage[] {
    return files.flatMap(file =>
        file.preview && file.status === 'ready' && isPicture(file.mediaType)
            ? [{ src: file.preview, alt: file.name }]
            : []
    );
}

const sameFile = (draft: Pick<DraftFile, 'name' | 'size'>, file: File) =>
    draft.name === file.name && draft.size === file.size;

/** Which of the files may join those in the box, and why the others may not (one line each, for the person). */
export function admitFiles(
    held: readonly Pick<DraftFile, 'name' | 'size'>[],
    incoming: readonly File[]
): { accepted: File[]; refusals: string[] } {
    const accepted: File[] = [];
    const refusals: string[] = [];
    let count = held.length;
    let bytes = held.reduce((sum, file) => sum + file.size, 0);

    for (const file of incoming) {
        if (
            held.some(draft => sameFile(draft, file)) ||
            accepted.some(other => other.name === file.name && other.size === file.size)
        )
            continue;

        if (file.size > MAX_ATTACHMENT_BYTES) {
            refusals.push(
                `${file.name} is over the ${formatFileSize(MAX_ATTACHMENT_BYTES, { round: 'up' })} limit of one file.`
            );
        } else if (count >= MAX_ATTACHMENTS_PER_MESSAGE) {
            refusals.push(`${file.name} was left out: a message takes ${MAX_ATTACHMENTS_PER_MESSAGE} files at most.`);
        } else if (bytes + file.size > MAX_ATTACHMENTS_BYTES_PER_MESSAGE) {
            refusals.push(
                `${file.name} was left out: a message takes ${formatFileSize(MAX_ATTACHMENTS_BYTES_PER_MESSAGE, { round: 'up' })} of files at most.`
            );
        } else {
            accepted.push(file);
            count += 1;
            bytes += file.size;
        }
    }

    return { accepted, refusals };
}
