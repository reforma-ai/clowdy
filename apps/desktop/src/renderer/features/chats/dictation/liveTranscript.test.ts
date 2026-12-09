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

describe('speech-gated preview', () => {
    it('skips non-speech, freezes a phrase after a pause, and resumes without duplicating it', () => {
        const transcript = new LiveTranscript(true);
        const audio = loud(8);
        transcript.observe(0, Array(32).fill(false));
        expect(transcript.next(audio)).toBeUndefined();
        transcript.observe(16384, Array(32).fill(true));
        const partial = transcript.next(audio)!;
        transcript.accept(partial, 'first');
        transcript.observe(32768, Array(32).fill(false));
        const phrase = transcript.next(audio)!;
        expect(phrase.freeze).toBe(true);
        expect(phrase.to - phrase.from).toBeLessThan(seconds(2));
        transcript.accept(phrase, 'first phrase');
        transcript.observe(49152, Array(32).fill(false));
        expect(transcript.next(audio)).toBeUndefined();
        expect(transcript.text).toBe('first phrase');
        transcript.observe(65536, Array(32).fill(true));
        transcript.observe(81920, Array(32).fill(false));
        const resumed = transcript.next(audio)!;
        expect(resumed.from).toBeGreaterThan(phrase.to);
        transcript.accept(resumed, 'second phrase');
        expect(transcript.text).toBe('first phrase second phrase');
    });

    it('keeps long speech windows bounded and never revisits the frozen prefix', () => {
        const transcript = new LiveTranscript(true);
        transcript.observe(0, Array(1000).fill(true));
        const first = transcript.next(loud(32))!;
        expect(first.from).toBe(0);
        expect(first.to).toBeLessThanOrEqual(seconds(15));
        expect(first.freeze).toBe(true);
        transcript.accept(first, 'prefix');
        const second = transcript.next(loud(32))!;
        expect(second.from).toBe(first.to);
        expect(second.to - second.from).toBeLessThanOrEqual(seconds(15));
        expect(second.freeze).toBe(true);
        transcript.accept(second, 'next');
        expect(transcript.text).toBe('prefix next');
    });

    it('rejects reordered detector output instead of joining unrelated audio', () => {
        const transcript = new LiveTranscript(true);
        expect(() => transcript.observe(512, [true])).toThrow();
        expect(transcript.text).toBe('');
    });
});
