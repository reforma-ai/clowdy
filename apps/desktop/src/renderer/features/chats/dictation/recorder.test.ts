import { describe, expect, it, vi } from 'vitest';

import { decodeClip, MICROPHONE_CONSTRAINTS, microphoneConstraints, openRecording } from './recorder';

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

    it('records from the chosen device exactly', async () => {
        const fake = fakeEnvironment();
        const recording = await openRecording(fake.environment, 'usb-mic');

        expect(fake.environment.getUserMedia).toHaveBeenCalledOnce();
        expect(fake.environment.getUserMedia).toHaveBeenCalledWith(microphoneConstraints('usb-mic'));
        expect(microphoneConstraints('usb-mic').audio).toMatchObject({
            deviceId: { exact: 'usb-mic' },
            echoCancellation: true,
        });
        expect(recording.fellBack).toBe(false);
    });

    it.each(['OverconstrainedError', 'NotFoundError'])(
        'falls back to the system default when the chosen device is gone (%s)',
        async name => {
            const fake = fakeEnvironment();
            const open = vi.mocked(fake.environment.getUserMedia);

            open.mockRejectedValueOnce(Object.assign(new Error('gone'), { name }));

            const recording = await openRecording(fake.environment, 'usb-mic');

            expect(open).toHaveBeenCalledTimes(2);
            expect(open).toHaveBeenLastCalledWith(MICROPHONE_CONSTRAINTS);
            expect(recording.fellBack).toBe(true);
        }
    );

    it('does not retry a refused permission with another device', async () => {
        const fake = fakeEnvironment();
        const open = vi.mocked(fake.environment.getUserMedia);

        open.mockRejectedValueOnce(Object.assign(new Error('no'), { name: 'NotAllowedError' }));

        await expect(openRecording(fake.environment, 'usb-mic')).rejects.toMatchObject({ name: 'NotAllowedError' });
        expect(open).toHaveBeenCalledOnce();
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

describe('the live tap', () => {
    function tapContext(sampleRate = 16_000) {
        const processor = {
            onaudioprocess: null as ((event: unknown) => void) | null,
            connect: vi.fn(),
            disconnect: vi.fn(),
        };
        const source = { connect: vi.fn(), disconnect: vi.fn() };
        const stateListeners: (() => void)[] = [];
        const context = {
            sampleRate,
            state: 'running' as AudioContextState,
            /** Unset: the drain trusts what came; set, in seconds rendered, it waits for the samples rendered before it. */
            currentTime: undefined as number | undefined,
            destination: {},
            close: vi.fn(async () => {
                context.state = 'closed';
            }),
            resume: vi.fn(async () => undefined),
            addEventListener: (_type: string, listener: () => void) => stateListeners.push(listener),
            removeEventListener: vi.fn(),
            createMediaStreamSource: () => source,
            createScriptProcessor: () => processor,
        };
        const feed = (samples: ArrayLike<number>) =>
            processor.onaudioprocess?.({ inputBuffer: { getChannelData: () => Float32Array.from(samples) } });
        const changeState = (state: AudioContextState) => {
            context.state = state;
            for (const listener of stateListeners) listener();
        };

        return { context, processor, source, feed, changeState };
    }

    /** Opens a recording whose tap hears `first` as its first buffer, which lets the clip start. */
    async function open(tap: ReturnType<typeof tapContext>, fake = fakeEnvironment(), first: number[] = [0.1, 0.2]) {
        const opening = openRecording({
            ...fake.environment,
            createTapContext: () => tap.context as unknown as AudioContext,
        });

        await vi.waitFor(() => expect(tap.processor.onaudioprocess).not.toBeNull());

        let opened = false;

        void opening.then(() => {
            opened = true;
        });
        await Promise.resolve();
        // The clip records already; the recording is handed over only once the tap hears.
        expect(fake.recorder.start).toHaveBeenCalled();
        expect(opened).toBe(false);
        tap.feed(first);

        return { recording: await opening, fake };
    }

    it('hands the recording over only once the tap hears, and lets the tap go with it', async () => {
        const tap = tapContext();
        const { recording, fake } = await open(tap);

        expect(fake.recorder.start).toHaveBeenCalled();
        tap.feed([0.3]);
        expect(Array.from(recording.heard!())).toEqual([0.1, 0.2, 0.3].map(Math.fround));
        expect(Array.from((await recording.drain!())!)).toEqual([0.1, 0.2, 0.3].map(Math.fround));

        await recording.stop();
        expect(tap.context.close).toHaveBeenCalled();
        expect(tap.processor.onaudioprocess).toBeNull();
        expect(recording.heard!()).toHaveLength(0);
        expect(await recording.drain!()).toBeUndefined();
    });

    it('records without the tap when it does not start in time', async () => {
        vi.useFakeTimers();

        try {
            const fake = fakeEnvironment();
            const tap = tapContext();
            const opening = openRecording({
                ...fake.environment,
                createTapContext: () => tap.context as unknown as AudioContext,
            });

            await vi.advanceTimersByTimeAsync(1500);

            const recording = await opening;

            expect(recording.heard).toBeUndefined();
            expect(recording.drain).toBeUndefined();
            expect(tap.context.close).toHaveBeenCalled();
            expect(fake.recorder.start).toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    it('waits on Stop for the samples rendered before it', async () => {
        const tap = tapContext();

        tap.context.currentTime = 4096 / 16_000;

        const { recording } = await open(tap, undefined, Array(4096).fill(0.1));

        // The context rendered another buffer: the drain waits until the tap has it.
        tap.context.currentTime = 8192 / 16_000;

        let drained: Float32Array | undefined;
        const draining = recording.drain!().then(samples => {
            drained = samples;
        });

        await Promise.resolve();
        expect(drained).toBeUndefined();
        tap.feed(Array(4096).fill(0.2));
        await draining;
        expect(drained).toHaveLength(8192);
    });

    it('does not vouch for a tap that got a buffer too late', async () => {
        const tap = tapContext();

        tap.context.currentTime = 4096 / 16_000;

        const { recording } = await open(tap, undefined, Array(4096).fill(0.1));

        // A buffer lost on a busy page: three rendered, two received.
        tap.context.currentTime = (3 * 4096 + 1) / 16_000;
        tap.feed(Array(4096).fill(0.2));
        expect(await recording.drain!()).toBeUndefined();
    });

    it('does not vouch for a tap whose audio stopped running', async () => {
        const tap = tapContext();
        const { recording } = await open(tap);

        tap.changeState('suspended');
        expect(await recording.drain!()).toBeUndefined();
    });

    it('has no live text when the tap cannot run at 16 kHz, and records as before', async () => {
        const fake = fakeEnvironment();
        const tap = tapContext(48_000);
        const recording = await openRecording({
            ...fake.environment,
            createTapContext: () => tap.context as unknown as AudioContext,
        });

        expect(recording.heard).toBeUndefined();
        expect(tap.context.close).toHaveBeenCalled();
        expect(fake.recorder.start).toHaveBeenCalled();
    });

    it('closes the tap on cancel, and a drain under way gets nothing', async () => {
        const tap = tapContext();

        tap.context.currentTime = 4096 / 16_000;

        const { recording } = await open(tap, undefined, Array(4096).fill(0.1));

        tap.context.currentTime = 8192 / 16_000;

        const draining = recording.drain!();

        recording.cancel();
        expect(await draining).toBeUndefined();
        expect(tap.context.close).toHaveBeenCalled();
        expect(tap.source.disconnect).toHaveBeenCalled();
    });
});
