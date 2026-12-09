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
}

const browserEnvironment = (): RecorderEnvironment => ({
    getUserMedia: constraints => navigator.mediaDevices.getUserMedia(constraints),
    createAudioContext: () => new AudioContext(),
    createMediaRecorder: stream => new MediaRecorder(stream),
});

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
    let released = false;

    const release = () => {
        if (released) return;

        released = true;

        for (const track of stream.getTracks()) track.stop();

        if (context) closeQuietly(context);
    };

    try {
        context = environment.createAudioContext();

        const analyser = context.createAnalyser();

        analyser.fftSize = 1024;
        context.createMediaStreamSource(stream).connect(analyser);

        const frame = new Float32Array(analyser.fftSize);
        const chunks: Blob[] = [];
        let level = 0;

        recorder = environment.createMediaRecorder(stream);
        recorder.addEventListener('dataavailable', event => {
            if (event.data.size > 0) chunks.push(event.data);
        });
        recorder.start();

        const active = recorder;

        return {
            fellBack,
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
