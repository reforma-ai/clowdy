import { createVoiceDetector } from './voiceDetector';

const port = (
    process as unknown as {
        parentPort: {
            on: (
                event: string,
                listener: (event: { data: { samples: Float32Array; addon: string; model: string } }) => void
            ) => void;
            postMessage: (reply: { flags?: boolean[]; error?: string }) => void;
        };
    }
).parentPort;
let detect: ReturnType<typeof createVoiceDetector> | undefined;
port.on('message', ({ data }) => {
    try {
        detect ??= createVoiceDetector(data.addon, data.model);
        port.postMessage({ flags: detect(data.samples) });
    } catch (error) {
        port.postMessage({ error: error instanceof Error ? error.message : String(error) });
    }
});
