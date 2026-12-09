/**
 * Voice dictation on this computer (`.briefback/voice-dictation/plan.md`). The page records the microphone and hands the
 * finished clip to main as 16 kHz mono samples; main runs the speech model in a utility process of its own and answers
 * with the text. Audio never leaves the computer: no daemon, no agent and no network take part, a remote environment
 * included. The model is downloaded once, when the person asks for it, into the app's data folder.
 */

export const SPEECH_CHANNELS = {
    /** Renderer to main: what is known about dictation on this computer now (`SpeechState`). */
    state: 'desktop:speech-state',
    voiceActivity: 'desktop:speech-voice-activity',
    closeVoiceActivity: 'desktop:speech-close-voice-activity',
    /** Main to renderer: that state changed (download progress included). */
    changed: 'desktop:speech-changed',
    /** Renderer to main: download and install the model. Resolves when it is installed; rejects when it fails or is cancelled. */
    install: 'desktop:speech-install',
    /** Renderer to main: stop a download in progress. */
    cancelInstall: 'desktop:speech-cancel-install',
    /** Renderer to main: delete the installed model. */
    remove: 'desktop:speech-remove',
    /** Renderer to main: the system's microphone permission for the app, asking for it when the system has not yet. */
    microphone: 'desktop:speech-microphone',
    /** Renderer to main: transcribe one clip (`id`, `Float32Array` at `SPEECH_SAMPLE_RATE`). */
    transcribe: 'desktop:speech-transcribe',
    /** Renderer to main: drop the clip with this `id`; its `transcribe` rejects with `SPEECH_CANCELLED`. */
    cancelTranscription: 'desktop:speech-cancel-transcription',
} as const;

/** The sample rate of the clips the page sends: what the model was trained on. */
export const SPEECH_SAMPLE_RATE = 16_000;

/** The longest recording, in seconds. Recording stops by itself at this length and the recording is transcribed. */
export const SPEECH_MAX_SECONDS = 300;

/**
 * The longest clip one `transcribe` call takes, in seconds (main accepts a second more). Every shell since dictation shipped refuses a longer clip, and
 * the page runs on older shells too, so it never sends more: a longer recording goes as several clips, one after another, cut at quiet places.
 */
export const SPEECH_BRIDGE_MAX_SECONDS = 120;

/** The error message a cancelled transcription or download rejects with. */
export const SPEECH_CANCELLED = 'Cancelled';

/** The model this app offers, as the page describes it. */
export interface SpeechModelInfo {
    id: string;
    /** As the person reads it: `Parakeet TDT 0.6B v3`. */
    name: string;
    /** Who made it and its license, for the attribution line: `NVIDIA, CC BY 4.0`. */
    credit: string;
    /** Where the license and the model card are. */
    url: string;
    /** Total bytes to download. */
    size: number;
}

/**
 * - `unsupported`: this computer cannot run dictation (no runtime for its platform or processor); `detail` says why
 * - `missing`: the model is not installed
 * - `downloading`: `received` of `total` bytes so far
 * - `failed`: the last download did not finish; `detail` says why. The model is still missing
 * - `ready`: installed and checked
 */
export type SpeechModelStatus =
    | { status: 'unsupported'; detail: string }
    | { status: 'missing' }
    | { status: 'downloading'; received: number; total: number }
    | { status: 'failed'; detail: string }
    | { status: 'ready' };

export interface SpeechState {
    model: SpeechModelInfo;
    install: SpeechModelStatus;
}

/** The system's answer about the microphone. `unknown` where the system has no such permission (Linux). */
export type MicrophoneAccess = 'granted' | 'denied' | 'restricted' | 'unknown';

/** `window.desktop.speech`: absent in a shell that predates dictation, so the page hides the microphone there. */
export interface SpeechBridge {
    /** Optional on older shells; sequential 512-sample frames, at most 16384 samples per call */
    voiceActivity?: (id: string, samples: Float32Array) => Promise<boolean[]>;
    closeVoiceActivity?: (id: string) => Promise<void>;
    state: () => Promise<SpeechState>;
    /** Called with the state each time it changes. Returns a function that stops listening. */
    onChange: (listener: (state: SpeechState) => void) => () => void;
    install: () => Promise<void>;
    cancelInstall: () => Promise<void>;
    remove: () => Promise<void>;
    /** Asks the system on macOS when it has not been asked yet; otherwise reports what it knows. */
    requestMicrophone: () => Promise<MicrophoneAccess>;
    /**
     * Transcribes a clip of mono samples at `SPEECH_SAMPLE_RATE`, at most `SPEECH_BRIDGE_MAX_SECONDS` long. Resolves with the text,
     * trimmed (empty when nothing was said). Rejects with `SPEECH_CANCELLED` after `cancelTranscription(id)`, or with a
     * message for the page when the model is not installed or the recognizer fails.
     */
    transcribe: (id: string, samples: Float32Array) => Promise<string>;
    cancelTranscription: (id: string) => Promise<void>;
}

/** The state from what main sent, or `undefined` when it is not one. */
export function parseSpeechState(value: unknown): SpeechState | undefined {
    if (typeof value !== 'object' || value === null) return undefined;

    const { model, install } = value as Record<string, unknown>;

    if (typeof model !== 'object' || model === null || typeof install !== 'object' || install === null)
        return undefined;

    const { id, name, credit, url, size } = model as Record<string, unknown>;

    if (
        typeof id !== 'string' ||
        typeof name !== 'string' ||
        typeof credit !== 'string' ||
        typeof url !== 'string' ||
        typeof size !== 'number'
    )
        return undefined;

    const status = parseModelStatus(install as Record<string, unknown>);

    return status && { model: { id, name, credit, url, size }, install: status };
}

function parseModelStatus(value: Record<string, unknown>): SpeechModelStatus | undefined {
    switch (value.status) {
        case 'missing':
        case 'ready':
            return { status: value.status };
        case 'unsupported':
        case 'failed':
            return typeof value.detail === 'string' ? { status: value.status, detail: value.detail } : undefined;
        case 'downloading':
            return typeof value.received === 'number' && typeof value.total === 'number'
                ? { status: 'downloading', received: value.received, total: value.total }
                : undefined;
        default:
            return undefined;
    }
}
