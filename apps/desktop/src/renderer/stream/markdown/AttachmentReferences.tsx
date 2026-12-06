import { Chip } from '@clowdy/components/Chip';
import { createContext, use } from 'react';

import type { Attachment, BrowserAnnotation } from '@clowdy/protocol';

export const AttachmentReferences = createContext<readonly Attachment[] | undefined>(undefined);

/** Render a reference only if the file is part of this message. */
export function AttachmentReference({ text }: { text: string }) {
    const files = use(AttachmentReferences);
    const match = /^attachment:([a-zA-Z0-9_-]+):((?:Image|Attachment) [1-9][0-9]*)$/.exec(text);
    if (!match) return null;
    const file = files?.find(candidate => candidate.id === match[1]);
    return (
        <Chip data-chip title={file?.name}>
            {file ? match[2] : `${match[2]} unavailable`}
        </Chip>
    );
}

export const AnnotationReferences = createContext<readonly BrowserAnnotation[] | undefined>(undefined);
