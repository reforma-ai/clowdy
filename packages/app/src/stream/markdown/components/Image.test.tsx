// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StreamLinksContext } from '../../StreamLinks';
import { StreamdownImage } from './Image';

import type { ExtraProps } from 'streamdown';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
});

describe('StreamdownImage local paths', () => {
    it('loads a local image blob through StreamLinksContext and renders it inside Lightbox', async () => {
        const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:local-shot');
        const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        const imagePathBlob = vi.fn(async () => new Blob(['png'], { type: 'image/png' }));

        await act(async () =>
            root.render(
                <StreamLinksContext value={{ imagePathBlob }}>
                    <StreamdownImage {...({ 'data-image-path': '/tmp/shot.png', alt: 'Screenshot' } as ExtraProps)} />
                </StreamLinksContext>
            )
        );

        expect(imagePathBlob).toHaveBeenCalledWith('/tmp/shot.png', expect.any(AbortSignal));
        expect(createUrl).toHaveBeenCalledTimes(1);
        const img = container.querySelector<HTMLImageElement>('img[data-streamdown="image"]');
        expect(img?.getAttribute('src')).toBe('blob:local-shot');
        expect(img?.getAttribute('alt')).toBe('Screenshot');

        act(() => root.unmount());
        expect(revokeUrl).toHaveBeenCalledWith('blob:local-shot');
    });

    it('falls back to alt text when loading fails or machine content is unavailable', async () => {
        const imagePathBlob = vi.fn(async () => {
            throw new Error('Not found');
        });

        await act(async () =>
            root.render(
                <StreamLinksContext value={{ imagePathBlob }}>
                    <StreamdownImage {...({ 'data-image-path': './missing.png', alt: 'Missing shot' } as ExtraProps)} />
                </StreamLinksContext>
            )
        );

        expect(container.querySelector('[data-streamdown="image-fallback"]')?.textContent).toBe('Missing shot');
        expect(container.querySelector('img')).toBeNull();
    });
});
