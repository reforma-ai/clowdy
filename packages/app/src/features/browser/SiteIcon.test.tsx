// @vitest-environment happy-dom
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { SiteIcon as SiteIconView } from './SiteIcon';
import { siteIcons } from './siteIcons';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The babel plugin that makes the app's components observers does not run under Vitest.
const SiteIcon = observer(SiteIconView);

const ICON = 'data:image/png;base64,iVBORw0KGgo=';
const OTHER = 'data:image/png;base64,AAAA';

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    localStorage.clear();
    siteIcons.clear();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    siteIcons.clear();
});

const draw = (url: string) =>
    act(async () => root.render(<SiteIcon url={url} fallback={<svg data-testid="fallback" />} />));
const image = () => container.querySelector<HTMLImageElement>('img[data-site-icon]');

it('draws the mark it was given for a site that was never opened', async () => {
    await draw('https://reforma.ai');

    expect([image(), container.querySelector('[data-testid="fallback"]') !== null]).toEqual([null, true]);
});

it('draws the icon of a site that was opened, and swaps the mark for it once it is learned', async () => {
    await draw('https://reforma.ai/docs');

    await act(async () => siteIcons.remember('https://reforma.ai', ICON));

    expect(image()?.getAttribute('src')).toBe(ICON);
    expect(image()?.getAttribute('aria-hidden')).toBe('true');
    expect(container.querySelector('[data-testid="fallback"]')).toBeNull();
});

it('goes back to the mark for an icon that does not load, and tries the next one that is learned', async () => {
    siteIcons.remember('https://reforma.ai', ICON);
    await draw('https://reforma.ai');

    await act(async () => image()!.dispatchEvent(new Event('error')));

    expect([image(), container.querySelector('[data-testid="fallback"]') !== null]).toEqual([null, true]);

    await act(async () => siteIcons.remember('https://reforma.ai', OTHER));

    expect(image()?.getAttribute('src')).toBe(OTHER);
});
