import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { hasExternalLinkOpener, openExternalUrl, registerExternalLinkOpener } from '../src/externalLink';

const open = vi.fn();
let unregister: () => void = () => undefined;

beforeEach(() => vi.stubGlobal('window', { open }));

afterEach(() => {
    unregister();
    open.mockReset();
    vi.unstubAllGlobals();
});

it('opens a window of the browser, named as the caller asks', () => {
    openExternalUrl('https://example.com/');
    openExternalUrl('mailto:someone@example.com', { target: 'preferred', features: 'noopener' });

    expect(open.mock.calls).toEqual([
        ['https://example.com/', '_blank', 'noopener,noreferrer'],
        ['mailto:someone@example.com', 'preferred', 'noopener'],
    ]);
});

it.each(['javascript:alert(1)', 'file:///etc/passwd', 'intent://x', '/settings', ''])('ignores %j', url => {
    const opener = vi.fn();
    openExternalUrl(url);
    unregister = registerExternalLinkOpener(opener);
    openExternalUrl(url);

    expect([open.mock.calls, opener.mock.calls]).toEqual([[], []]);
});

it('goes through the registered opener until it is taken away', () => {
    const opener = vi.fn();
    unregister = registerExternalLinkOpener(opener);
    openExternalUrl('https://example.com/');
    expect(opener).toHaveBeenCalledExactlyOnceWith('https://example.com/');
    expect(open).not.toHaveBeenCalled();

    unregister();
    expect(hasExternalLinkOpener()).toBe(false);
});

it('falls back to a window when the opener fails', async () => {
    unregister = registerExternalLinkOpener(() => Promise.reject(new Error('No browser')));
    openExternalUrl('https://example.com/');

    await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
});

it('keeps a newer opener when an older one is taken away', () => {
    const removeOld = registerExternalLinkOpener(vi.fn());
    const opener = vi.fn();
    unregister = registerExternalLinkOpener(opener);
    removeOld();
    openExternalUrl('https://example.com/');

    expect(opener).toHaveBeenCalledOnce();
});
