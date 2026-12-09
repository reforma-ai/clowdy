import { SPEECH_SAMPLE_RATE } from '../../../../shared/speech';

/** The quietest level the meter shows, in dB below full scale: anything under it reads as silence. */
const FLOOR_DB = -60;

/** How much of the previous level a new reading keeps, so the meter moves smoothly instead of flickering. */
const SMOOTHING = 0.6;

/** The root mean square of a window of samples: how loud it is, from 0 (silence) to 1 (full scale). */
export function rms(samples: Float32Array): number {
    if (samples.length === 0) return 0;

    let sum = 0;

    for (const sample of samples) sum += sample * sample;

    return Math.sqrt(sum / samples.length);
}

/** A loudness as the meter shows it, from 0 to 1 on a decibel scale, so speech fills the bar and room noise barely moves it. */
export function levelOf(loudness: number): number {
    if (loudness <= 0) return 0;

    const db = 20 * Math.log10(loudness);

    return Math.min(1, Math.max(0, (db - FLOOR_DB) / -FLOOR_DB));
}

/** The next level of the meter: a rise shows at once, a fall eases out. */
export function smoothLevel(previous: number, next: number): number {
    return next >= previous ? next : previous * SMOOTHING + next * (1 - SMOOTHING);
}

/** Elapsed time as `m:ss`. */
export function formatElapsed(seconds: number): string {
    const whole = Math.max(0, Math.floor(seconds));

    return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

/** The part of an `AudioBuffer` the conversion reads. */
export interface DecodedAudio {
    readonly numberOfChannels: number;
    readonly sampleRate: number;
    readonly length: number;
    getChannelData: (channel: number) => Float32Array;
}

/** The average of every channel: one channel of the same length and rate. */
export function downmix(audio: DecodedAudio): Float32Array<ArrayBuffer> {
    const mono = new Float32Array(audio.length);
    const channels = audio.numberOfChannels;

    if (channels === 0) return mono;

    for (let channel = 0; channel < channels; channel++) {
        const data = audio.getChannelData(channel);

        for (let index = 0; index < mono.length; index++) mono[index]! += data[index]!;
    }

    if (channels > 1) for (let index = 0; index < mono.length; index++) mono[index]! /= channels;

    return mono;
}

/** The part of `OfflineAudioContext` the resampling uses, so a test can give its own. */
export interface OfflineRenderer {
    createBuffer: (channels: number, length: number, sampleRate: number) => AudioBuffer;
    createBufferSource: () => AudioBufferSourceNode;
    readonly destination: AudioNode;
    startRendering: () => Promise<AudioBuffer>;
}

export type CreateOfflineRenderer = (channels: number, length: number, sampleRate: number) => OfflineRenderer;

const browserOfflineRenderer: CreateOfflineRenderer = (channels, length, sampleRate) =>
    new OfflineAudioContext(channels, length, sampleRate);

/**
 * The clip as the recognizer takes it: one channel at `SPEECH_SAMPLE_RATE`. The channels are averaged here; the rate is changed by an
 * `OfflineAudioContext`, which filters before it drops samples, so the result does not alias.
 */
export async function toSpeechSamples(
    audio: DecodedAudio,
    createRenderer: CreateOfflineRenderer = browserOfflineRenderer
): Promise<Float32Array> {
    const mono = downmix(audio);

    if (audio.sampleRate === SPEECH_SAMPLE_RATE || mono.length === 0) return mono;

    const length = Math.max(1, Math.ceil((mono.length * SPEECH_SAMPLE_RATE) / audio.sampleRate));
    const renderer = createRenderer(1, length, SPEECH_SAMPLE_RATE);
    const buffer = renderer.createBuffer(1, mono.length, audio.sampleRate);

    buffer.copyToChannel(mono, 0);

    const source = renderer.createBufferSource();

    source.buffer = buffer;
    source.connect(renderer.destination);
    source.start();

    const rendered = await renderer.startRendering();

    return rendered.getChannelData(0).slice(0, length);
}
