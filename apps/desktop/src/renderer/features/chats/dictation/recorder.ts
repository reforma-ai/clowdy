import { SPEECH_MAX_SECONDS, SPEECH_SAMPLE_RATE } from '../../../../shared/speech';
import { levelOf, rms, smoothLevel, toSpeechSamples } from './audio';

/** One clip being recorded from the microphone. Every way it ends (`stop`, `cancel`) turns the microphone off and closes its audio graph. */
export interface Recording {
    /** The level of the microphone now, from 0 to 1, smoothed: read it as often as the meter draws. */
    level: () => number;
    /** Ends the clip and hands it over. */
    stop: () => Promise<Blob>;
    /** Ends the clip and drops it. Safe to call more than once, and after `stop`. */
    cancel: () => void;
    /** The chosen microphone was not there, so the system's default input records instead. */
    fellBack?: boolean;
    /**
     * What was heard so far as `SPEECH_SAMPLE_RATE` mono samples, for the live text (a view: copy what is kept). Unset when the page cannot tap the
     * microphone that way; the clip of `stop` is what the draft gets either way.
     */
    heard?: () => Float32Array;
    /**
     * For Stop and Send: waits until the tap holds what the microphone heard up to this call, and resolves with all of it, from before the clip
     * started (`heard` from then on reads the same). Resolves with nothing when the tap cannot vouch for that: it stalled, a buffer came too late to
     * trust, its audio stopped running, or the recording ended. The microphone stays on until `stop` or `cancel`. Set with `heard`.
     */
    drain?: () => Promise<Float32Array | undefined>;
}

/** What turns the microphone into clips and clips into samples: the browser's, or a fake in tests and on the fixture page. */
export interface Recorder {
    /** Records from the input `deviceId`, or from the system's default without one or when that device is gone. */
    open: (deviceId?: string) => Promise<Recording>;
    /** The clip as `SPEECH_SAMPLE_RATE` mono samples. */
    decode: (clip: Blob) => Promise<Float32Array>;
}

/** Only the microphone, never the camera; the browser's own clean-up of the voice is on. */
export const MICROPHONE_CONSTRAINTS: MediaStreamConstraints = {
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    video: false,
};

/** The constraints for one device: exactly that one, so a missing device fails instead of quietly recording another. */
export function microphoneConstraints(deviceId?: string): MediaStreamConstraints {
    const audio = MICROPHONE_CONSTRAINTS.audio as MediaTrackConstraints;

    return deviceId
        ? { ...MICROPHONE_CONSTRAINTS, audio: { ...audio, deviceId: { exact: deviceId } } }
        : MICROPHONE_CONSTRAINTS;
}

/** The errors of a device that is not there (unplugged, or an id from another computer), as opposed to a refused permission. */
export function deviceMissing(error: unknown): boolean {
    const name = typeof error === 'object' && error !== null ? (error as Error).name : '';

    return name === 'OverconstrainedError' || name === 'NotFoundError';
}

/** The microphone's stream: the chosen device, else the system's default when that device is missing. A refused permission is not retried. */
async function openStream(
    environment: RecorderEnvironment,
    deviceId: string | undefined
): Promise<{ stream: MediaStream; fellBack: boolean }> {
    if (!deviceId) return { stream: await environment.getUserMedia(MICROPHONE_CONSTRAINTS), fellBack: false };

    try {
        return { stream: await environment.getUserMedia(microphoneConstraints(deviceId)), fellBack: false };
    } catch (error) {
        if (!deviceMissing(error)) throw error;

        return { stream: await environment.getUserMedia(MICROPHONE_CONSTRAINTS), fellBack: true };
    }
}

/** The browser's parts the recorder uses, so a test can hand in its own. */
export interface RecorderEnvironment {
    getUserMedia: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
    createAudioContext: () => AudioContext;
    createMediaRecorder: (stream: MediaStream) => MediaRecorder;
    /** A context at `SPEECH_SAMPLE_RATE` for the live text's tap; without it there is no live text. */
    createTapContext?: () => AudioContext;
}

const browserEnvironment = (): RecorderEnvironment => ({
    getUserMedia: constraints => navigator.mediaDevices.getUserMedia(constraints),
    createAudioContext: () => new AudioContext(),
    createMediaRecorder: stream => new MediaRecorder(stream),
    createTapContext: () => new AudioContext({ sampleRate: SPEECH_SAMPLE_RATE }),
});

