// @vitest-environment happy-dom
import { LightboxHost } from '@clowdy/components/Lightbox';
import { SHARE_IMAGE_TOOL, type StreamItem } from '@clowdy/protocol';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../stores';
import { SharedImages } from './SharedImages';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const sharedItem = (id: string, imageId: string, title: string): StreamItem => ({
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
        images: [{ id: imageId, mimeType: 'image/png', original: true }],
    },
});

afterEach(() => vi.restoreAllMocks());

describe('SharedImages', () => {
    it('renders consecutive shared images in one horizontal gallery container with Lightbox navigation', async () => {
        const transport = new FixtureTransport();
        vi.spyOn(transport, 'getToolImage').mockResolvedValue(new Blob(['png'], { type: 'image/png' }));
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

        await act(async () => buttons[0]!.click());
        expect(document.body.querySelectorAll('[role="dialog"] img').length).toBeGreaterThanOrEqual(2);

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
