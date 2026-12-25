// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import { BrowserFrozenPage } from './BrowserFrozenPage';

import type { BrowserViewport } from '../../bridge/browserDevices';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PAGE = { image: 'data:image/png;base64,AA' };
const AREA = { width: 600, height: 400 };

let container: HTMLElement | undefined;

async function render(viewport?: BrowserViewport) {
    container = document.createElement('div');
    document.body.append(container);
    await act(async () =>
        createRoot(container!).render(createElement(BrowserFrozenPage, { page: { ...PAGE, area: AREA, viewport } }))
    );
    const area = container.querySelector<HTMLElement>('[data-frozen-page]')!;
    const image = area.querySelector('img')!;

    return { area, image };
}

afterEach(() => {
    container?.remove();
    container = undefined;
});

describe('frozen page', () => {
    it('fills the area the page had, and is for the eye only', async () => {
        const { area, image } = await render();
        expect(area.style.width).toBe('600px');
        expect(area.style.height).toBe('400px');
        expect(area.getAttribute('aria-hidden')).toBe('true');
        expect(image.getAttribute('src')).toBe(PAGE.image);
        expect(image.getAttribute('alt')).toBe('');
        expect([image.style.left, image.style.top, image.style.width, image.style.height]).toEqual([
            '0px',
            '0px',
            '600px',
            '400px',
        ]);
        // The page meets the toolbar with square corners.
        expect(image.hasAttribute('data-square-top')).toBe(true);
    });

    it('puts a page at a size of its own where the native page was, rounded on all four corners', async () => {
        const { image } = await render({ width: 300, height: 200, mobile: false, deviceScaleFactor: 1 });
        expect([image.style.left, image.style.top, image.style.width, image.style.height]).toEqual([
            '150px',
            '100px',
            '300px',
            '200px',
        ]);
        expect(image.hasAttribute('data-square-top')).toBe(false);
    });

    it('scales a size that is larger than the area down to fit, as the native page is', async () => {
        const { image } = await render({ width: 1200, height: 400, mobile: false, deviceScaleFactor: 1 });
        expect([image.style.width, image.style.height]).toEqual(['600px', '200px']);
        expect(image.style.top).toBe('100px');
    });
});
