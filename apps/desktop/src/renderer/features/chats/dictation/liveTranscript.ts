import { SPEECH_SAMPLE_RATE } from '../../../../shared/speech';

/**
 * Live text while recording (experimental, CLO-721): the recognizer is offline, so the words heard so far are decoded again and again from what the
 * microphone gave. Each decode is bounded: only the audio since the last frozen place is sent, and once that passes `WINDOW_SECONDS` its first part,
 * cut at a quiet place, is decoded one last time and its text frozen. The text is provisional: the draft gets the decode of the whole recording.
 */

/** The longest stretch of audio one live decode takes, in seconds: about 30 ms of decoding per second of audio on an M-series Mac. */
export const WINDOW_SECONDS = 15;

/** How far back from the window's end the cut looks for a quiet place, in seconds. */
const SEARCH_SECONDS = 4;

/** The loudness windows compared while looking for that place, in seconds. */
const QUIET_WINDOW_SECONDS = 0.1;

/** The least new audio worth another decode, in seconds. */
export const MIN_NEW_SECONDS = 1;

/** One decode the live text asks for: the samples from `from` to `to` of what was heard. `freeze` keeps its text for good. */
export interface LiveRequest {
    from: number;
    to: number;
    freeze: boolean;
}

/** The quietest place in the last `SEARCH_SECONDS` before `end`, between `start` and `end`: where a cut falls between words. */
export function quietCut(samples: Float32Array, start: number, end: number): number {
    const window = Math.max(1, Math.floor(QUIET_WINDOW_SECONDS * SPEECH_SAMPLE_RATE));
    const floor = Math.max(start + window, end - Math.floor(SEARCH_SECONDS * SPEECH_SAMPLE_RATE));
    let cut = end;
    let quietest = Number.POSITIVE_INFINITY;

    for (let stop = end; stop - window >= floor; stop -= window) {
        let energy = 0;

        for (let index = stop - window; index < stop; index++) energy += samples[index]! * samples[index]!;

        if (energy < quietest) {
            quietest = energy;
            cut = stop - Math.floor(window / 2);
        }
    }

    return cut;
}

/** The provisional text of one recording, and what to decode next. */
export class LiveTranscript {
    /** The texts of the parts that will not be decoded again. */
    private frozen: string[] = [];
    /** The text of the audio after the last frozen part, as the last decode heard it. */
    private tail = '';
    /** Where the audio after the frozen parts starts, in samples. */
    private start = 0;
    /** How far the last decode reached, in samples. */
    private decoded = 0;

    get text(): string {
        return [...this.frozen, this.tail]
            .map(text => text.trim())
            .filter(Boolean)
            .join(' ');
    }

    /** The next decode for the `heard` samples so far, or nothing when there is not enough new audio. */
    next(heard: Float32Array): LiveRequest | undefined {
        const window = WINDOW_SECONDS * SPEECH_SAMPLE_RATE;

        if (heard.length - this.start > window) {
            const to = quietCut(heard, this.start, this.start + window);

            return { from: this.start, to, freeze: true };
        }

        if (heard.length - this.decoded < MIN_NEW_SECONDS * SPEECH_SAMPLE_RATE) return undefined;

        return { from: this.start, to: heard.length, freeze: false };
    }

    /** Takes the text of `request`. A request older than the current window (its part was frozen since) changes nothing. */
    accept(request: LiveRequest, text: string): void {
        if (request.from !== this.start) return;

        if (request.freeze) {
            this.frozen.push(text);
            this.tail = '';
            this.start = request.to;
            this.decoded = request.to;

            return;
        }

        this.tail = text;
        this.decoded = request.to;
    }
}
