/** Messages between main and the speech utility process (`speechWorker.ts`). */

/** Where the recognizer and the model are; sent with every clip, so the worker needs no other set-up. */
export interface RecognizerSetup {
    /** `sherpa-onnx.node` in the runtime folder. */
    addon: string;
    encoder: string;
    decoder: string;
    joiner: string;
    tokens: string;
    threads: number;
}

export interface TranscribeRequest {
    type: 'transcribe';
    id: string;
    samples: Float32Array;
    sampleRate: number;
    setup: RecognizerSetup;
}

export type WorkerReply = { type: 'result'; id: string; text: string } | { type: 'error'; id: string; message: string };
