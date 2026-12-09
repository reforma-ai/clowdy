import { describe, expect, it, vi } from 'vitest';

import { SPEECH_SAMPLE_RATE } from '../../../../shared/speech';
import { downmix, formatElapsed, levelOf, rms, smoothLevel, toSpeechSamples } from './audio';

import type { DecodedAudio, OfflineRenderer } from './audio';

function decoded(channels: number[][], sampleRate: number): DecodedAudio {
    return {
        numberOfChannels: channels.length,
        sampleRate,
        length: channels[0]?.length ?? 0,
        getChannelData: channel => Float32Array.from(channels[channel]!),
    };
}

/** An offline context that records what it was asked to render and renders a ramp of the length it was made with. */
function fakeRenderer() {
    const calls: { channels: number; length: number; sampleRate: number; input?: Float32Array; started: boolean }[] =
        [];
    const create = (channels: number, length: number, sampleRate: number): OfflineRenderer => {
        const call = { channels, length, sampleRate, input: undefined as Float32Array | undefined, started: false };
        const source = { buffer: null as unknown, connect: vi.fn(), start: () => (call.started = true) };

        calls.push(call);

        return {
            createBuffer: (_channels, bufferLength) =>
                ({
                    copyToChannel: (data: Float32Array) => {
                        call.input = Float32Array.from(data.subarray(0, bufferLength));
                    },
                }) as unknown as AudioBuffer,
            createBufferSource: () => source as unknown as AudioBufferSourceNode,
            destination: {} as AudioNode,
            startRendering: async () =>
                ({
                    getChannelData: () => Float32Array.from({ length: length + 3 }, (_, index) => index),
                }) as unknown as AudioBuffer,
        };
    };

    return { calls, create };
}

describe('level', () => {
    it('measures the root mean square of a window', () => {
        expect(rms(new Float32Array())).toBe(0);
        expect(rms(Float32Array.from([0.5, -0.5, 0.5, -0.5]))).toBeCloseTo(0.5);
        expect(rms(Float32Array.from([1, 0, 0, 0]))).toBeCloseTo(0.5);
    });

    it('maps loudness to a 0..1 meter on a decibel scale', () => {
        expect(levelOf(0)).toBe(0);
        expect(levelOf(0.0001)).toBe(0);
        expect(levelOf(1)).toBe(1);
        expect(levelOf(2)).toBe(1);
        expect(levelOf(0.001)).toBeCloseTo(0, 5);
        expect(levelOf(0.031_622_8)).toBeCloseTo(0.5, 3);
    });

    it('rises at once and eases out', () => {
        expect(smoothLevel(0.2, 0.8)).toBe(0.8);
        expect(smoothLevel(0.8, 0)).toBeCloseTo(0.48);
        expect(smoothLevel(0.48, 0)).toBeLessThan(0.48);
    });
});

describe('formatElapsed', () => {
    it('writes m:ss', () => {
        expect(formatElapsed(0)).toBe('0:00');
        expect(formatElapsed(9.9)).toBe('0:09');
        expect(formatElapsed(61)).toBe('1:01');
        expect(formatElapsed(120)).toBe('2:00');
        expect(formatElapsed(-3)).toBe('0:00');
    });
});

describe('downmix', () => {
    it('averages the channels', () => {
        expect(
            Array.from(
                downmix(
                    decoded(
                        [
                            [1, 0.5, -1],
                            [0, 0.5, 1],
                        ],
                        48_000
                    )
                )
            )
        ).toEqual([0.5, 0.5, 0]);
    });

    it('keeps a mono clip as it is', () => {
        expect(Array.from(downmix(decoded([[0.25, -0.25]], 48_000)))).toEqual([0.25, -0.25]);
    });

    it('gives nothing for a clip without channels', () => {
        expect(
            downmix({ numberOfChannels: 0, sampleRate: 48_000, length: 0, getChannelData: () => new Float32Array() })
        ).toHaveLength(0);
    });
});

describe('toSpeechSamples', () => {
    it('renders the downmixed clip into one channel at 16 kHz, as long as the clip lasts', async () => {
        const renderer = fakeRenderer();
        const stereo = decoded([Array(48_000).fill(0.5), Array(48_000).fill(-0.25)], 48_000);
        const samples = await toSpeechSamples(stereo, renderer.create);

        expect(renderer.calls).toHaveLength(1);
        expect(renderer.calls[0]).toMatchObject({
            channels: 1,
            length: 16_000,
            sampleRate: SPEECH_SAMPLE_RATE,
            started: true,
        });
        expect(renderer.calls[0]!.input).toHaveLength(48_000);
        expect(renderer.calls[0]!.input![0]).toBeCloseTo(0.125);
        // Whatever the renderer gives back past the clip's length is cut.
        expect(samples).toHaveLength(16_000);
    });

    it('rounds a length that does not divide evenly up', async () => {
        const renderer = fakeRenderer();

        await toSpeechSamples(decoded([Array(44_101).fill(0)], 44_100), renderer.create);

        expect(renderer.calls[0]!.length).toBe(16_001);
    });

    it('skips the renderer when the clip is already mono at 16 kHz', async () => {
        const renderer = fakeRenderer();
        const samples = await toSpeechSamples(decoded([[0.1, 0.2, 0.3]], SPEECH_SAMPLE_RATE), renderer.create);

        expect(renderer.calls).toHaveLength(0);
        expect(Array.from(samples).map(value => Number(value.toFixed(3)))).toEqual([0.1, 0.2, 0.3]);
    });

    it('averages the channels of a 16 kHz stereo clip without rendering', async () => {
        const renderer = fakeRenderer();
        const samples = await toSpeechSamples(
            decoded(
                [
                    [1, 1],
                    [0, 0],
                ],
                SPEECH_SAMPLE_RATE
            ),
            renderer.create
        );

        expect(renderer.calls).toHaveLength(0);
        expect(Array.from(samples)).toEqual([0.5, 0.5]);
    });
});
