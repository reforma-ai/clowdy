import { describe, expect, it, vi } from 'vitest';

import { loadBrowserFavicon } from './browserFavicon';

import type { Session } from 'electron';

function sessionWith(fetch: typeof globalThis.fetch): Session {
    return { fetch } as unknown as Session;
}

describe('browser favicons', () => {
    it('makes a site icon available to the app as a local image', async () => {
        const fetch = vi.fn(
            async () => new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/png' } })
        );
        expect(
            await loadBrowserFavicon(sessionWith(fetch), ['https://example.com/icon.png'], new AbortController().signal)
        ).toBe('data:image/png;base64,AQID');
    });

    it('skips unsafe URLs and oversized images, trying another icon', async () => {
        const fetch = vi.fn(async (url: string | URL | Request) =>
            String(url).endsWith('large')
                ? new Response(new Uint8Array(512 * 1024 + 1), { headers: { 'content-type': 'image/png' } })
                : new Response(new Uint8Array([4]), { headers: { 'content-type': 'image/png' } })
        );
        const icon = await loadBrowserFavicon(
            sessionWith(fetch),
            ['file:///etc/passwd', 'https://example.com/large', 'https://example.com/small'],
            new AbortController().signal
        );
        expect(icon).toBe('data:image/png;base64,BA==');
        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it('stops reading a response that is not an image', async () => {
        const cancel = vi.fn();
        const fetch = vi.fn(
            async () => new Response(new ReadableStream({ cancel }), { headers: { 'content-type': 'text/html' } })
        );
        expect(
            await loadBrowserFavicon(sessionWith(fetch), ['https://example.com/icon'], new AbortController().signal)
        ).toBeUndefined();
        expect(cancel).toHaveBeenCalledOnce();
    });

    it('does not publish a response after navigation cancels it', async () => {
        const controller = new AbortController();
        const fetch = vi.fn(async () => {
            controller.abort();
            throw new Error('aborted');
        });
        expect(
            await loadBrowserFavicon(sessionWith(fetch), ['https://example.com/icon'], controller.signal)
        ).toBeUndefined();
    });
});
