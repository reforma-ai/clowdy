import { use, useEffect, useState } from 'react';

import { isPicture } from '../shared/pictures';
import { useRevokeBlobUrl } from './blobUrlRetention';
import { requestPreview } from './previewRequests';
import { StreamLinksContext } from './StreamLinks';

import type { Attachment, BrowserAnnotation } from '@clowdy/protocol';

/**
 * The pictures among a message's files as `blob:` URLs by attachment id, fetched when the message shows and let go of when it
 * goes. A failed fetch has a null entry, so callers can distinguish it from a pending preview.
 */
export function useAttachmentPreviews(
    attachments: readonly Attachment[] | undefined,
    annotations?: readonly BrowserAnnotation[]
): ReadonlyMap<string, string | null> {
    const { attachmentBlob, annotationBlob } = use(StreamLinksContext);
    const revokeBlobUrl = useRevokeBlobUrl();
    const [previews, setPreviews] = useState<ReadonlyMap<string, string | null>>(new Map());

    useEffect(() => {
        const pictures = (attachments ?? []).filter(attachment => isPicture(attachment.mediaType));

        if (!attachmentBlob && !annotationBlob) return;

        let gone = false;
        const urls: string[] = [];
        const requests: Array<{ cancel(): void }> = [];

        const sources = [
            ...(attachmentBlob
                ? pictures.map(file => ({
                      id: file.id,
                      mediaType: file.mediaType,
                      request: () =>
                          requestPreview(attachmentBlob, `attachment:${file.id}`, signal =>
                              attachmentBlob(file, signal)
                          ),
                  }))
                : []),
            ...(annotationBlob
                ? (annotations ?? []).map(item => ({
                      id: item.screenshotId,
                      mediaType: 'image/png',
                      request: () =>
                          requestPreview(
                              annotationBlob,
                              JSON.stringify([item.owner.projectId, item.owner.draftId, item.screenshotId]),
                              signal => annotationBlob(item, signal)
                          ),
                  }))
                : []),
        ];
        for (const attachment of sources) {
            const request = attachment.request();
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
            urls.forEach(url => revokeBlobUrl(url));
            setPreviews(new Map());
        };
    }, [attachments, annotations, attachmentBlob, annotationBlob, revokeBlobUrl]);

    return previews;
}
