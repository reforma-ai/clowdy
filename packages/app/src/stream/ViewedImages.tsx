import { Lightbox } from '@clowdy/components/Lightbox';
import { Scrollable } from '@clowdy/components/Scrollable';
import * as m from '@clowdy/i18n/messages';
import { Gallery } from '@clowdy/icons/14';
import { use, useCallback, useEffect, useMemo, useState } from 'react';

import { usePlaceTransport } from '../daemon/usePlaceTransport';
import { useRevokeBlobUrl } from './blobUrlRetention';
import { requestPreview } from './previewRequests';
import { ImageAttachmentsContext, StreamLinksContext } from './StreamLinks';
import { firstString } from './toolView';
import styles from './ViewedImages.module.css';
import { Worked } from './Worked';

import type { Attachment, StreamItem } from '@clowdy/protocol';

type Preview = { src: string; name?: string; currentFile: boolean };
type Source =
    | { key: string; runId: string; itemId: string; imageId: string; mime: string }
    | { key: string; file?: Attachment; path?: string; mime: string };

/** A loader stays mounted as other images arrive, so an open group does not collapse or reload. */
function PreviewLoader({
    sourceJson,
    onChange,
}: {
    sourceJson: string;
    onChange: (key: string, value?: Preview) => void;
}) {
    const { attachmentBlob, imagePathBlob } = use(StreamLinksContext);
    const revokeBlobUrl = useRevokeBlobUrl();
    const transport = usePlaceTransport();
    useEffect(() => {
        let disposed = false;
        let url: string | undefined;
        let decoder: HTMLImageElement | undefined;
        const source = JSON.parse(sourceJson) as Source;
        const load =
            'imageId' in source
                ? (signal: AbortSignal) => transport.getToolImage(source.runId, source.itemId, source.imageId, signal)
                : source.file && attachmentBlob
                  ? (signal: AbortSignal) => attachmentBlob(source.file!, signal)
                  : source.path && imagePathBlob
                    ? (signal: AbortSignal) => imagePathBlob(source.path!, signal)
                    : undefined;
        const scope = 'imageId' in source ? transport : source.file && attachmentBlob ? attachmentBlob : imagePathBlob;
        const key =
            'imageId' in source
                ? `tool:${source.runId}:${source.itemId}:${source.imageId}`
                : source.file
                  ? `attachment:${source.file.id}`
                  : `path:${source.path}`;
        const request =
            load && scope && ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(source.mime)
                ? requestPreview(scope, key, load)
                : undefined;
        if (request) {
            void request.promise.then(
                blob => {
                    if (
                        disposed ||
                        !blob.size ||
                        ('imageId' in source && (blob.type !== source.mime || blob.size > 4 * 1024 * 1024))
                    )
                        return;
                    url = URL.createObjectURL(new Blob([blob], { type: source.mime }));
                    decoder = new Image();
                    decoder.onload = () => {
                        if (!disposed && url)
                            onChange(sourceJson, {
                                src: url,
                                name: 'file' in source ? source.file?.name : undefined,
                                currentFile: !('imageId' in source),
                            });
                    };
                    decoder.onerror = () => {
                        if (url) URL.revokeObjectURL(url);
                        url = undefined;
                    };
                    decoder.src = url;
                },
                () => {}
            );
        }
        return () => {
            disposed = true;
            request?.cancel();
            if (decoder) {
                decoder.onload = null;
                decoder.onerror = null;
            }
            if (url) revokeBlobUrl(url);
            onChange(sourceJson);
        };
    }, [sourceJson, attachmentBlob, imagePathBlob, transport, onChange, revokeBlobUrl]);
    return null;
}

