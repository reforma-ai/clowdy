import { describe, expect, it, vi } from 'vitest';

import { decodeClip, MICROPHONE_CONSTRAINTS, openRecording } from './recorder';

import type { RecorderEnvironment } from './recorder';

/** A microphone, an audio graph and a recorder in memory, with what was opened and what was closed. */
function fakeEnvironment(options: { failAnalyser?: boolean } = {}) {
    const tracks = [{ stop: vi.fn() }, { stop: vi.fn() }];
    const stream = { getTracks: () => tracks } as unknown as MediaStream;
    const context = {
        state: 'running' as AudioContextState,
        close: vi.fn(async () => {
            context.state = 'closed';
        }),
        createAnalyser: () => {
            if (options.failAnalyser) throw new Error('No audio graph');

            return {
                fftSize: 0,
                getFloatTimeDomainData: (frame: Float32Array) => frame.fill(0.5),
            };
        },
        createMediaStreamSource: () => ({ connect: vi.fn() }),
    };
    const listeners = new Map<string, ((event: unknown) => void)[]>();
    const recorder = {
        state: 'inactive' as RecordingState,
        mimeType: 'audio/webm',
        addEventListener: (type: string, listener: (event: unknown) => void) => {
            listeners.set(type, [...(listeners.get(type) ?? []), listener]);
        },
        start: vi.fn(() => {
            recorder.state = 'recording';
        }),
        stop: vi.fn(() => {
            recorder.state = 'inactive';
            for (const listener of listeners.get('dataavailable') ?? []) listener({ data: new Blob(['clip']) });
            for (const listener of listeners.get('stop') ?? []) listener({});
        }),
    };
    const environment: RecorderEnvironment = {
        getUserMedia: vi.fn(async () => stream),
        createAudioContext: () => context as unknown as AudioContext,
        createMediaRecorder: () => recorder as unknown as MediaRecorder,
    };

    return { environment, tracks, context, recorder };
}

describe('openRecording', () => {
    it('asks for the microphone only, with the voice clean-up on', async () => {
        const fake = fakeEnvironment();

        await openRecording(fake.environment);

        expect(fake.environment.getUserMedia).toHaveBeenCalledWith(MICROPHONE_CONSTRAINTS);
        expect(MICROPHONE_CONSTRAINTS).toEqual({
            audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
            video: false,
        });
        expect(fake.recorder.start).toHaveBeenCalled();
    });

    it('reads a level from the analyser', async () => {
        const recording = await openRecording(fakeEnvironment().environment);

        expect(recording.level()).toBeGreaterThan(0.8);
    });

    it('hands over the clip on stop and turns the microphone off', async () => {
        const fake = fakeEnvironment();
        const recording = await openRecording(fake.environment);
        const clip = await recording.stop();

        expect(await clip.text()).toBe('clip');
        expect(clip.type).toBe('audio/webm');
        for (const track of fake.tracks) expect(track.stop).toHaveBeenCalledOnce();
        expect(fake.context.close).toHaveBeenCalledOnce();
        expect(recording.level()).toBe(0);
    });

    it('turns the microphone off on cancel, once however often it is called', async () => {
        const fake = fakeEnvironment();
        const recording = await openRecording(fake.environment);

        recording.cancel();
        recording.cancel();

        expect(fake.recorder.stop).toHaveBeenCalledOnce();
        for (const track of fake.tracks) expect(track.stop).toHaveBeenCalledOnce();
        expect(fake.context.close).toHaveBeenCalledOnce();
        await expect(recording.stop()).rejects.toThrow();
    });

    it('releases the microphone when the audio graph cannot be built', async () => {
        const fake = fakeEnvironment({ failAnalyser: true });

        await expect(openRecording(fake.environment)).rejects.toThrow('No audio graph');
        for (const track of fake.tracks) expect(track.stop).toHaveBeenCalledOnce();
        expect(fake.context.close).toHaveBeenCalledOnce();
    });
});

describe('decodeClip', () => {
    it('closes its context after a decode', async () => {
        const close = vi.fn(async () => undefined);
        const samples = await decodeClip(
            new Blob(['x']),
            () =>
                ({
                    state: 'running',
                    close,
                    decodeAudioData: async () => ({
                        numberOfChannels: 1,
                        sampleRate: 16_000,
                        length: 2,
                        getChannelData: () => Float32Array.from([0.5, 0.25]),
                    }),
                }) as unknown as AudioContext
        );

        expect(Array.from(samples)).toEqual([0.5, 0.25]);
        expect(close).toHaveBeenCalledOnce();
    });

    it('closes its context when the clip cannot be decoded', async () => {
        const close = vi.fn(async () => undefined);

        await expect(
            decodeClip(
                new Blob(['x']),
                () =>
                    ({
                        state: 'running',
                        close,
                        decodeAudioData: async () => {
                            throw new Error('Unable to decode');
                        },
                    }) as unknown as AudioContext
            )
        ).rejects.toThrow('Unable to decode');
        expect(close).toHaveBeenCalledOnce();
    });
});
