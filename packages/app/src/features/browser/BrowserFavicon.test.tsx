// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { BrowserFavicon } from './BrowserFavicon';

let host: HTMLDivElement;
let root: Root;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
});

afterEach(() => {
    act(() => root.unmount());
    host.remove();
});

const shown = () => [
    host.querySelector('img')?.getAttribute('src') ?? null,
    host.querySelector('[data-placeholder]') !== null,
];

it('shows the icon of the page, and a diamond when the page has none', () => {
    act(() => root.render(<BrowserFavicon src="https://a.test/icon.png" />));
    expect(shown()).toEqual(['https://a.test/icon.png', false]);

    act(() => root.render(<BrowserFavicon />));
    expect(shown()).toEqual([null, true]);
});

it('falls back to the diamond when the icon does not load, and tries the next one that comes', () => {
    act(() => root.render(<BrowserFavicon src="https://a.test/broken.png" />));
    act(() => {
        host.querySelector('img')!.dispatchEvent(new Event('error'));
    });
    expect(shown()).toEqual([null, true]);

    act(() => root.render(<BrowserFavicon src="https://a.test/other.png" />));
    expect(shown()).toEqual(['https://a.test/other.png', false]);
});
