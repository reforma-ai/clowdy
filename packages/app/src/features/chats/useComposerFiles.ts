import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { useCallback, useEffect, useRef, useState } from 'react';

import { TransportError } from '../../daemon/transport';
import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { isPicture } from '../../shared/pictures';
import { requestPreview } from '../../stream/previewRequests';
import {
    admitFiles,
    type DraftFile,
    draftFileOf,
    filesOf,
    patchFile,
    releaseFiles,
    setFiles,
    useDraftFiles,
} from './composerFiles';

import type { Attachment, ProjectId } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';

/** What a tile says of a file the daemon no longer has. */
export const MISSING_FILE = 'The file is no longer on the server';
const MISSING_ACTION = 'Remove it from the message or attach it again';

/** Uploads one already-admitted draft file to the daemon and patches its entry in `composerFiles`. */
export async function uploadDraftFile(
    key: string,
    fileKey: string,
    source: File,
    projectId: ProjectId | undefined,
    transport: Transport
) {
    if (!projectId) return;

    try {
        const attachment = await transport.uploadAttachment(projectId, source);

        // Taken off while it was going up: nobody will send it, so the daemon need not keep it.
        if (!patchFile(key, fileKey, { status: 'ready', error: undefined, attachment }))
            void transport.deleteAttachment(projectId, attachment.id).catch(() => undefined);
    } catch (error) {
        const reason = error instanceof Error ? error.message : 'The file could not be uploaded';

        if (patchFile(key, fileKey, { status: 'error', error: reason }))
            toast.error({
                title: m.desktop_conversation_name_was_not_uploaded({ name: source.name }),
                message: reason,
            });
    }
}

/** Admits incoming files into `targetKey` and starts uploading them through `transport`. */
export function addDraftFiles(
    targetKey: string,
    incoming: readonly File[],
    projectId: ProjectId | undefined,
    transport: Transport,
    setHasFiles?: (value: boolean) => void
) {
    const { accepted, refusals } = admitFiles(filesOf(targetKey), incoming);

    for (const message of refusals) toast.warning({ title: m.desktop_conversation_file_not_attached(), message });

    const added = accepted.map(draftFileOf);

    if (added.length === 0) return;

    const saved = setFiles(targetKey, [...filesOf(targetKey), ...added]);
    setHasFiles?.(true);
    if (!saved) {
        for (const file of added)
            patchFile(targetKey, file.key, { status: 'error', error: 'Could not save the attachment' });
        return;
    }
    for (const file of added) void uploadDraftFile(targetKey, file.key, file.source!, projectId, transport);
    return { key: targetKey, files: added };
}

export interface TransferDraftFilesOptions {
    key: string;
    targetDeviceName: string;
    sourceProjectId?: ProjectId;
    sourceTransport?: Transport;
    targetProjectId?: ProjectId;
    targetTransport: Transport;
    fallbackAttachments?: readonly Attachment[];
    setHasFiles?: (value: boolean) => void;
    isStillTarget?: () => boolean;
}

interface PendingTransferSource {
    promise: Promise<File>;
    originProjectId?: ProjectId;
    originTransport?: Transport;
    originAttachment?: Attachment;
    originSent?: boolean;
}

const pendingTransferSources = new Map<string, PendingTransferSource>();

/**
 * Moves a new-chat draft's attached files onto a newly selected device by re-uploading local `File`
 * bytes or fetching bytes from the previous daemon. Files that cannot be transferred are removed from the draft.
 */
