// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StreamLinksContext } from './StreamLinks';
import { useAttachmentPreviews } from './useAttachmentPreviews';

import type { Attachment, BrowserAnnotation } from '@clowdy/protocol';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const picture: Attachment = { id: 'a-1', name: 'shot.png', mediaType: 'image/png', size: 3 };
const log: Attachment = { id: 'a-2', name: 'error.log', mediaType: 'text/plain', size: 3 };
const page: Attachment = { id: 'a-3', name: 'page.html', mediaType: 'text/html', size: 3 };

let container: HTMLDivElement;
let root: Root;
let shown: ReadonlyMap<string, string | null>;
const created: Blob[] = [];
const revoked: string[] = [];

function Probe({ attachments, annotations }: { attachments: Attachment[]; annotations?: BrowserAnnotation[] }) {
    shown = useAttachmentPreviews(attachments, annotations);

    return null;
}

beforeEach(() => {
    container = document.createElement('div');
    root = createRoot(container);
    created.length = 0;
    revoked.length = 0;
    URL.createObjectURL = (blob: Blob | MediaSource) => {
        created.push(blob as Blob);

        return `blob:preview-${created.length}`;
    };
    URL.revokeObjectURL = (url: string) => void revoked.push(url);
});

afterEach(() => act(() => root.unmount()));

describe('useAttachmentPreviews', () => {
    it('fetches only the pictures, shows them as what the message says they are, and lets go of them with the message', async () => {
        const attachmentBlob = vi.fn(async () => new Blob(['bytes'], { type: 'application/octet-stream' }));

        await act(async () =>
            root.render(
                <StreamLinksContext value={{ attachmentBlob }}>
                    <Probe attachments={[picture, log, page]} />
                </StreamLinksContext>
            )
        );

        expect(attachmentBlob).toHaveBeenCalledTimes(1);
        expect(attachmentBlob).toHaveBeenCalledWith(picture, expect.any(AbortSignal));
        expect(created[0]?.type).toBe('image/png');
        expect([...shown]).toEqual([['a-1', 'blob:preview-1']]);

        await act(async () => root.unmount());

        expect(revoked).toEqual(['blob:preview-1']);

        root = createRoot(container);
    });

    it('loads a comment screenshot from its own scoped image rather than ordinary attachments', async () => {
        const document = { kind: 'opaque' as const, generation: '12345678-1234-4123-8123-123456789abc' };
        const annotation: BrowserAnnotation = {
            version: 1,
            id: 'note',
            owner: { projectId: 'p', draftId: 'chat-a' },
            comment: 'Change',
            page: { url: 'https://example.test', document, frame: document },
            viewport: { width: 800, height: 600 },
            target: { kind: 'element', rect: { x: 0, y: 0, width: 10, height: 10 } },
            screenshotId: 'comment-image',
        };
        const attachmentBlob = vi.fn(async () => new Blob(['ordinary']));
        const annotationBlob = vi.fn(async () => new Blob(['marked']));
        await act(async () =>
            root.render(
                <StreamLinksContext value={{ attachmentBlob, annotationBlob }}>
                    <Probe attachments={[picture]} annotations={[annotation]} />
                </StreamLinksContext>
            )
        );
        expect([...shown]).toEqual([
            ['a-1', 'blob:preview-1'],
            ['comment-image', 'blob:preview-2'],
        ]);
        expect(annotationBlob).toHaveBeenCalledWith(annotation, expect.any(AbortSignal));
        expect(await created[1]!.text()).toBe('marked');
    });

    it('shows nothing when the stream cannot fetch files, or a file cannot be fetched', async () => {
        await act(async () => root.render(<Probe attachments={[picture]} />));

        expect(shown.size).toBe(0);

        await act(async () =>
            root.render(
                <StreamLinksContext
                    value={{
                        attachmentBlob: async () => {
                            throw new Error('gone');
                        },
                    }}
                >
                    <Probe attachments={[picture]} />
                </StreamLinksContext>
            )
        );

        expect(shown.get(picture.id)).toBeNull();
    });
});
