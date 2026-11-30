import { Lightbox } from '@clowdy/components/Lightbox';
import { use, useEffect, useMemo, useState } from 'react';

import { ImageAttachmentsContext, StreamLinksContext } from './StreamLinks';
import { ToolCard, ToolImage } from './ToolCard';
import { firstString } from './toolView';
import styles from './ViewedImages.module.css';
import { Worked } from './Worked';

import type { Attachment, StreamItem } from '@clowdy/protocol';

function FallbackThumbnail({ file, path }: { file?: Attachment; path?: string }) {
    const { attachmentBlob, imagePathBlob } = use(StreamLinksContext);
    const [src, setSrc] = useState<string>();
    const [failed, setFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
        let disposed = false;
        let url: string | undefined;
        setSrc(undefined);
        setFailed(false);
        const extension = path?.match(/\.(png|jpe?g|gif|webp)$/i)?.[1].toLowerCase();
        const mime =
            file?.mediaType ?? (extension === 'jpg' || extension === 'jpeg' ? 'image/jpeg' : `image/${extension}`);
        const request =
            file && attachmentBlob
                ? () => attachmentBlob(file)
                : path && extension && imagePathBlob
                  ? () => imagePathBlob(path)
                  : undefined;
        if (!request) {
            setFailed(true);
            return;
        }
        void request().then(
            blob => {
                if (disposed) return;
                if (!blob.size) {
                    setFailed(true);
                    return;
                }
                url = URL.createObjectURL(new Blob([blob], { type: mime }));
                setSrc(url);
            },
            () => {
                if (!disposed) setFailed(true);
            }
        );
        return () => {
            disposed = true;
            if (url) URL.revokeObjectURL(url);
        };
    }, [file, path, attachmentBlob, imagePathBlob, attempt]);
    if (failed)
        return (
            <span role="status">
                Image preview unavailable{' '}
                <button type="button" onClick={() => setAttempt(n => n + 1)}>
                    Retry
                </button>
            </span>
        );
    if (!src) return <span role="status">Loading image</span>;
    return (
        <Lightbox src={src} alt={file?.name ?? path ?? 'Viewed image'}>
            {open => (
                <button
                    type="button"
                    className={styles.thumbnail}
                    onClick={open}
                    aria-label={`View ${file?.name ?? 'image'}`}
                    title="Current file, which may have changed since it was viewed"
                >
                    <img src={src} alt="" onError={() => setFailed(true)} />
                </button>
            )}
        </Lightbox>
    );
}

/** A path can identify an attachment only when both its id and name match the message. */
export function ViewedImages({ items }: { items: StreamItem[] }) {
    const attachments = use(ImageAttachmentsContext);
    const matches = useMemo(
        () =>
            items.map(item => {
                if (item.body.kind !== 'tool') return undefined;
                const path = firstString(item.body.input, ['path', 'file_path', 'file', 'filePath']);
                const parts = path?.split(/[\\/]/);
                return attachments.find(
                    file => parts?.at(-3) === 'attachments' && parts.at(-2) === file.id && parts.at(-1) === file.name
                );
            }),
        [items, attachments]
    );
    const count = items.reduce(
        (sum, item) => sum + (item.body.kind === 'tool' ? Math.max(1, item.body.images?.length ?? 0) : 0),
        0
    );
    const calls = items.flatMap(item => (item.body.kind === 'tool' ? [item.body] : []));
    const running = calls.some(call => call.state === 'running');
    const failed = calls.filter(call => call.state === 'error' || Boolean(call.imageError)).length;
    const label = `${running ? 'Viewing' : 'Viewed'} ${count === 1 ? 'image' : `${count} images`}${failed ? `, ${failed} failed` : ''}`;

    return (
        <Worked label={label} ruled>
            <div className={styles.row}>
                {items.flatMap((item, index) => {
                    if (item.body.kind !== 'tool') return [];
                    if (item.body.images?.length)
                        return [
                            ...item.body.images.map((image, i) => (
                                <ToolImage
                                    key={`${item.id}-${image.id}-${i}`}
                                    image={image}
                                    item={item}
                                    index={i}
                                    thumbnail
                                    viewed
                                />
                            )),
                            ...(item.body.imageError || item.body.error
                                ? [
                                      <span key={`${item.id}-error`} role="status">
                                          {item.body.imageError || item.body.error}
                                      </span>,
                                  ]
                                : []),
                        ];
                    const file = matches[index];
                    const path = firstString(item.body.input, ['path', 'file_path', 'file', 'filePath']);
                    return [
                        item.body.state === 'error' ? (
                            <span key={item.id} className={styles.unavailable} role="status">
                                {item.body.error || item.body.imageError || 'Image view failed'}
                            </span>
                        ) : item.body.state === 'running' ? (
                            <span key={item.id} role="status">
                                Viewing image
                            </span>
                        ) : (
                            <FallbackThumbnail
                                key={item.id}
                                file={
                                    file &&
                                    ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(file.mediaType)
                                        ? file
                                        : undefined
                                }
                                path={path}
                            />
                        ),
                        ...(item.body.state !== 'error' && item.body.imageError
                            ? [
                                  <span key={`${item.id}-error`} role="status">
                                      {item.body.imageError}
                                  </span>,
                              ]
                            : []),
                    ];
                })}
            </div>
            <Worked label="Details" ruled>
                {items.map(
                    item =>
                        item.body.kind === 'tool' && <ToolCard key={item.id} item={item} call={item.body} hideImages />
                )}
            </Worked>
        </Worked>
    );
}
