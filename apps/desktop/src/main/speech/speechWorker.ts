/**
 * The speech recognizer, in a utility process of its own (`utilityProcess.fork`, see `service.ts`): the model takes
 * about a second to load and decoding keeps a core busy, which neither the main process nor the page may wait on. It loads
 * the model on the first clip and keeps it while it lives; main ends the process when it has been idle for a while, or to
 * cancel a clip. Built to `dist/main/speech/speechWorker.cjs` (`scripts/main-bundle.ts`).
 */
import { joinPieces, splitClip } from './clip';

import type { RecognizerSetup, TranscribeRequest, WorkerReply } from './protocol';

/** The part of Sherpa-ONNX's Node addon this uses. Electron forbids external buffers, so nothing here reads a wave file. */
interface SherpaAddon {
    createOfflineRecognizer: (config: unknown) => unknown;
    createOfflineStream: (recognizer: unknown) => unknown;
    acceptWaveformOffline: (stream: unknown, wave: { samples: Float32Array; sampleRate: number }) => void;
    decodeOfflineStream: (recognizer: unknown, stream: unknown) => void;
    getOfflineStreamResultAsJson: (stream: unknown) => string;
}

interface ParentPort {
    on: (event: 'message', listener: (event: { data: unknown }) => void) => void;
    postMessage: (message: WorkerReply) => void;
}

let loaded: { key: string; addon: SherpaAddon; recognizer: unknown } | undefined;

function recognizerFor(setup: RecognizerSetup): { addon: SherpaAddon; recognizer: unknown } {
    const key = JSON.stringify(setup);

    if (loaded?.key === key) return loaded;

    // A path computed at run time, so the bundler leaves it alone.
    const addon = require(setup.addon) as SherpaAddon;
    const recognizer = addon.createOfflineRecognizer({
        featConfig: { sampleRate: 16_000, featureDim: 80 },
        modelConfig: {
            transducer: { encoder: setup.encoder, decoder: setup.decoder, joiner: setup.joiner },
            tokens: setup.tokens,
            numThreads: setup.threads,
            provider: 'cpu',
            modelType: 'nemo_transducer',
            debug: 0,
        },
        decodingMethod: 'greedy_search',
    });

    loaded = { key, addon, recognizer };

    return loaded;
}

export function transcribe(request: TranscribeRequest): string {
    const { addon, recognizer } = recognizerFor(request.setup);
    const texts = splitClip(request.samples, request.sampleRate).map(piece => {
        const stream = addon.createOfflineStream(recognizer);

        addon.acceptWaveformOffline(stream, { samples: piece, sampleRate: request.sampleRate });
        addon.decodeOfflineStream(recognizer, stream);

        const result = JSON.parse(addon.getOfflineStreamResultAsJson(stream)) as { text?: unknown };

        return typeof result.text === 'string' ? result.text : '';
    });

    return joinPieces(texts);
}

const parentPort = (process as unknown as { parentPort?: ParentPort }).parentPort;

parentPort?.on('message', ({ data }) => {
    const request = data as TranscribeRequest;

    if (request?.type !== 'transcribe') return;

    try {
        parentPort.postMessage({ type: 'result', id: request.id, text: transcribe(request) });
    } catch (error) {
        parentPort.postMessage({
            type: 'error',
            id: request.id,
            message: error instanceof Error ? error.message : String(error),
        });
    }
});
