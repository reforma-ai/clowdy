import { levelOf, rms, smoothLevel } from './audio';
import { deviceMissing, MICROPHONE_CONSTRAINTS, microphoneConstraints } from './recorder';

export interface MicrophonePreview {
    level: () => number;
    close: () => void;
}

/** An analyser only: preview audio is never recorded, played or sent to recognition. */
export async function openMicrophonePreview(deviceId?: string): Promise<MicrophonePreview> {
    let stream: MediaStream;
    try {
        stream = await navigator.mediaDevices.getUserMedia(microphoneConstraints(deviceId));
    } catch (error) {
        // As a dictation does: a chosen device that is not there previews the system default.
        if (!deviceId || !deviceMissing(error)) throw error;
        stream = await navigator.mediaDevices.getUserMedia(MICROPHONE_CONSTRAINTS);
    }
    let context: AudioContext | undefined;
    let closed = false;
    const close = () => {
        if (closed) return;
        closed = true;
        for (const track of stream.getTracks()) track.stop();
        if (context) void context.close().catch(() => undefined);
    };
    try {
        context = new AudioContext();
        const analyser = context.createAnalyser();
        analyser.fftSize = 1024;
        context.createMediaStreamSource(stream).connect(analyser);
        await context.resume();
        const frame = new Float32Array(analyser.fftSize);
        let level = 0;
        return {
            close,
            level: () => {
                if (closed) return 0;
                analyser.getFloatTimeDomainData(frame);
                level = smoothLevel(level, levelOf(rms(frame)));
                return level;
            },
        };
    } catch (error) {
        close();
        throw error;
    }
}