export async function transferDraftFiles({
    key,
    targetDeviceName,
    sourceProjectId,
    sourceTransport,
    targetProjectId,
    targetTransport,
    fallbackAttachments,
    setHasFiles,
    isStillTarget,
}: TransferDraftFilesOptions): Promise<void> {
    const existing = filesOf(key);
    const current =
        existing.length > 0
            ? existing
            : (fallbackAttachments ?? []).map(
                  (attachment): DraftFile => ({
                      key: attachment.id,
                      name: attachment.name,
                      mediaType: attachment.mediaType,
                      size: attachment.size,
                      status: 'ready',
                      attachment,
                  })
              );
    if (current.length === 0) return;

    const transfers = current.map(file => {
        const nextKey = crypto.randomUUID();
        const inherited = pendingTransferSources.get(file.key);
        if (inherited) pendingTransferSources.delete(file.key);

        const sourceMeta: PendingTransferSource = inherited ?? {
            promise: file.source
                ? Promise.resolve(file.source)
                : file.attachment && sourceProjectId && sourceTransport
                  ? sourceTransport
                        .getAttachment(sourceProjectId, file.attachment.id)
                        .then(blob => new File([blob], file.name, { type: file.mediaType }))
                  : Promise.reject(new Error('Missing file source')),
            originProjectId: sourceProjectId,
            originTransport: sourceTransport,
            originAttachment: file.attachment,
            originSent: file.sent,
        };
        // Avoid unhandled rejection logs when a rapid device switch supersedes an already-failing fetch.
        void sourceMeta.promise.catch(() => undefined);
        pendingTransferSources.set(nextKey, sourceMeta);

        return {
            previous: file,
            sourceMeta,
            next: {
                ...file,
                key: nextKey,
                status: 'uploading' as const,
                error: undefined,
                attachment: undefined,
            } satisfies DraftFile,
        };
    });

    setFiles(
        key,
        transfers.map(item => item.next)
    );
    setHasFiles?.(true);

    const cleanupOrigin = (sourceMeta: PendingTransferSource) => {
        if (
            sourceMeta.originAttachment &&
            !sourceMeta.originSent &&
            sourceMeta.originProjectId &&
            sourceMeta.originTransport
        ) {
            void sourceMeta.originTransport
                .deleteAttachment(sourceMeta.originProjectId, sourceMeta.originAttachment.id)
                .catch(() => undefined);
        }
    };

    await Promise.all(
        transfers.map(async ({ previous, sourceMeta, next }) => {
            try {
                const sourceFile = await sourceMeta.promise;

                if (isStillTarget && !isStillTarget()) return;
                if (!filesOf(key).some(item => item.key === next.key)) {
                    if (pendingTransferSources.get(next.key) === sourceMeta) cleanupOrigin(sourceMeta);
                    return;
                }
                if (!targetProjectId) throw new Error('Missing target project');

                const uploaded = await targetTransport.uploadAttachment(targetProjectId, sourceFile);
                if (isStillTarget && !isStillTarget()) {
                    void targetTransport.deleteAttachment(targetProjectId, uploaded.id).catch(() => undefined);
                    return;
                }

                const patched = patchFile(key, next.key, {
                    status: 'ready',
                    error: undefined,
                    attachment: uploaded,
                    source: sourceFile,
                });
                if (!patched) {
                    void targetTransport.deleteAttachment(targetProjectId, uploaded.id).catch(() => undefined);
                    if (pendingTransferSources.get(next.key) === sourceMeta) cleanupOrigin(sourceMeta);
                    return;
                }

                cleanupOrigin(sourceMeta);
            } catch {
                if (isStillTarget && !isStillTarget()) return;
                if (!filesOf(key).some(item => item.key === next.key)) {
                    if (pendingTransferSources.get(next.key) === sourceMeta) cleanupOrigin(sourceMeta);
                    return;
                }
                const remaining = filesOf(key).filter(item => item.key !== next.key);
                setFiles(key, remaining);
                setHasFiles?.(remaining.length > 0);
                releaseFiles([next]);
                cleanupOrigin(sourceMeta);
                toast.warning({
                    message: m.desktop_conversation_file_dropped_on_device_switch({
                        name: previous.name,
                        device: targetDeviceName,
                    }),
                });
            } finally {
                pendingTransferSources.delete(next.key);
            }
        })
    );
}

/**
 * The files of one message box: picking, uploading at once, trying again, taking one off. The uploads outlive the component
 * (the person may go to another chat meanwhile), so they write to the stored draft, not to state.
 */