/** A path identifies an attachment only when both its id and name match the message. */
export function ViewedImages({ items }: { items: StreamItem[] }) {
    const attachments = use(ImageAttachmentsContext);
    const { machineContentUnavailable, toolImagesAvailable } = use(StreamLinksContext);
    const isUnavailable = machineContentUnavailable && !toolImagesAvailable;
    const sources = useMemo(() => {
        const result: Source[] = [];
        if (isUnavailable) return [];
        for (const item of items) {
            if (item.body.kind !== 'tool') continue;
            if (item.body.images?.length) {
                item.body.images.forEach((image, index) =>
                    result.push({
                        key: `${item.id}-${index}`,
                        runId: item.runId,
                        itemId: item.id,
                        imageId: image.id,
                        mime: image.mimeType,
                    })
                );
                continue;
            }
            if (item.body.state !== 'done') continue;
            const path = firstString(item.body.input, ['path', 'file_path', 'file', 'filePath']);
            const parts = path?.split(/[\\/]/);
            const file = attachments.find(
                candidate =>
                    parts?.at(-3) === 'attachments' && parts.at(-2) === candidate.id && parts.at(-1) === candidate.name
            );
            const extension = path?.match(/\.(png|jpe?g|gif|webp)$/i)?.[1].toLowerCase();
            const supportedFile =
                file && ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(file.mediaType);
            const mime = supportedFile
                ? file.mediaType
                : extension === 'jpg' || extension === 'jpeg'
                  ? 'image/jpeg'
                  : `image/${extension}`;
            if (supportedFile || extension)
                result.push({ key: item.id, file: supportedFile ? file : undefined, path, mime });
        }
        return result.map(source => JSON.stringify(source));
    }, [items, attachments, isUnavailable]);
    const [resolved, setResolved] = useState<Record<string, Preview>>({});
    const onChange = useCallback((key: string, value?: Preview) => {
        setResolved(current => {
            if (!value && !current[key]) return current;
            const next = { ...current };
            if (value) next[key] = value;
            else delete next[key];
            return next;
        });
    }, []);

    const count = items.reduce(
        (sum, item) => sum + (item.body.kind === 'tool' ? Math.max(1, item.body.images?.length ?? 0) : 0),
        0
    );
    const calls = items.flatMap(item => (item.body.kind === 'tool' ? [item.body] : []));
    const running = calls.some(call => call.state === 'running');
    const failed = calls.filter(call => call.state === 'error').length;
    const label =
        (running ? m.desktop_conversation_viewing_images({ count }) : m.desktop_conversation_viewed_images({ count })) +
        (failed ? m.desktop_conversation_images_failed_suffix({ count: failed }) : '');
    const previews = sources.flatMap(key => (resolved[key] ? [{ key, ...resolved[key] }] : []));

    const gallery = previews.map(preview => ({
        src: preview.src,
        alt: preview.name ?? m.desktop_conversation_viewed_image(),
    }));

    return (
        <>
            {sources.map(source => (
                <PreviewLoader key={source} sourceJson={source} onChange={onChange} />
            ))}
            {previews.length ? (
                <Worked label={label} icon={<Gallery aria-hidden />} ruled>
                    <Scrollable
                        horizontal
                        vertical={false}
                        scrollbar={false}
                        edgeFade
                        className={styles.scroll}
                        contentClass={styles.row}
                    >
                        {previews.map(preview => (
                            <Lightbox
                                key={preview.key}
                                src={preview.src}
                                alt={preview.name ?? m.desktop_conversation_viewed_image()}
                                gallery={gallery}
                            >
                                {open => (
                                    <button
                                        type="button"
                                        className={styles.thumbnail}
                                        onClick={open}
                                        aria-label={m.desktop_view_name({
                                            name: preview.name ?? m.desktop_viewed_image_file_name(),
                                        })}
                                        title={
                                            preview.currentFile
                                                ? m.desktop_conversation_current_file_which_may_have_changed_since_it_was_viewed()
                                                : undefined
                                        }
                                    >
                                        <img src={preview.src} alt="" onError={() => onChange(preview.key)} />
                                    </button>
                                )}
                            </Lightbox>
                        ))}
                    </Scrollable>
                </Worked>
            ) : (
                <div className={styles.standalone}>
                    <Gallery aria-hidden />
                    {label}
                </div>
            )}
        </>
    );
}
