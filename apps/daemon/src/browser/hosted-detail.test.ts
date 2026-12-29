import { expect, test } from 'bun:test';
import { MAX_HOSTED_BROWSER_JPEG_LENGTH } from '@clowdy/protocol';

import { waitFor } from '../../test/helpers';
import { HostedTab } from './hosted-tab';

import type { HostedTabPipe } from './cdp-pipe';

const URL = 'https://example.test/';

/** A tab of 700×500 with a viewer that reads every picture. */
async function watched(size = { width: 700, height: 500 }) {
    const casts: Record<string, unknown>[] = [];
    const pipe = {
        stopped: new AbortController().signal,
        onEvent: undefined as HostedTabPipe['onEvent'],
        send: async (method: string, params: Record<string, unknown>) => {
            if (method === 'Page.startScreencast') casts.push(params);
            return method === 'Page.getNavigationHistory' ? { currentIndex: 0, entries: [{ id: 1, url: URL }] } : {};
        },
        optional: async () => ({}),
        close: async () => undefined,
    };
    const tab = new HostedTab(pipe as unknown as HostedTabPipe, 'tab', 'ours', '156', {
        desktop: true,
        url: URL,
        size: { ...size, viewport: null },
    });
    const viewer = new AbortController();
    const stream = await tab.stream(viewer.signal, {}, () => undefined);
    const shown: string[] = [];
    const reading = (async () => {
        for await (const frame of stream) shown.push(frame.data.toString());
    })();
    return {
        shown,
        cast: () => casts.at(-1),
        casts: () => casts.length,
        paint: (data: string) =>
            pipe.onEvent?.(
                'Page.screencastFrame',
                {
                    sessionId: 1,
                    data,
                    metadata: {
                        pageScaleFactor: 1,
                        deviceWidth: size.width,
                        deviceHeight: size.height,
                        scrollOffsetX: 0,
                        scrollOffsetY: 0,
                        timestamp: (Date.now() + 5) / 1000,
                    },
                },
                'ours'
            ),
        async stop() {
            viewer.abort();
            await reading;
        },
    };
}
const picture = (name: string) => Buffer.from(name).toString('base64');
const SHARP = { maxWidth: 1400, maxHeight: 1000, quality: 85 };
const LIGHT = { maxWidth: 1050, maxHeight: 750, quality: 65 };

test('a page is sharp while still, lighter while it moves, and sharp again after', async () => {
    const page = await watched();
    try {
        expect(page.cast()).toMatchObject(SHARP);
        for (let i = 0; i < 3; i++) page.paint(picture(`click ${i}`));
        expect(page.casts()).toBe(1);
        page.paint(picture('moving'));
        await waitFor(() => page.casts() === 2, 'the lighter capture');
        expect(page.cast()).toMatchObject(LIGHT);
        // It goes on for longer than a still page waits.
        for (let i = 0; i < 8; i++) {
            page.paint(picture(`moving ${i}`));
            await Bun.sleep(50);
        }
        expect(page.casts()).toBe(2);
        await waitFor(() => page.casts() === 3, 'the sharp capture');
        expect(page.cast()).toMatchObject(SHARP);
        page.paint(picture('still'));
        await waitFor(() => page.shown.at(-1) === 'still', 'the sharp picture');
        await Bun.sleep(350);
        expect(page.casts()).toBe(3);
    } finally {
        await page.stop();
    }
});

test('a picture too large to send comes with less detail, and stays so while the page is still', async () => {
    const page = await watched();
    try {
        page.paint('A'.repeat(MAX_HOSTED_BROWSER_JPEG_LENGTH + 4));
        await waitFor(() => page.casts() === 2, 'the next detail');
        expect(page.cast()).toMatchObject(LIGHT);
        page.paint(picture('fits'));
        await waitFor(() => page.shown.at(-1) === 'fits', 'the smaller picture');
        await Bun.sleep(350);
        expect(page.casts()).toBe(2);
    } finally {
        await page.stop();
    }
});

test('a large page keeps its shape within the pixel budget', async () => {
    const page = await watched({ width: 2000, height: 1500 });
    try {
        const { maxWidth, maxHeight } = page.cast() as { maxWidth: number; maxHeight: number };
        expect(maxWidth * maxHeight).toBeLessThanOrEqual(4_010_000);
        expect(maxWidth / maxHeight).toBeCloseTo(4 / 3, 2);
    } finally {
        await page.stop();
    }
});
