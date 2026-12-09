import path from 'node:path';

import {
    SPEECH_BRIDGE_MAX_SECONDS,
    SPEECH_CANCELLED,
    SPEECH_SAMPLE_RATE,
    type SpeechModelStatus,
    type SpeechState,
} from '../../shared/speech';
import { modelInfo, type SpeechModel } from './catalog';
import { type Fetch, installModel, modelDir, modelInstalled, removeModel } from './install';

import type { RecognizerSetup, TranscribeRequest, WorkerReply } from './protocol';
import type { VoiceActivityService } from './voiceService';

/** The part of Electron's `UtilityProcess` the service uses, so tests can stand in for it. */
export interface SpeechWorker {
    postMessage: (message: TranscribeRequest) => void;
    on(event: 'message', listener: (message: WorkerReply) => void): unknown;
    on(event: 'exit', listener: (code: number) => void): unknown;
    kill: () => boolean;
}

/** Where the recognizer is on this computer, or why there is none. */
export type SpeechRuntime = { addon: string } | { unsupported: string };

export interface SpeechServiceOptions {
    model: SpeechModel;
    voice?: VoiceActivityService;
    /** The app's speech folder: models live in `models/<id>` under it. */
    root: string;
    runtime: SpeechRuntime;
    fetch: Fetch;
    fork: () => SpeechWorker;
    /** Called with the state after each change. */
    broadcast: (state: SpeechState) => void;
    threads: number;
    /** How long an idle worker keeps the model loaded. */
    idleMs?: number;
    /** How often download progress is broadcast at most. */
    progressMs?: number;
}

interface Job {
    id: string;
    samples: Float32Array;
    resolve: (text: string) => void;
    reject: (error: Error) => void;
}

const IDLE_MS = 3 * 60_000;
const PROGRESS_MS = 200;
const EXIT_WAIT_MS = 3000;

/**
 * Dictation on this computer: the model's installation and the recognizer's utility process. One clip is transcribed at
 * a time, in the order they came; the worker starts with the first clip and stops when it has been idle for `idleMs`, or
 * at once to cancel the clip it is working on.
 */
export class SpeechService {
    private download: { controller: AbortController; done: Promise<void>; received: number } | undefined;
    private failure: string | undefined;
    private installed: boolean | undefined;
    private worker: SpeechWorker | undefined;
    private active: Job | undefined;
    private readonly queue: Job[] = [];
    private idleTimer: ReturnType<typeof setTimeout> | undefined;
    private lastProgress = 0;
    /** Clips between `transcribe` being called and joining the queue, and those cancelled in that gap. */
    private readonly pending = new Set<string>();
    private readonly cancelledEarly = new Set<string>();

    constructor(private readonly options: SpeechServiceOptions) {}

    voiceActivity(owner: string, id: string, samples: Float32Array): Promise<boolean[]> {
        if (!this.options.voice) return Promise.reject(new Error('Voice detection is unavailable'));
        return this.options.voice.activity(owner, id, samples);
    }

    closeVoiceActivity(owner: string, id: string): void {
        this.options.voice?.close(owner, id);
    }

    closeVoiceOwner(owner: string): void {
        this.options.voice?.closeOwner(owner);
    }

    async state(): Promise<SpeechState> {
        return { model: modelInfo(this.options.model), install: await this.status() };
    }

    private async status(): Promise<SpeechModelStatus> {
        const { runtime, root, model } = this.options;

        if ('unsupported' in runtime) return { status: 'unsupported', detail: runtime.unsupported };
        if (this.download) return { status: 'downloading', received: this.download.received, total: model.size };

        this.installed ??= await modelInstalled(root, model);

        if (this.installed) return { status: 'ready' };
        if (this.failure) return { status: 'failed', detail: this.failure };

        return { status: 'missing' };
    }

    private changed(): void {
        void this.state().then(this.options.broadcast);
    }

    /** Downloads and installs the model; a second call while one runs waits for the same download. */
    install(): Promise<void> {
        const { runtime, root, model, fetch } = this.options;

        if ('unsupported' in runtime) return Promise.reject(new Error(runtime.unsupported));
        if (this.download) return this.download.done;

        // An installed model is not downloaded again: that would replace files the recognizer may be using.
        if (this.installed) return Promise.resolve();

        const controller = new AbortController();
        const download = {
            controller,
            received: 0,
            done: installModel(root, model, {
                fetch,
                signal: controller.signal,
                onProgress: received => {
                    download.received = received;

                    const now = Date.now();

                    if (now - this.lastProgress >= (this.options.progressMs ?? PROGRESS_MS)) {
                        this.lastProgress = now;
                        this.changed();
                    }
                },
            }).then(
                () => {
                    this.download = undefined;
                    this.failure = undefined;
                    this.installed = true;
                    this.changed();
                },
                (error: unknown) => {
                    const message = error instanceof Error ? error.message : String(error);

                    this.download = undefined;
                    this.failure = message === SPEECH_CANCELLED ? undefined : message;
                    this.installed = false;
                    this.changed();

                    throw new Error(message);
                }
            ),
        };

        this.download = download;
        this.failure = undefined;
        this.changed();

        return download.done;
    }

