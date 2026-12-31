// @vitest-environment happy-dom
import { LightboxHost } from '@clowdy/components/Lightbox';
import { SHARE_IMAGE_TOOL, type StreamItem } from '@clowdy/protocol';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../stores';
import { fitSharedRowHeight, SHARED_IMAGE_MAX_HEIGHT, SHARED_IMAGE_MIN_HEIGHT, SharedImages } from './SharedImages';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const sharedItem = (
    id: string,
    imageId: string,
    title: string,
    dimensions?: { width: number; height: number }
): StreamItem => ({
    id,
    runId: 'run-1',
    seq: Number(id.replace(/\D/g, '')) || 1,
    at: 1000,
    body: {
        kind: 'tool',
        toolCallId: `call-${id}`,
        name: SHARE_IMAGE_TOOL,
        input: { title },
        state: 'done',
        images: [{ id: imageId, mimeType: 'image/png', original: true, dimensions }],
    },
});

afterEach(() => vi.restoreAllMocks());

describe('SharedImages', () => {
    it('reserves the published aspect ratio and reuses bytes when the chat is reopened', async () => {
        const transport = new FixtureTransport();
        const firstRead = Promise.withResolvers<Blob>();
        const getToolImage = vi.spyOn(transport, 'getToolImage').mockReturnValueOnce(firstRead.promise);
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:portrait');
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        const store = new RootStore(transport);
        const container = document.createElement('div');
        const root = createRoot(container);
        const items = [sharedItem('item-1', 'img-1', 'Portrait', { width: 320, height: 720 })];
        const render = (show: boolean) =>
            act(async () =>
                root.render(
                    <RootStoreProvider value={store}>
                        <LightboxHost>{show && <SharedImages items={items} />}</LightboxHost>
                    </RootStoreProvider>
                )
            );

        try {
            await render(true);
            const loading = container.querySelector<HTMLElement>('[aria-label="Loading image 1"]');
            expect(loading?.style.getPropertyValue('--preview-ratio')).toBe(String(320 / 720));
            expect(loading?.textContent).toBe('');
            await act(async () => firstRead.resolve(new Blob(['png'], { type: 'image/png' })));
            await render(false);
            await render(true);
            const button = container.querySelector<HTMLButtonElement>('[aria-label="View Portrait"]')!;
            expect(button.querySelector('img')?.src).toBe('blob:portrait');
            expect(getToolImage).toHaveBeenCalledTimes(1);

            getToolImage.mockRejectedValueOnce(new Error('Original is gone'));
            await act(async () => button.click());
            expect(getToolImage).toHaveBeenCalledTimes(2);
            expect(container.querySelector('button[aria-label="View Portrait"]')).toBeNull();
            expect(container.textContent).toContain('Retry');
        } finally {
            act(() => root.unmount());
            store.dispose();
        }
    });

    it.each([false, true])('verifies only the selected original in a gallery (second missing: %s)', async missing => {
        const transport = new FixtureTransport();
        const getToolImage = vi.spyOn(transport, 'getToolImage');
        const blob = new Blob(['png'], { type: 'image/png' });
        getToolImage.mockResolvedValue(blob);
        let nextUrl = 0;
        vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:shared-${++nextUrl}`);
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        const store = new RootStore(transport);
        const container = document.createElement('div');
        document.body.append(container);
        const root = createRoot(container);

        const items = [sharedItem('item-1', 'img-1', 'Mobile light'), sharedItem('item-2', 'img-2', 'Mobile dark')];

        await act(async () =>
            root.render(
                <RootStoreProvider value={store}>
                    <LightboxHost>
                        <SharedImages items={items} />
                    </LightboxHost>
                </RootStoreProvider>
            )
        );

        const gallery = container.querySelector<HTMLElement>('[data-shared-images]');
        expect(gallery?.dataset.count).toBe('2');
        expect(gallery?.hasAttribute('data-multi')).toBe(true);
        const buttons = [...container.querySelectorAll<HTMLButtonElement>('[data-shared-images] button')];
        expect(buttons).toHaveLength(2);
        expect(buttons.map(button => button.getAttribute('aria-label'))).toEqual([
            'View Mobile light',
            'View Mobile dark',
        ]);

        getToolImage.mockImplementation(async (_runId, _itemId, imageId) => {
            if (missing && imageId === 'img-2') throw new Error('Original is gone');
            return blob;
        });
        await act(async () => buttons[0]!.click());
        expect(getToolImage).toHaveBeenCalledTimes(3);
        expect(getToolImage.mock.calls[2]?.[2]).toBe('img-1');
        const dialog = document.body.querySelector('[role="dialog"]');
        const stage = dialog?.querySelector('[data-slot="lightbox-scroller"]');
        expect(stage?.querySelector('img[src="blob:shared-1"]')).not.toBeNull();

        const second = dialog?.querySelector<HTMLButtonElement>(
            '[data-slot="lightbox-thumb"][aria-label="Mobile dark"]'
        );
        await act(async () => second!.click());
        expect(getToolImage).toHaveBeenCalledTimes(4);
        expect(getToolImage.mock.calls[3]?.[2]).toBe('img-2');
        expect(Boolean(stage?.querySelector('img[src="blob:shared-2"]'))).toBe(!missing);
        expect(Boolean(stage?.querySelector('[data-status="error"]'))).toBe(missing);

        act(() => root.unmount());
        container.remove();
        store.dispose();
    });

    it('renders a single shared image without multi-gallery mode', async () => {
        const transport = new FixtureTransport();
        vi.spyOn(transport, 'getToolImage').mockResolvedValue(new Blob(['png'], { type: 'image/png' }));
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:single');
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        const store = new RootStore(transport);
        const container = document.createElement('div');
        const root = createRoot(container);

        await act(async () =>
            root.render(
                <RootStoreProvider value={store}>
                    <SharedImages items={[sharedItem('item-1', 'img-1', 'Single shot')]} />
                </RootStoreProvider>
            )
        );

        const gallery = container.querySelector<HTMLElement>('[data-shared-images]');
        expect(gallery?.dataset.count).toBe('1');
        expect(gallery?.hasAttribute('data-multi')).toBe(false);

        act(() => root.unmount());
        store.dispose();
    });
});

describe('fitSharedRowHeight', () => {
    it('keeps 180px when all images fit on one row', () => {
        expect(fitSharedRowHeight([393 / 852, 393 / 852, 1440 / 900], 516)).toBe(SHARED_IMAGE_MAX_HEIGHT);
    });

    it('shrinks the shared row height between 50px and 180px so mixed images fit without scrolling', () => {
        const height = fitSharedRowHeight([393 / 852, 393 / 852, 1440 / 900, 1440 / 900], 516);
        expect(height).toBeGreaterThan(SHARED_IMAGE_MIN_HEIGHT);
        expect(height).toBeLessThan(SHARED_IMAGE_MAX_HEIGHT);
        expect(height).toBe(117);
    });

    it('clamps at 50px when too many images remain so the row scrolls horizontally', () => {
        expect(
            fitSharedRowHeight(
                Array.from({ length: 10 }, () => 1440 / 900),
                516
            )
        ).toBe(SHARED_IMAGE_MIN_HEIGHT);
    });
});
