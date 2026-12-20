import { Chip } from '@clowdy/components/Chip';
import { Lightbox, type LightboxImage } from '@clowdy/components/Lightbox';
import { createContext, use } from 'react';

import type { Attachment, BrowserAnnotation } from '@clowdy/protocol';

export const AttachmentReferences = createContext<readonly Attachment[] | undefined>(undefined);
export const AnnotationReferences = createContext<readonly BrowserAnnotation[] | undefined>(undefined);
export const MessageImagePreviews = createContext<
    | {
          previews: ReadonlyMap<string, string | null>;
          attachments: readonly LightboxImage[];
          annotations: readonly LightboxImage[];
      }
    | undefined
>(undefined);

/** Render a reference only if the file is part of this message. */
export function AttachmentReference({ text }: { text: string }) {
    const files = use(AttachmentReferences);
    const images = use(MessageImagePreviews);
    const match = /^attachment:([a-zA-Z0-9_-]+):((?:Image|Attachment) [1-9][0-9]*)$/.exec(text);
    if (!match) return null;
    const file = files?.find(candidate => candidate.id === match[1]);
    const src = file && images?.previews.get(file.id);
    const label = file ? match[2] : `${match[2]} unavailable`;
    if (src && file) {
        return (
            <Lightbox src={src} alt={file.name} gallery={images?.attachments}>
                {open => (
                    <Chip data-chip tooltip={file.name} onPress={open}>
                        {label}
                    </Chip>
                )}
            </Lightbox>
        );
    }
    return (
        <Chip data-chip title={file?.name}>
            {label}
        </Chip>
    );
}

/** The comment belongs to this message; its screenshot opens in the same gallery as the other comments. */
export function AnnotationReference({ annotation, index }: { annotation: BrowserAnnotation; index: number }) {
    const images = use(MessageImagePreviews);
    const src = images?.previews.get(annotation.screenshotId);
    const label = `Comment ${index + 1}`;
    const title = annotation.comment || label;
    const chip = (open?: () => void) => (
        <Chip
            data-chip
            aria-label={`${label}: ${title}`}
            tooltip={<span style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{title}</span>}
            onPress={open}
        >
            {label}
        </Chip>
    );
    return src ? (
        <Lightbox src={src} alt={title} gallery={images?.annotations}>
            {open => chip(open)}
        </Lightbox>
    ) : (
        chip()
    );
}
