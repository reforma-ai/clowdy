import { expect, test } from 'bun:test';

import { FrameWindow } from './frameWindow';

/** Runs frames of `bytes` over a link with this delay and rate, and reports the last two of `seconds`. */
function link(options: {
    roundTripMs: number;
    bytesPerSecond: number;
    bytes?: number;
    seconds?: number;
    fps?: number;
}) {
    const { roundTripMs, bytesPerSecond, bytes = 50_000, seconds = 10, fps = 30 } = options;
    let now = 0;
    const window = new FrameWindow(() => now);
    const coming: { sequence: number; at: number; sent: number }[] = [];
    let free = 0;
    let sequence = 0;
    let delivered = 0;
    let oldest = 0;
    let nextFrame = 0;
    for (; now < seconds * 1000; now++) {
        while (coming[0] && coming[0].at <= now) {
            const { sequence, sent } = coming.shift()!;
            expect(window.acknowledge(sequence)).toBe(true);
            if (now < (seconds - 2) * 1000) continue;
            delivered++;
            oldest = Math.max(oldest, now - sent);
        }
        if (now < nextFrame || !window.open) continue;
        window.sent(++sequence, bytes);
        free = Math.max(free, now) + (bytes / bytesPerSecond) * 1000;
        coming.push({ sequence, sent: now, at: free + roundTripMs });
        nextFrame = now + 1000 / fps;
    }
    return { fps: delivered / 2, oldest, limit: window.limit };
}

test.each([100, 300, 450])('a fast link gets the full rate at a %i ms round trip', roundTripMs => {
    expect(link({ roundTripMs, bytesPerSecond: 20_000_000 }).fps).toBeGreaterThan(27);
});

test('a slow link is kept busy without a growing queue', () => {
    // 10 of these frames a second fit.
    const { fps, oldest } = link({ roundTripMs: 100, bytesPerSecond: 500_000 });
    expect(fps).toBeGreaterThan(8);
    expect(oldest).toBeLessThan(500);
});

test('an acknowledgement settles the earlier frames and only those on their way', () => {
    const window = new FrameWindow(() => 0);
    for (const sequence of [2, 5, 9]) window.sent(sequence, 10);
    expect(window.open).toBe(false);
    expect(window.acknowledge(4)).toBe(false);
    expect(window.acknowledge(5)).toBe(true);
    expect(window.size).toBe(1);
    expect(window.acknowledge(2)).toBe(false);
    expect(window.open).toBe(true);
});

test('large frames close the window by their size', () => {
    const window = new FrameWindow(() => 0);
    window.sent(1, 1024 * 1024);
    expect(window.open).toBe(false);
});
