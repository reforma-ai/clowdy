import { SPEECH_CANCELLED } from '../../../../shared/speech';

import type { MicrophoneAccess, SpeechBridge, SpeechModelStatus, SpeechState } from '../../../../shared/speech';
import type { Recorder, Recording } from './recorder';

/**
 * Dictation in memory, for `?fixtures&speech=<scenario>` in development and for the screenshot harness: a page without the preload gets the
 * microphone, its popover and its strip to look at. The scenario names the model's state at start:
 *
 * - `missing` (the default), `downloading` (42% done), `failed`, `ready`, `unsupported`
 *
 * `&microphone=denied` makes the system refuse the microphone. `&speechHold` keeps a clip transcribing until it is cancelled, for a screenshot of that
 * state. The recorder records nothing: its level moves on its own and its clip is a second of silence. Download completes in a few steps; the text is
 * always the same sentence. Nothing here touches a microphone or leaves the page.
 */
export interface FixtureSpeech {
    bridge: SpeechBridge;
    recorder: Recorder;
}

const MODEL = {
    id: 'parakeet-tdt-0.6b-v3-int8',
    name: 'Parakeet TDT 0.6B v3',
    credit: 'NVIDIA, CC BY 4.0',
    url: 'https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3',
    size: 670_000_000,
};

const DICTATED = 'This sentence was dictated on the fixture page.';

function initialStatus(scenario: string | null): SpeechModelStatus {
    switch (scenario) {
        case 'downloading':
            return { status: 'downloading', received: Math.round(MODEL.size * 0.42), total: MODEL.size };
        case 'failed':
            return { status: 'failed', detail: "Couldn't reach huggingface.co" };
        case 'ready':
            return { status: 'ready' };
        case 'unsupported':
            return { status: 'unsupported', detail: 'Dictation needs a 64-bit processor' };
        default:
            return { status: 'missing' };
    }
}

function fixtureRecording(): Recording {
    const started = performance.now();

    return {
        level: () => 0.45 + 0.35 * Math.sin((performance.now() - started) / 180),
        stop: async () => new Blob([new Uint8Array(16)], { type: 'audio/webm' }),
        cancel: () => undefined,
    };
}

export function fixtureSpeech(search: string): FixtureSpeech | undefined {
    const params = new URLSearchParams(search);

    if (!params.has('speech')) return undefined;

    const listeners = new Set<(state: SpeechState) => void>();
    const microphone = (params.get('microphone') as MicrophoneAccess | null) ?? 'granted';
    const hold = params.has('speechHold');
    let state: SpeechState = { model: MODEL, install: initialStatus(params.get('speech')) };
    let download: ReturnType<typeof setInterval> | undefined;
    const pending = new Map<string, (reason: Error) => void>();

    const set = (install: SpeechModelStatus) => {
        state = { model: MODEL, install };
        listeners.forEach(listener => listener(state));
    };

    const bridge: SpeechBridge = {
        state: async () => state,
        onChange: listener => {
            listeners.add(listener);

            return () => void listeners.delete(listener);
        },
        install: () =>
            new Promise<void>((resolve, reject) => {
                let received = 0;

                set({ status: 'downloading', received, total: MODEL.size });
                download = setInterval(() => {
                    received = Math.min(MODEL.size, received + MODEL.size / 8);

                    if (received < MODEL.size) {
                        set({ status: 'downloading', received, total: MODEL.size });

                        return;
                    }

                    clearInterval(download);
                    download = undefined;
                    set({ status: 'ready' });
                    resolve();
                }, 400);
                pending.set('install', () => {
                    clearInterval(download);
                    download = undefined;
                    set({ status: 'missing' });
                    reject(new Error(SPEECH_CANCELLED));
                });
            }),
        cancelInstall: async () => {
            pending.get('install')?.(new Error(SPEECH_CANCELLED));
            pending.delete('install');
        },
        remove: async () => set({ status: 'missing' }),
        requestMicrophone: async () => microphone,
        transcribe: (id, samples) =>
            new Promise<string>((resolve, reject) => {
                pending.set(id, reject);

                if (!hold)
                    setTimeout(() => {
                        if (!pending.delete(id)) return;

                        resolve(samples.length > 0 ? DICTATED : '');
                    }, 1200);
            }),
        cancelTranscription: async id => {
            pending.get(id)?.(new Error(SPEECH_CANCELLED));
            pending.delete(id);
        },
    };

    const recorder: Recorder = {
        open: async () => fixtureRecording(),
        decode: async () => new Float32Array(16_000),
    };

    return { bridge, recorder };
}