export function useComposerFiles(
    key: string,
    projectId: ProjectId | undefined,
    setHasFiles?: (value: boolean) => void,
    resolveKey?: () => string
) {
    const transport = usePlaceTransport();
    const files = useDraftFiles(key);
    const checked = useRef(new Set<string>());
    const [previewFailures, setPreviewFailures] = useState<ReadonlySet<string>>(new Set());

    // A file the daemon no longer has stays as a failed tile: the person retries it from its source when the box still holds one, or removes it.
    const markMissing = (file: (typeof files)[number]) => {
        const current = filesOf(key).find(item => item.key === file.key);
        if (!current || current.attachment?.id !== file.attachment?.id) return false;
        return patchFile(key, file.key, { status: 'error', error: MISSING_FILE, attachment: undefined });
    };

    useEffect(() => {
        let gone = false;
        const pending = new Map<string, () => void>();
        for (const file of files) {
            if (!projectId) continue;
            if (!file.attachment || file.source || file.preview || file.status !== 'ready') continue;
            const checkKey = `${key}:${file.key}`;
            if (checked.current.has(checkKey)) continue;
            checked.current.add(checkKey);
            const request = requestPreview(transport, `attachment:${file.attachment.id}`, signal =>
                transport.getAttachment(projectId, file.attachment!.id, signal)
            );
            pending.set(checkKey, request.cancel);
            void request.promise
                .then(blob => {
                    pending.delete(checkKey);
                    if (gone) return;
                    if (!isPicture(file.mediaType)) return;
                    const preview = URL.createObjectURL(blob);
                    if (!patchFile(key, file.key, { preview })) URL.revokeObjectURL(preview);
                })
                .catch(error => {
                    pending.delete(checkKey);
                    if (gone) return;
                    setPreviewFailures(current => new Set(current).add(checkKey));
                    if (error instanceof TransportError && error.status === 404) {
                        if (markMissing(file))
                            toast.error({
                                title: m.desktop_conversation_name_is_no_longer_available({ name: file.name }),
                                message: MISSING_ACTION,
                            });
                    } else {
                        toast.error({
                            message: m.desktop_conversation_could_not_check_name_try_again_when_the_connection_returns({
                                name: file.name,
                            }),
                        });
                    }
                });
        }
        return () => {
            gone = true;
            for (const [checkKey, cancel] of pending) {
                cancel();
                checked.current.delete(checkKey);
            }
        };
    }, [files, key, projectId, transport]);

    const upload = useCallback(
        (fileKey: string, source: File, targetKey = key) =>
            uploadDraftFile(targetKey, fileKey, source, projectId, transport),
        [transport, projectId, key]
    );

    const add = useCallback(
        (incoming: readonly File[]) =>
            addDraftFiles(resolveKey?.() ?? key, incoming, projectId, transport, setHasFiles),
        [key, projectId, transport, setHasFiles, resolveKey]
    );

    const remove = useCallback(
        (fileKey: string) => {
            const gone = filesOf(key).find(file => file.key === fileKey);

            if (!gone) return;

            const saved = setFiles(
                key,
                filesOf(key).filter(file => file.key !== fileKey)
            );
            setHasFiles?.(filesOf(key).length > 0);
            releaseFiles([gone]);

            // A file of a message that was sent stays with that message, which is still there until an edit goes through.
            if (saved && gone.attachment && !gone.sent && projectId)
                void transport.deleteAttachment(projectId, gone.attachment.id).catch(() => undefined);
        },
        [key, projectId, transport, setHasFiles]
    );

    const retry = useCallback(
        (fileKey: string) => {
            const file = filesOf(key).find(candidate => candidate.key === fileKey);

            if (!file?.source) return;

            const next = filesOf(key).map(candidate =>
                candidate.key === fileKey
                    ? { ...candidate, status: 'uploading' as const, error: undefined, attachment: undefined }
                    : candidate
            );
            if (!setFiles(key, next)) {
                patchFile(key, fileKey, { status: 'error', error: 'Could not save the attachment' });
                return;
            }
            void upload(fileKey, file.source);
        },
        [key, upload]
    );

    /**
     * Asks the daemon whether it still has each file the message names, just before sending. A file it no longer has becomes a failed tile
     * (see `markMissing`) and the message stays; a check that could not run keeps everything as it is and says so.
     */
    const validate = useCallback(
        async (held: readonly DraftFile[]) => {
            if (!projectId && held.length) {
                toast.error({
                    message: m.desktop_couldn_t_check_the_files_without_a_project_select_a_project_and_try_again(),
                });
                return false;
            }
            if (!projectId) return true;
            let valid = true;
            for (const file of held) {
                if (!file.attachment) {
                    toast.error({
                        message: m.desktop_conversation_could_not_check_name_remove_it_and_attach_it_again({
                            name: file.name,
                        }),
                    });
                    return false;
                }
                try {
                    await transport.getAttachment(projectId, file.attachment.id);
                } catch (error) {
                    if (!(error instanceof TransportError && error.status === 404)) {
                        toast.error({
                            message: m.desktop_conversation_could_not_check_name_try_again_when_the_connection_returns({
                                name: file.name,
                            }),
                        });
                        return false;
                    }
                    valid = false;
                    if (markMissing(file))
                        toast.error({
                            title: m.desktop_conversation_name_is_no_longer_available({ name: file.name }),
                            message: MISSING_ACTION,
                        });
                }
            }
            return valid;
        },
        [key, projectId, transport]
    );

    return {
        files,
        add,
        remove,
        retry,
        validate,
        previewLoading: (file: (typeof files)[number]) =>
            Boolean(
                file.status === 'ready' &&
                    file.attachment &&
                    !file.source &&
                    !file.preview &&
                    isPicture(file.mediaType) &&
                    projectId &&
                    !previewFailures.has(`${key}:${file.key}`)
            ),
        /** Something is still going up: the message waits for it. */
        uploading: files.some(file => file.status === 'uploading'),
        /** Something did not go up: the person takes it off or tries again before sending. */
        failed: files.some(file => file.status === 'error'),
        /** Something failed that cannot be tried again from here (the daemon lost it, or its upload was interrupted before a restart): it can only be removed. */
        unrecoverable: files.some(file => file.status === 'error' && !file.source),
    };
}
