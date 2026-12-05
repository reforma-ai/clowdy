import { use, useEffect, useState } from 'react';

import { isPicture } from '../shared/pictures';
import { requestPreview } from './previewRequests';
import { StreamLinksContext } from './StreamLinks';

import type { Attachment } from '@clowdy/protocol';

/**
 * The pictures among a message's files as `blob:` URLs by attachment id, fetched when the message shows and let go of when it
 * goes. A failed fetch has a null entry, so callers can distinguish it from a pending preview.
 */
export function useAttachmentPreviews(
    attachments: readonly Attachment[] | undefined
): ReadonlyMap<string, string | null> {
    const { attachmentBlob } = use(StreamLinksContext);
    const [previews, setPreviews] = useState<ReadonlyMap<string, string | null>>(new Map());

    useEffect(() => {
        const pictures = (attachments ?? []).filter(attachment => isPicture(attachment.mediaType));

        if (!attachmentBlob || pictures.length === 0) return;

        let gone = false;
        const urls: string[] = [];
        const requests: Array<{ cancel(): void }> = [];

        for (const attachment of pictures) {
            const request = requestPreview(attachmentBlob, `attachment:${attachment.id}`, signal =>
                attachmentBlob(attachment, signal)
            );
            requests.push(request);
            request.promise.then(
                blob => {
                    if (gone) return;

                    // The daemon answers with a neutral type; the picture is shown as what the message says it is.
                    const url = URL.createObjectURL(new Blob([blob], { type: attachment.mediaType }));

                    urls.push(url);
                    setPreviews(current => new Map(current).set(attachment.id, url));
                },
                () => {
                    if (!gone) setPreviews(current => new Map(current).set(attachment.id, null));
                }
            );
        }

        return () => {
            gone = true;
            requests.forEach(request => request.cancel());
            urls.forEach(url => URL.revokeObjectURL(url));
            setPreviews(new Map());
        };
    }, [attachments, attachmentBlob]);

    return previews;
}
