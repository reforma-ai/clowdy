import { describe, expect, test } from 'vitest';

import { joinPieces, splitClip } from './clip';

const RATE = 1000;

/** A clip of `seconds` that is loud everywhere except the quiet ranges given in seconds. */
function clipWith(seconds: number, quiet: readonly [number, number][] = []): Float32Array {
    return new Float32Array(seconds * RATE).map((_, index) =>
        quiet.some(([from, to]) => index >= from * RATE && index < to * RATE) ? 0 : 0.5 * Math.sin(index)
    );
}

describe('splitClip', () => {
    test('returns a clip within the limit whole', () => {
        const clip = clipWith(30);
        const pieces = splitClip(clip, RATE, 30);

        expect(pieces).toHaveLength(1);
        expect(pieces[0]).toHaveLength(clip.length);
    });

    test('cuts at the quiet place before the limit', () => {
        const pieces = splitClip(clipWith(50, [[27, 27.4]]), RATE, 30);

        expect(pieces).toHaveLength(2);

        const cut = pieces[0]!.length / RATE;

        expect(cut).toBeGreaterThanOrEqual(27);
        expect(cut).toBeLessThanOrEqual(27.4);
    });

    test('keeps every sample, and no piece is over the limit', () => {
        const clip = clipWith(120);
        const pieces = splitClip(clip, RATE, 30);

        expect(pieces.reduce((total, piece) => total + piece.length, 0)).toBe(clip.length);
        expect(pieces.every(piece => piece.length <= 30 * RATE)).toBe(true);
        expect(pieces.length).toBeGreaterThanOrEqual(4);
    });
});

test('joinPieces drops empty pieces and joins with single spaces', () => {
    expect(joinPieces([' Hello there. ', '', '  How are you? '])).toBe('Hello there. How are you?');
    expect(joinPieces([])).toBe('');
});