/** The most the tap keeps: the longest recording and a second more (about 19 MB at `SPEECH_MAX_SECONDS` of 300). */
const TAP_CAPACITY = (SPEECH_MAX_SECONDS + 1) * SPEECH_SAMPLE_RATE;

/** Samples per callback of the tap: a quarter of a second at `SPEECH_SAMPLE_RATE`. */
const TAP_FRAMES = 4096;

/** How long the tap may take to hear its first buffer before the clip starts without it (no live text, the whole clip on Stop), in ms. */
const TAP_START_MS = 1500;

/** How long Stop waits for the tap to catch up with the moment it was pressed before it trusts the clip instead, in ms. */
const TAP_DRAIN_MS = 1000;

interface Tap {
    heard: () => Float32Array;
    /** True once the first buffer came: everything the microphone hears from now on reaches the tap. False when it did not start in time. */
    ready: Promise<boolean>;
    drain: () => Promise<Float32Array | undefined>;
    close: () => void;
}

/**
 * The microphone as raw samples while it records, for the live text: `MediaRecorder`'s chunks are compressed and cannot be decoded reliably before the
 * clip ends. A context of its own at `SPEECH_SAMPLE_RATE` lets the browser resample, and a `ScriptProcessorNode` (no module to load) copies what it
 * hears into a buffer of the longest recording. It plays nothing: its output stays silent. Unset when the page cannot build it.
 *
 * Its buffers come on the page's thread, so a busy page can lose one: the browser fills the next while the page still holds the last. The tap counts
 * the samples the context has rendered (`currentTime`) against the ones it got: a buffer that arrives more than a buffer late may have been lost or
 * overwritten, and from then on the tap no longer vouches for its audio (`drain` resolves with nothing), as it does not when its audio stops running.
 */
function openTap(environment: RecorderEnvironment, stream: MediaStream): Tap | undefined {
    if (!environment.createTapContext) return undefined;

    let context: AudioContext | undefined;

    try {
        context = environment.createTapContext();

        if (context.sampleRate !== SPEECH_SAMPLE_RATE) throw new Error('The tap runs at another rate');

        const opened = context;
        const source = context.createMediaStreamSource(stream);
        const processor = context.createScriptProcessor(TAP_FRAMES, 1, 1);
        const buffer = new Float32Array(TAP_CAPACITY);
        /** Samples kept, and samples received (more once the buffer is full). */
        let length = 0;
        let received = 0;
        /** The fewest samples the context had rendered beyond the ones received, at any buffer: the tap's own delay at best. */
        let offset = Number.POSITIVE_INFINITY;
        let started = false;
        let broken = false;
        let closed = false;
        const waiters = new Set<() => void>();
        const rendered = () =>
            typeof opened.currentTime === 'number' && Number.isFinite(opened.currentTime)
                ? Math.round(opened.currentTime * SPEECH_SAMPLE_RATE)
                : undefined;
        const wake = () => {
            for (const waiter of [...waiters]) waiter();
        };
        let markStarted: (value: boolean) => void = () => undefined;
        const ready = new Promise<boolean>(resolve => {
            markStarted = resolve;
        });

        processor.onaudioprocess = event => {
            const input = event.inputBuffer.getChannelData(0);
            const room = Math.min(input.length, buffer.length - length);

            if (room > 0) {
                buffer.set(room === input.length ? input : input.subarray(0, room), length);
                length += room;
            }

            received += input.length;

            const now = rendered();

            if (now !== undefined) {
                const late = now - received;

                if (late > offset + TAP_FRAMES) broken = true;

                offset = Math.min(offset, late);
            }

            started = true;
            markStarted(true);
            wake();
        };
        // A context that stops running (a device change, the system taking the audio) hears nothing more while the clip goes on.
        const onState = () => {
            if (started && opened.state !== 'running') {
                broken = true;
                wake();
            }
        };

        opened.addEventListener?.('statechange', onState);
        source.connect(processor);
        processor.connect(context.destination);
        void context.resume?.().catch(() => undefined);

        return {
            heard: () => buffer.subarray(0, length),
            ready: new Promise<boolean>(resolve => {
                const timer = setTimeout(() => resolve(started), TAP_START_MS);

                void ready.then(value => {
                    clearTimeout(timer);
                    resolve(value);
                });
            }),
            drain: () => {
                const at = rendered();

                return new Promise(resolve => {
                    const done = (result: Float32Array | undefined) => {
                        waiters.delete(check);
                        clearTimeout(timer);
                        resolve(result);
                    };
                    // Everything the context had rendered when Stop was pressed, less the tap's own delay, has come in.
                    const check = () => {
                        if (closed || broken || !started) done(undefined);
                        else if (at === undefined || !Number.isFinite(offset) || received >= at - offset)
                            done(buffer.subarray(0, length));
                    };
                    const timer = setTimeout(() => done(undefined), TAP_DRAIN_MS);

                    waiters.add(check);
                    check();
                });
            },
            close: () => {
                closed = true;
                processor.onaudioprocess = null;
                opened.removeEventListener?.('statechange', onState);
                source.disconnect();
                processor.disconnect();
                closeQuietly(opened);
                markStarted(false);
                wake();
            },
        };
    } catch {
        if (context) closeQuietly(context);

        return undefined;
    }
}

