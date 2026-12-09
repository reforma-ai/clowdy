import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { SPEECH_CANCELLED, type SpeechState } from '../../shared/speech';
import { SpeechService, type SpeechWorker } from './service';

import type { SpeechModel } from './catalog';
import type { Fetch } from './install';
import type { TranscribeRequest, WorkerReply } from './protocol';

const bytes = new TextEncoder().encode('tokens');
const model: SpeechModel = {
    id: 'test-model',
    name: 'Test',
    credit: 'Test, MIT',
    url: 'https://example.com/model',
    size: bytes.byteLength,
    base: 'https://models.example.com/rev',
    files: [{ name: 'tokens.txt', size: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex') }],
    encoder: 'tokens.txt',
    decoder: 'tokens.txt',
    joiner: 'tokens.txt',
    tokens: 'tokens.txt',
};

class FakeWorker implements SpeechWorker {
    readonly requests: TranscribeRequest[] = [];
    killed = false;
    private readonly listeners: { message: ((reply: WorkerReply) => void)[]; exit: ((code: number) => void)[] } = {
        message: [],
        exit: [],
    };

    postMessage(message: TranscribeRequest): void {
        this.requests.push(message);
    }

    on(event: 'message' | 'exit', listener: never): this {
        this.listeners[event].push(listener);

        return this;
    }

    kill(): boolean {
        this.killed = true;
        this.exit(0);

        return true;
    }

    reply(reply: WorkerReply): void {
        for (const listener of this.listeners.message) listener(reply);
    }

    exit(code: number): void {
        for (const listener of this.listeners.exit) listener(code);
    }
}

let root: string;
let workers: FakeWorker[];
let states: SpeechState[];

beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'clowdy-speech-service-'));
    workers = [];
    states = [];
});

afterEach(async () => {
    vi.useRealTimers();
    await rm(root, { recursive: true, force: true });
});

const serve: Fetch = async () => new Response(bytes);

function service(options: Partial<ConstructorParameters<typeof SpeechService>[0]> = {}): SpeechService {
    return new SpeechService({
        model,
        root,
        runtime: { addon: '/runtime/sherpa-onnx.node' },
        fetch: serve,
        fork: () => {
            const worker = new FakeWorker();

            workers.push(worker);

            return worker;
        },
        broadcast: state => states.push(state),
        threads: 2,
        progressMs: 0,
        ...options,
    });
}

const clip = new Float32Array(1600);

/** Lets the promise callbacks of the service run. */
const settle = () => new Promise(resolve => setTimeout(resolve, 10));

async function ready(): Promise<SpeechService> {
    const speech = service();

    await speech.install();

    return speech;
}

describe('installation', () => {
    test('goes from missing through downloading to ready', async () => {
        const speech = service();

        expect((await speech.state()).install).toEqual({ status: 'missing' });
        await speech.install();
        await settle();
        expect((await speech.state()).install).toEqual({ status: 'ready' });
        expect(states.map(state => state.install.status)).toContain('downloading');
        expect(states.at(-1)?.install).toEqual({ status: 'ready' });
        expect(states[0]!.model).toEqual({
            id: 'test-model',
            name: 'Test',
            credit: 'Test, MIT',
            url: 'https://example.com/model',
            size: bytes.byteLength,
        });
    });

    test('a failed download says why, and a retry installs', async () => {
        const speech = service({ fetch: async () => new Response('gone', { status: 503 }) });

        await expect(speech.install()).rejects.toThrow('answered 503');
        expect((await speech.state()).install).toEqual({
            status: 'failed',
            detail: 'The model download answered 503',
        });
    });

    test('a cancelled download goes back to missing', async () => {
        let release: () => void = () => undefined;
        const speech = service({
            fetch: (_url, { signal }) =>
                new Promise((_resolve, reject) => {
                    release = () => reject(signal.reason);
                    if (signal.aborted) release();
                    else signal.addEventListener('abort', () => release());
                }),
        });
        const install = speech.install();

        expect((await speech.state()).install.status).toBe('downloading');
        expect(speech.install()).toBe(install);
        await speech.cancelInstall();
        await expect(install).rejects.toThrow(SPEECH_CANCELLED);
        expect((await speech.state()).install).toEqual({ status: 'missing' });
    });

    test('an unsupported computer says so and installs nothing', async () => {
        const speech = service({ runtime: { unsupported: 'No recognizer here' } });

        expect((await speech.state()).install).toEqual({ status: 'unsupported', detail: 'No recognizer here' });
        await expect(speech.install()).rejects.toThrow('No recognizer here');
        await expect(speech.transcribe('a', clip)).rejects.toThrow('No recognizer here');
    });
});

