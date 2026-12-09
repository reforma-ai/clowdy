import { describe, expect, it } from 'vitest';

import { SPEECH_SAMPLE_RATE } from '../../../../shared/speech';
import { LiveTranscript, quietCut, WINDOW_SECONDS } from './liveTranscript';

const seconds = (value: number) => Math.round(value * SPEECH_SAMPLE_RATE);

function loud(length: number): Float32Array {
    return new Float32Array(seconds(length)).fill(0.5);
}

describe('LiveTranscript', () => {
    it('waits for a second of new audio before the next decode', () => {
        const transcript = new LiveTranscript();

        expect(transcript.next(loud(0.5))).toBeUndefined();

        const first = transcript.next(loud(1.2))!;

        expect(first).toEqual({ from: 0, to: seconds(1.2), freeze: false });
        transcript.accept(first, 'one');
        expect(transcript.next(loud(2))).toBeUndefined();
        expect(transcript.next(loud(2.3))).toEqual({ from: 0, to: seconds(2.3), freeze: false });
        expect(transcript.text).toBe('one');
    });

    it('freezes the start of the window once it passes the limit, at the quietest place', () => {
        const transcript = new LiveTranscript();
        const heard = loud(WINDOW_SECONDS + 3);

        // A pause 2 seconds before the window's end.
        heard.fill(0, seconds(WINDOW_SECONDS - 2), seconds(WINDOW_SECONDS - 1.8));

        const freeze = transcript.next(heard)!;

        expect(freeze.freeze).toBe(true);
        expect(freeze.to).toBeGreaterThan(seconds(WINDOW_SECONDS - 2));
        expect(freeze.to).toBeLessThan(seconds(WINDOW_SECONDS - 1.8));

        transcript.accept(freeze, 'frozen words');

        const tail = transcript.next(heard)!;

        expect(tail).toEqual({ from: freeze.to, to: heard.length, freeze: false });
        transcript.accept(tail, 'and the rest');
        expect(transcript.text).toBe('frozen words and the rest');
    });

    it('ignores an answer for a window that was frozen since', () => {
        const transcript = new LiveTranscript();
        const old = { from: 0, to: seconds(2), freeze: false };

        transcript.accept({ from: 0, to: seconds(10), freeze: true }, 'kept');
        transcript.accept(old, 'stale');
        expect(transcript.text).toBe('kept');
    });

    it('cuts at the window end when the audio has no quiet place', () => {
        const heard = loud(20);
        const cut = quietCut(heard, 0, seconds(WINDOW_SECONDS));

        expect(cut).toBeLessThanOrEqual(seconds(WINDOW_SECONDS));
        expect(cut).toBeGreaterThan(seconds(WINDOW_SECONDS - 4));
    });
});