/** Closes a context and swallows the refusal of one that is closed already. */
function closeQuietly(context: BaseAudioContext & { close?: () => Promise<void> }): void {
    if (context.state === 'closed' || !context.close) return;

    void context.close().catch(() => undefined);
}

/**
 * Starts recording: the microphone's stream, a `MediaRecorder` collecting the clip in memory, and an `AnalyserNode` for the level. Nothing is
 * written to disk and nothing leaves the page. A failure on the way releases whatever was opened.
 */
export async function openRecording(
    environment: RecorderEnvironment = browserEnvironment(),
    deviceId?: string
): Promise<Recording> {
    const { stream, fellBack } = await openStream(environment, deviceId);
    let context: AudioContext | undefined;
    let recorder: MediaRecorder | undefined;
    let tap: ReturnType<typeof openTap>;
    let released = false;

    const release = () => {
        if (released) return;

        released = true;

        for (const track of stream.getTracks()) track.stop();

        if (context) closeQuietly(context);

        tap?.close();
    };

    try {
        context = environment.createAudioContext();

        const analyser = context.createAnalyser();

        analyser.fftSize = 1024;
        context.createMediaStreamSource(stream).connect(analyser);

        const frame = new Float32Array(analyser.fftSize);
        const chunks: Blob[] = [];
        let level = 0;

        tap = openTap(environment, stream);
        recorder = environment.createMediaRecorder(stream);
        recorder.addEventListener('dataavailable', event => {
            if (event.data.size > 0) chunks.push(event.data);
        });
        recorder.start();

        // The recording is on only once the tap hears too, so the live words miss nothing said after the person is told it records; the clip
        // starts a little earlier still. A tap that does not start in time is dropped: the clip is then the only record, transcribed whole on Stop.
        if (tap && !(await tap.ready)) {
            tap.close();
            tap = undefined;
        }

        const active = recorder;
        const live = tap;

        return {
            fellBack,
            heard: live && (() => (released ? new Float32Array() : live.heard())),
            drain: live && (() => (released ? Promise.resolve(undefined) : live.drain())),
            level: () => {
                if (released) return 0;

                analyser.getFloatTimeDomainData(frame);
                level = smoothLevel(level, levelOf(rms(frame)));

                return level;
            },
            stop: () =>
                new Promise<Blob>((resolve, reject) => {
                    if (released || active.state === 'inactive') {
                        release();
                        reject(new Error('The recording has already ended'));

                        return;
                    }

                    active.addEventListener(
                        'stop',
                        () => {
                            release();
                            resolve(new Blob(chunks, { type: active.mimeType }));
                        },
                        { once: true }
                    );
                    active.stop();
                }),
            cancel: () => {
                chunks.length = 0;

                if (active.state !== 'inactive') {
                    try {
                        active.stop();
                    } catch {
                        // Stopping a recorder that has just ended throws; the tracks still stop below.
                    }
                }

                release();
            },
        };
    } catch (error) {
        release();

        throw error;
    }
}

/** Decodes a recorded clip and converts it to the recognizer's samples. The context it decodes with is closed whatever happens. */
export async function decodeClip(
    clip: Blob,
    createContext: () => BaseAudioContext & { close?: () => Promise<void> } = () => new AudioContext()
): Promise<Float32Array> {
    const data = await clip.arrayBuffer();
    const context = createContext();

    try {
        return await toSpeechSamples(await context.decodeAudioData(data));
    } finally {
        closeQuietly(context);
    }
}

/** The recorder of a real window. */
export const browserRecorder: Recorder = {
    open: deviceId => openRecording(browserEnvironment(), deviceId),
    decode: clip => decodeClip(clip),
};
