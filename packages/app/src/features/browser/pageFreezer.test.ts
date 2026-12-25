import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createPageFreezer, type FrozenPage } from './pageFreezer';

import type { BrowserBounds } from '../../bridge/browser';

const BOUNDS: BrowserBounds = { x: 400, y: 100, width: 300, height: 400 };

let frames: (() => void)[];

function flushFrames(): void {
    const pending = frames;
    frames = [];
    for (const frame of pending) frame();
}

function setup(freeze: (() => Promise<string | null>) | undefined, painting?: Promise<void>) {
    const events: string[] = [];
    const freezer = createPageFreezer({
        send: bounds => events.push(bounds ? 'shown' : 'hidden'),
        freeze:
            freeze &&
            (async () => {
                const image = await freeze();
                return image ? { image, area: BOUNDS } : null;
            }),
        show: (page: FrozenPage | null) => events.push(page ? `picture:${page.image}` : 'no picture'),
        painted: () => {
            events.push('painted');
            return painting ?? Promise.resolve();
        },
    });

    return { freezer, events };
}

beforeEach(() => {
    frames = [];
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
        frames.push(() => callback(0));
        return frames.length;
    });
});

describe('page freezer', () => {
    it('draws the page as a picture before the native page goes, and takes it away after the page is back', async () => {
        const { freezer, events } = setup(async () => 'data:image/png;base64,AA');
        freezer.update(BOUNDS, false);
        freezer.update(null, true);
        await vi.waitFor(() => expect(events).toContain('hidden'));
        expect(events).toEqual(['shown', 'picture:data:image/png;base64,AA', 'painted', 'hidden']);

        freezer.update(BOUNDS, false);
        expect(events.at(-1)).toBe('shown');
        flushFrames();
        expect(events.at(-1)).toBe('no picture');
    });

    it('takes one picture however many times the overlay is reported', async () => {
        const freeze = vi.fn(async () => 'data:image/png;base64,AA');
        const { freezer, events } = setup(freeze);
        freezer.update(BOUNDS, false);
        freezer.update(null, true);
        await vi.waitFor(() => expect(events).toContain('hidden'));
        freezer.update(null, true);
        freezer.update(null, true);
        expect(freeze).toHaveBeenCalledTimes(1);
        expect(events.filter(event => event === 'hidden')).toHaveLength(1);
    });

    it('hides the page as before when there is no picture to be had', async () => {
        const { freezer, events } = setup(async () => null);
        freezer.update(BOUNDS, false);
        freezer.update(null, true);
        await vi.waitFor(() => expect(events).toContain('hidden'));
        expect(events).toEqual(['shown', 'hidden']);
    });

    it('hides the page when taking the picture fails, or the shell cannot take one', async () => {
        const failing = setup(async () => {
            throw new Error('no capture');
        });
        failing.freezer.update(BOUNDS, false);
        failing.freezer.update(null, true);
        await vi.waitFor(() => expect(failing.events).toContain('hidden'));
        expect(failing.events).toEqual(['shown', 'hidden']);

        const old = setup(undefined);
        old.freezer.update(BOUNDS, false);
        old.freezer.update(null, true);
        expect(old.events).toEqual(['shown', 'hidden']);
    });

    it('takes no picture of a page that is not on screen', () => {
        const freeze = vi.fn(async () => 'data:image/png;base64,AA');
        const { freezer, events } = setup(freeze);
        freezer.update(null, true);
        expect(freeze).not.toHaveBeenCalled();
        expect(events).toEqual(['hidden']);
    });

    it('drops a picture that arrives after the overlay is gone', async () => {
        let resolve: (image: string | null) => void = () => undefined;
        const { freezer, events } = setup(() => new Promise(done => (resolve = done)));
        freezer.update(BOUNDS, false);
        freezer.update(null, true);
        // The tooltip left while the picture was being taken: the page never went.
        freezer.update(BOUNDS, false);
        resolve('data:image/png;base64,AA');
        await Promise.resolve();
        await Promise.resolve();
        flushFrames();
        expect(events).toEqual(['shown', 'shown']);
    });

    it('clears the picture after restoring the page even if painting has not finished', async () => {
        const { promise, resolve } = Promise.withResolvers<void>();
        const { freezer, events } = setup(async () => 'data:image/png;base64,AA', promise);
        freezer.update(BOUNDS, false);
        freezer.update(null, true);
        await vi.waitFor(() => expect(events).toContain('painted'));
        freezer.update(BOUNDS, false);
        flushFrames();
        resolve();
        await promise;
        expect(events.slice(-2)).toEqual(['shown', 'no picture']);
    });

    it('clears the picture after two bounds updates in the same frame', async () => {
        const { freezer, events } = setup(async () => 'data:image/png;base64,AA');
        freezer.update(BOUNDS, false);
        freezer.update(null, true);
        await vi.waitFor(() => expect(events).toContain('hidden'));
        freezer.update(BOUNDS, false);
        freezer.update({ ...BOUNDS, width: 320 }, false);
        flushFrames();
        expect(events.slice(-2)).toEqual(['shown', 'no picture']);
    });

    it('lets the picture go with the page when the panel closes behind an overlay', async () => {
        const { freezer, events } = setup(async () => 'data:image/png;base64,AA');
        freezer.update(BOUNDS, false);
        freezer.update(null, true);
        await vi.waitFor(() => expect(events).toContain('hidden'));
        freezer.update(null, false);
        flushFrames();
        expect(events.slice(-2)).toEqual(['hidden', 'no picture']);
    });

    it('takes away the picture of an overlay that was outlived when the next one gets none', async () => {
        const pictures = [Promise.resolve('data:image/png;base64,AA'), Promise.resolve(null)];
        const { freezer, events } = setup(() => pictures.shift()!);
        freezer.update(BOUNDS, false);
        freezer.update(null, true);
        await vi.waitFor(() => expect(events).toContain('hidden'));
        // The overlay goes, and another one covers the page in the frame before the picture would have been taken away.
        freezer.update(BOUNDS, false);
        freezer.update(null, true);
        await vi.waitFor(() => expect(events.filter(event => event === 'hidden')).toHaveLength(2));
        flushFrames();
        expect(events.at(-2)).toBe('no picture');
        expect(events.at(-1)).toBe('hidden');
    });

    it('stops drawing when it is stopped', async () => {
        let resolve: (image: string | null) => void = () => undefined;
        const { freezer, events } = setup(() => new Promise(done => (resolve = done)));
        freezer.update(BOUNDS, false);
        freezer.update(null, true);
        freezer.stop();
        resolve('data:image/png;base64,AA');
        await Promise.resolve();
        await Promise.resolve();
        expect(events).toEqual(['shown', 'no picture']);
        freezer.update(BOUNDS, false);
        expect(events).toEqual(['shown', 'no picture']);
    });
});
