// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { StreamLinksContext } from './StreamLinks';
import { UserBubble } from './UserBubble';

import type { BrowserAnnotation } from '@clowdy/protocol';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('opens the referenced comment and image in their galleries, with comment text as the caption', async () => {
    const identity = { kind: 'opaque' as const, generation: '12345678-1234-4123-8123-123456789abc' };
    const annotation: BrowserAnnotation = {
        version: 1,
        id: 'first',
        owner: { projectId: 'p', draftId: 'chat' },
        comment: 'Change the title',
        page: { url: 'https://example.test', document: identity, frame: identity },
        viewport: { width: 800, height: 600 },
        target: { kind: 'element', rect: { x: 0, y: 0, width: 10, height: 10 } },
        screenshotId: 'comment-image',
    };
    const files = [{ id: 'image', name: 'Reference.png', mediaType: 'image/png', size: 10 }];
    const comments = [
        annotation,
        { ...annotation, id: 'second', screenshotId: 'other-image', comment: 'Remove extra space' },
    ];
    const load = vi.fn(async () => new Blob(['png'], { type: 'image/png' }));
    let next = 0;
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:image-${++next}`);
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
        await act(async () =>
            root.render(
                <StreamLinksContext value={{ annotationBlob: load, attachmentBlob: load }}>
                    <UserBubble
                        text={'`browser-comment:second` and `attachment:image:Image 1`'}
                        at={0}
                        annotations={comments}
                        attachments={files}
                    />
                </StreamLinksContext>
            )
        );
        const comment = host.querySelector<HTMLButtonElement>('button[aria-label="Comment 2: Remove extra space"]')!;
        expect(comment).not.toBeNull();
        await act(async () => comment.focus());
        expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('Remove extra space');
        await act(async () => comment.click());
        expect(document.querySelectorAll('[data-slot="lightbox-thumb"]')).toHaveLength(2);
        expect(
            document.querySelector('[data-slot="lightbox-thumb"][aria-current="true"]')?.getAttribute('aria-label')
        ).toBe('Remove extra space');
        await act(async () =>
            document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
        );
        expect(
            document.querySelector('[data-slot="lightbox-thumb"][aria-current="true"]')?.getAttribute('aria-label')
        ).toBe('Change the title');
        await act(async () =>
            document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
        );
        const image = [...host.querySelectorAll('button')].find(button => button.textContent === 'Image 1')!;
        expect(image).not.toBeNull();
        await act(async () => image.click());
        expect(document.body.querySelector('[role="dialog"][aria-label="Reference.png"]')).not.toBeNull();
    } finally {
        await act(async () => root.unmount());
        host.remove();
        vi.restoreAllMocks();
    }
});

it('renders adjacent attachment references without spaces between them as separate chips', async () => {
    const files = [
        { id: 'img1', name: 'First.png', mediaType: 'image/png', size: 10 },
        { id: 'img2', name: 'Second.png', mediaType: 'image/png', size: 10 },
    ];
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
        await act(async () =>
            root.render(
                <StreamLinksContext value={{}}>
                    <UserBubble
                        text={'Two `attachment:img1:Image 1``attachment:img2:Image 2` here'}
                        at={0}
                        attachments={files}
                    />
                </StreamLinksContext>
            )
        );
        const chips = [...host.querySelectorAll('[data-chip]')].map(chip => chip.textContent);
        expect(chips).toEqual(['Image 1', 'Image 2']);
        expect(host.textContent).not.toContain('attachment:');
    } finally {
        await act(async () => root.unmount());
        host.remove();
    }
});
