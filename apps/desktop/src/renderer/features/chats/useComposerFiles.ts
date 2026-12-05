import { toast } from '@clowdy/components/Toast';
import { useCallback, useEffect, useRef, useState } from 'react';

import { TransportError } from '../../daemon/transport';
import { isPicture } from '../../shared/pictures';
import { useRootStore } from '../../stores';
import { requestPreview } from '../../stream/previewRequests';
import { admitFiles, draftFileOf, filesOf, patchFile, releaseFiles, setFiles, useDraftFiles } from './composerFiles';

import type { ProjectId } from '@clowdy/protocol';

/**
 * The files of one message box: picking, uploading at once, trying again, taking one off. The uploads outlive the component
 * (the person may go to another chat meanwhile), so they write to the stored draft, not to state.
 */
export function useComposerFiles(
    key: string,
    projectId: ProjectId | undefined,
    setHasFiles?: (value: boolean) => void,
    resolveKey?: () => string,
    onDiscard?: (fileKey: string) => void
) {
    const { transport } = useRootStore();
    const files = useDraftFiles(key);
    const checked = useRef(new Set<string>());
    const [previewFailures, setPreviewFailures] = useState<ReadonlySet<string>>(new Set());

    const discard = (file: (typeof files)[number]) => {
        const current = filesOf(key).find(item => item.key === file.key);
        if (!current || current.attachment?.id !== file.attachment?.id) return;
        setFiles(
            key,
            filesOf(key).filter(item => item.key !== file.key)
        );
        setHasFiles?.(filesOf(key).length > 0);
        releaseFiles([current]);
        onDiscard?.(file.key);
    };

    useEffect(() => {
        let gone = false;
        const pending = new Map<string, () => void>();
        for (const file of files) {
            if (file.status === 'error' && !file.source) {
                discard(file);
                continue;
            }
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
                        discard(file);
                    } else {
                        toast.error({ message: `Could not check ${file.name}; try again when the connection returns` });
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
        async (fileKey: string, source: File, targetKey = key) => {
            if (!projectId) return;

            try {
                const attachment = await transport.uploadAttachment(projectId, source);

                // Taken off while it was going up: nobody will send it, so the daemon need not keep it.
                if (!patchFile(targetKey, fileKey, { status: 'ready', error: undefined, attachment }))
                    void transport.deleteAttachment(projectId, attachment.id).catch(() => undefined);
            } catch (error) {
                const reason = error instanceof Error ? error.message : 'The file could not be uploaded';

                if (patchFile(targetKey, fileKey, { status: 'error', error: reason }))
                    toast.error({ title: `${source.name} was not uploaded`, message: reason });
            }
        },
        [transport, projectId, key]
    );

    const add = useCallback(
        (incoming: readonly File[]) => {
            const targetKey = resolveKey?.() ?? key;
            const { accepted, refusals } = admitFiles(filesOf(targetKey), incoming);

            for (const message of refusals) toast.warning({ title: 'File not attached', message });

            const added = accepted.map(draftFileOf);

            if (added.length === 0) return;

            const saved = setFiles(targetKey, [...filesOf(targetKey), ...added]);
            setHasFiles?.(true);
            if (!saved) {
                for (const file of added)
                    patchFile(targetKey, file.key, { status: 'error', error: 'Could not save the attachment' });
                return;
            }
            for (const file of added) void upload(file.key, file.source!, targetKey);
            return { key: targetKey, files: added };
        },
        [key, upload, setHasFiles, resolveKey]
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

    const validate = useCallback(
        async (held: readonly import('./composerFiles').DraftFile[]) => {
            if (!projectId) return held.length === 0;
            for (const file of held) {
                if (!file.attachment) return false;
                try {
                    await transport.getAttachment(projectId, file.attachment.id);
                } catch (error) {
                    if (error instanceof TransportError && error.status === 404) {
                        discard(file);
                    } else {
                        toast.error({ message: `Could not check ${file.name}; try again when the connection returns` });
                    }
                    return false;
                }
            }
            return true;
        },
        [key, projectId, transport, setHasFiles, onDiscard]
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
    };
}