    async cancelInstall(): Promise<void> {
        const download = this.download;

        if (!download) return;

        download.controller.abort();
        await download.done.catch(() => undefined);
    }

    /** Deletes the model; a download in progress is cancelled and a clip in progress fails. */
    async remove(): Promise<void> {
        await this.cancelInstall();
        await this.stopWorker(new Error('The speech model was removed'));
        await removeModel(this.options.root, this.options.model);
        this.installed = false;
        this.failure = undefined;
        this.changed();
    }

    /** Transcribes a clip of mono samples at `SPEECH_SAMPLE_RATE`. */
    async transcribe(id: string, samples: Float32Array): Promise<string> {
        if (samples.length > (SPEECH_BRIDGE_MAX_SECONDS + 1) * SPEECH_SAMPLE_RATE)
            throw new Error('The recording is too long');
        if (this.pending.has(id) || this.active?.id === id || this.queue.some(job => job.id === id))
            throw new Error('This clip is already being transcribed');

        this.pending.add(id);

        try {
            const status = await this.status();

            if (this.cancelledEarly.has(id)) throw new Error(SPEECH_CANCELLED);
            if (status.status === 'unsupported') throw new Error(status.detail);
            if (status.status !== 'ready') throw new Error('Download the speech model first');

            return new Promise<string>((resolve, reject) => {
                this.queue.push({ id, samples, resolve, reject });
                this.next();
            });
        } finally {
            this.pending.delete(id);
            this.cancelledEarly.delete(id);
        }
    }

    /** Drops the clip: a queued one leaves the queue, the one being transcribed ends with its worker. */
    cancelTranscription(id: string): void {
        if (this.pending.has(id)) this.cancelledEarly.add(id);

        const queued = this.queue.findIndex(job => job.id === id);

        if (queued >= 0) {
            this.queue.splice(queued, 1)[0]!.reject(new Error(SPEECH_CANCELLED));

            return;
        }

        if (this.active?.id === id) {
            void this.stopWorker(new Error(SPEECH_CANCELLED), false);
            this.next();
        }
    }

    /** Ends the worker, failing the clip it works on with `error` and, when `all`, every queued one too. */
    private stopWorker(error: Error, all = true): Promise<void> {
        const worker = this.worker;
        const active = this.active;

        this.worker = undefined;
        this.active = undefined;
        clearTimeout(this.idleTimer);
        active?.reject(error);

        if (all) for (const job of this.queue.splice(0)) job.reject(error);

        if (!worker) return Promise.resolve();

        // The process holds the model files open until it has exited, which on Windows blocks deleting them.
        const exited = new Promise<void>(resolve => {
            worker.on('exit', () => resolve());
            setTimeout(resolve, EXIT_WAIT_MS).unref?.();
        });

        worker.kill();

        return exited;
    }

    /** Stops the worker for good: the app is quitting. */
    dispose(): void {
        this.options.voice?.dispose();
        this.download?.controller.abort();
        void this.stopWorker(new Error(SPEECH_CANCELLED));
    }

    private next(): void {
        if (this.active) return;

        const job = this.queue.shift();

        if (!job) {
            this.armIdle();

            return;
        }

        clearTimeout(this.idleTimer);
        this.active = job;

        try {
            this.ensureWorker().postMessage({
                type: 'transcribe',
                id: job.id,
                samples: job.samples,
                sampleRate: SPEECH_SAMPLE_RATE,
                setup: this.setup(),
            });
        } catch (error) {
            // A worker that cannot start must not leave this clip holding the queue.
            this.active = undefined;
            job.reject(
                new Error(`Speech recognition failed: ${error instanceof Error ? error.message : String(error)}`)
            );
            this.next();
        }
    }

    private setup(): RecognizerSetup {
        const { runtime, root, model, threads } = this.options;
        const dir = modelDir(root, model);

        if ('unsupported' in runtime) throw new Error(runtime.unsupported);

        return {
            addon: runtime.addon,
            encoder: path.join(dir, model.encoder),
            decoder: path.join(dir, model.decoder),
            joiner: path.join(dir, model.joiner),
            tokens: path.join(dir, model.tokens),
            threads,
        };
    }

    private ensureWorker(): SpeechWorker {
        if (this.worker) return this.worker;

        const worker = this.options.fork();

        worker.on('message', reply => {
            if (worker !== this.worker || reply.id !== this.active?.id) return;

            const job = this.active;

            this.active = undefined;

            if (reply.type === 'result') job.resolve(reply.text.trim());
            else job.reject(new Error(`Speech recognition failed: ${reply.message}`));

            this.next();
        });
        worker.on('exit', () => {
            if (worker !== this.worker) return;

            this.worker = undefined;

            const job = this.active;

            this.active = undefined;
            job?.reject(new Error('The speech recognizer stopped unexpectedly, try again'));
            this.next();
        });
        this.worker = worker;

        return worker;
    }

    private armIdle(): void {
        clearTimeout(this.idleTimer);

        if (!this.worker) return;

        this.idleTimer = setTimeout(() => {
            if (!this.active && this.queue.length === 0) void this.stopWorker(new Error(SPEECH_CANCELLED));
        }, this.options.idleMs ?? IDLE_MS);
        this.idleTimer.unref?.();
    }
}