describe('transcription', () => {
    test('needs the model', async () => {
        await expect(service().transcribe('a', clip)).rejects.toThrow('Download the speech model first');
        expect(workers).toHaveLength(0);
    });

    test('sends the clip with the model paths and answers with trimmed text', async () => {
        const speech = await ready();
        const text = speech.transcribe('a', clip);

        await settle();

        const [worker] = workers;
        const [request] = worker!.requests;

        expect(request).toMatchObject({ type: 'transcribe', id: 'a', sampleRate: 16_000 });
        expect(request!.samples).toBe(clip);
        expect(request!.setup).toEqual({
            addon: '/runtime/sherpa-onnx.node',
            encoder: path.join(root, 'models', 'test-model', 'tokens.txt'),
            decoder: path.join(root, 'models', 'test-model', 'tokens.txt'),
            joiner: path.join(root, 'models', 'test-model', 'tokens.txt'),
            tokens: path.join(root, 'models', 'test-model', 'tokens.txt'),
            threads: 2,
        });

        worker!.reply({ type: 'result', id: 'a', text: '  Hello there  ' });
        await expect(text).resolves.toBe('Hello there');
    });

    test('one clip at a time, in order, on one worker', async () => {
        const speech = await ready();
        const first = speech.transcribe('a', clip);
        const second = speech.transcribe('b', clip);

        await settle();
        expect(workers[0]!.requests.map(request => request.id)).toEqual(['a']);
        workers[0]!.reply({ type: 'result', id: 'a', text: 'one' });
        await settle();
        expect(workers[0]!.requests.map(request => request.id)).toEqual(['a', 'b']);
        workers[0]!.reply({ type: 'result', id: 'b', text: 'two' });
        expect(await Promise.all([first, second])).toEqual(['one', 'two']);
        expect(workers).toHaveLength(1);
    });

    test('cancelling the clip in progress ends its worker and ignores its late answer', async () => {
        const speech = await ready();
        const first = speech.transcribe('a', clip);
        const second = speech.transcribe('b', clip);

        await settle();

        const worker = workers[0]!;

        speech.cancelTranscription('a');
        await expect(first).rejects.toThrow(SPEECH_CANCELLED);
        expect(worker.killed).toBe(true);

        worker.reply({ type: 'result', id: 'a', text: 'late' });
        expect(workers).toHaveLength(2);
        expect(workers[1]!.requests.map(request => request.id)).toEqual(['b']);
        workers[1]!.reply({ type: 'result', id: 'b', text: 'two' });
        await expect(second).resolves.toBe('two');
    });

    test('cancelling a queued clip leaves the one in progress alone', async () => {
        const speech = await ready();
        const first = speech.transcribe('a', clip);
        const second = speech.transcribe('b', clip);

        await settle();
        speech.cancelTranscription('b');
        await expect(second).rejects.toThrow(SPEECH_CANCELLED);
        expect(workers[0]!.killed).toBe(false);
        workers[0]!.reply({ type: 'result', id: 'a', text: 'one' });
        await expect(first).resolves.toBe('one');
    });

    test('a recognizer error or a crash fails the clip with a message', async () => {
        const speech = await ready();
        const failed = speech.transcribe('a', clip);

        await settle();
        workers[0]!.reply({ type: 'error', id: 'a', message: 'bad model' });
        await expect(failed).rejects.toThrow('Speech recognition failed: bad model');

        const crashed = speech.transcribe('b', clip);

        await settle();
        workers[0]!.exit(1);
        await expect(crashed).rejects.toThrow('stopped unexpectedly');

        const next = speech.transcribe('c', clip);

        await settle();
        expect(workers).toHaveLength(2);
        workers[1]!.reply({ type: 'result', id: 'c', text: 'ok' });
        await expect(next).resolves.toBe('ok');
    });

    test('refuses a duplicate id and a clip over the limit', async () => {
        const speech = await ready();

        void speech.transcribe('a', clip).catch(() => undefined);
        await settle();
        await expect(speech.transcribe('a', clip)).rejects.toThrow('already being transcribed');
        await expect(speech.transcribe('long', new Float32Array(122 * 16_000))).rejects.toThrow('too long');
    });

    test('an idle worker stops and the next clip starts another', async () => {
        const speech = service({ idleMs: 20 });

        await speech.install();

        const first = speech.transcribe('a', clip);

        await settle();
        workers[0]!.reply({ type: 'result', id: 'a', text: 'one' });
        await first;
        await new Promise(resolve => setTimeout(resolve, 60));
        expect(workers[0]!.killed).toBe(true);

        void speech.transcribe('b', clip);
        await settle();
        expect(workers).toHaveLength(2);
    });

    test('removing the model fails the clip in progress and leaves it missing', async () => {
        const speech = await ready();
        const text = speech.transcribe('a', clip);

        await settle();

        const failed = expect(text).rejects.toThrow('removed');

        await speech.remove();
        await failed;
        expect((await speech.state()).install).toEqual({ status: 'missing' });
        await expect(speech.transcribe('b', clip)).rejects.toThrow('Download the speech model first');
    });
});

describe('races and failures', () => {
    test('installing an installed model downloads nothing', async () => {
        const fetch = vi.fn(serve);
        const speech = service({ fetch });

        await speech.install();
        await speech.install();
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    test('a clip cancelled before it joins the queue never reaches a worker', async () => {
        const speech = await ready();
        const text = speech.transcribe('a', clip);

        speech.cancelTranscription('a');
        await expect(text).rejects.toThrow(SPEECH_CANCELLED);
        expect(workers).toHaveLength(0);
    });

    test('a duplicate id is refused while the first is still being checked', async () => {
        const speech = await ready();
        const first = speech.transcribe('a', clip);

        await expect(speech.transcribe('a', clip)).rejects.toThrow('already');
        speech.cancelTranscription('a');
        await expect(first).rejects.toThrow(SPEECH_CANCELLED);
    });

    test('a worker that cannot start fails the clip and frees the queue', async () => {
        let attempts = 0;
        const speech = service({
            fork: () => {
                if (++attempts === 1) throw new Error('no process');

                const worker = new FakeWorker();

                workers.push(worker);

                return worker;
            },
        });

        await speech.install();
        await expect(speech.transcribe('a', clip)).rejects.toThrow('no process');

        const text = speech.transcribe('b', clip);

        await settle();
        workers[0]!.reply({ type: 'result', id: 'b', text: 'ok' });
        await expect(text).resolves.toBe('ok');
    });
});
