/** Native Silero VAD state for one recording, confined to its utility process. */
export function createVoiceDetector(addonPath: string, model: string): (samples: Float32Array) => boolean[] {
    const addon = require(addonPath) as {
        createVoiceActivityDetector: (config: unknown, seconds: number) => unknown;
        voiceActivityDetectorAcceptWaveform: (handle: unknown, samples: Float32Array) => void;
        voiceActivityDetectorIsDetected: (handle: unknown) => boolean;
        voiceActivityDetectorIsEmpty: (handle: unknown) => boolean;
        voiceActivityDetectorPop: (handle: unknown) => void;
    };
    const handle = addon.createVoiceActivityDetector(
        {
            sileroVad: {
                model,
                threshold: 0.5,
                minSpeechDuration: 0.032,
                minSilenceDuration: 0.032,
                maxSpeechDuration: 15,
                windowSize: 512,
            },
            sampleRate: 16000,
            numThreads: 1,
            provider: 'cpu',
            debug: false,
        },
        30
    );

    return samples => {
        const flags: boolean[] = [];
        for (let offset = 0; offset < samples.length; offset += 512) {
            addon.voiceActivityDetectorAcceptWaveform(handle, samples.subarray(offset, offset + 512));
            flags.push(addon.voiceActivityDetectorIsDetected(handle));
            // We only need detection flags, never the native audio segments.
            while (!addon.voiceActivityDetectorIsEmpty(handle)) addon.voiceActivityDetectorPop(handle);
        }
        return flags;
    };
}
