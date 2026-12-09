import { SPEECH_SAMPLE_RATE } from '../../../../shared/speech';

/**
 * Live preview: Silero decisions select speech regions and a pause freezes each completed phrase. Older shells without
 * the detector retain rolling previews. The final draft always gets the decode of the full recording.
 */

/** The longest stretch of audio one live decode takes, in seconds: about 30 ms of decoding per second of audio on an M-series Mac. */
export const WINDOW_SECONDS = 15;

/** How far back from the window's end the cut looks for a quiet place, in seconds. */
const SEARCH_SECONDS = 4;

/** The loudness windows compared while looking for that place, in seconds. */
const QUIET_WINDOW_SECONDS = 0.1;

/** The least new audio worth another decode, in seconds. */
export const MIN_NEW_SECONDS = 1;

const VOICE_FRAME_SAMPLES = 512;
const PRE_ROLL_SAMPLES = VOICE_FRAME_SAMPLES * 12;
const TAIL_SAMPLES = VOICE_FRAME_SAMPLES * 10;
const PAUSE_SAMPLES = VOICE_FRAME_SAMPLES * 20;

interface SpeechRegion {
    from: number;
    to: number;
    ended: boolean;
}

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

    private scanned = 0;
    private regions: SpeechRegion[] = [];
    private active: SpeechRegion | undefined;
    private voiced = 0;
    private lastVoice = 0;

    constructor(private readonly gated = false) {}

    /** Chronological Silero decisions for 512-sample frames. No audio is rescanned. */
    observe(from: number, decisions: readonly boolean[]): void {
        if (from !== this.scanned) throw new Error('Voice activity frames are out of order');
        for (const speech of decisions) {
            this.scanned += VOICE_FRAME_SAMPLES;
            const end = this.scanned;
            if (speech) {
                this.voiced++;
                this.lastVoice = end;
                if (!this.active && this.voiced >= 2) {
                    this.active = { from: Math.max(this.start, end - PRE_ROLL_SAMPLES), to: end, ended: false };
                    this.regions.push(this.active);
                }
            } else this.voiced = 0;
            if (this.active) {
                this.active.to = Math.min(end, this.lastVoice + TAIL_SAMPLES);
                if (end - this.lastVoice >= PAUSE_SAMPLES) {
                    this.active.ended = true;
                    this.active = undefined;
                }
            }
        }
    }

    get text(): string {
        return [...this.frozen, this.tail]
            .map(text => text.trim())
            .filter(Boolean)
            .join(' ');
    }

    /** The next decode for the `heard` samples so far, or nothing when there is not enough new audio. */
    next(heard: Float32Array): LiveRequest | undefined {
        if (this.gated) {
            const region = this.regions[0];
            if (!region) return undefined;
            this.start = Math.max(this.start, region.from);
            const limit = this.start + WINDOW_SECONDS * SPEECH_SAMPLE_RATE;
            const to = region.to > limit ? quietCut(heard, this.start, limit) : region.to;
            const freeze = region.ended || to < region.to;
            if (!freeze && to - Math.max(this.decoded, this.start) < MIN_NEW_SECONDS * SPEECH_SAMPLE_RATE)
                return undefined;
            return { from: this.start, to, freeze };
        }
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
            const region = this.regions[0];
            if (region && region.ended && request.to >= region.to) this.regions.shift();
            this.decoded = request.to;

            return;
        }

        this.tail = text;
        this.decoded = request.to;
    }
}
