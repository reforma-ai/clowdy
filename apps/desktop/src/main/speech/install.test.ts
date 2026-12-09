import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { SPEECH_CANCELLED } from '../../shared/speech';
import { type Fetch, installModel, modelDir, modelInstalled, removeModel } from './install';

import type { SpeechModel } from './catalog';

const contents: Record<string, Uint8Array> = {
    'encoder.onnx': new Uint8Array(70_000).map((_, index) => index % 251),
    'tokens.txt': new TextEncoder().encode('a 0\nb 1\n'),
};

function modelOf(files: Record<string, Uint8Array>): SpeechModel {
    const list = Object.entries(files).map(([name, bytes]) => ({
        name,
        size: bytes.byteLength,
        sha256: createHash('sha256').update(bytes).digest('hex'),
    }));

    return {
        id: 'test-model',
        name: 'Test',
        credit: 'Test, MIT',
        url: 'https://example.com/model',
        size: list.reduce((total, file) => total + file.size, 0),
        base: 'https://models.example.com/rev',
        files: list,
        encoder: 'encoder.onnx',
        decoder: 'encoder.onnx',
        joiner: 'encoder.onnx',
        tokens: 'tokens.txt',
    };
}

/** Serves `served` by file name in chunks of 16 KB. */
function fetchOf(served: Record<string, Uint8Array>, onChunk?: (url: string, index: number) => void): Fetch {
    return async (url, { signal }) => {
        const bytes = served[url.split('/').pop()!];

        if (!bytes) return new Response('missing', { status: 404 });

        let offset = 0;
        let index = 0;

        return new Response(
            new ReadableStream<Uint8Array>({
                pull(controller) {
                    if (signal.aborted) {
                        controller.error(signal.reason);

                        return;
                    }

                    onChunk?.(url, index++);

                    if (offset >= bytes.byteLength) {
                        controller.close();

                        return;
                    }

                    controller.enqueue(bytes.slice(offset, offset + 16_384));
                    offset += 16_384;
                },
            })
        );
    };
}

let root: string;

beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'clowdy-speech-'));
});

afterEach(async () => {
    await rm(root, { recursive: true, force: true });
});

describe('installModel', () => {
    test('installs every file, checked, with progress up to the total', async () => {
        const model = modelOf(contents);
        const progress: number[] = [];

        expect(await modelInstalled(root, model)).toBe(false);

        await installModel(root, model, {
            fetch: fetchOf(contents),
            signal: new AbortController().signal,
            onProgress: (received, total) => {
                expect(total).toBe(model.size);
                progress.push(received);
            },
        });

        expect(await modelInstalled(root, model)).toBe(true);
        expect(await readFile(path.join(modelDir(root, model), 'tokens.txt'), 'utf8')).toBe('a 0\nb 1\n');
        expect(progress.at(-1)).toBe(model.size);
        expect(progress).toEqual([...progress].sort((a, b) => a - b));
        expect(await readdir(path.join(root, 'models'))).toEqual(['test-model']);
    });

    test('refuses a file that does not match its checksum and leaves nothing', async () => {
        const model = modelOf(contents);
        const tampered = { ...contents, 'tokens.txt': new TextEncoder().encode('a 9\nb 1\n') };

        await expect(
            installModel(root, model, {
                fetch: fetchOf(tampered),
                signal: new AbortController().signal,
                onProgress: () => undefined,
            })
        ).rejects.toThrow('tokens.txt does not match its checksum');
        expect(await readdir(path.join(root, 'models'))).toEqual([]);
    });

    test('refuses a short or a long file', async () => {
        const model = modelOf(contents);
        const short = { ...contents, 'encoder.onnx': contents['encoder.onnx']!.slice(0, 1000) };
        const long = { ...contents, 'tokens.txt': new TextEncoder().encode('a 0\nb 1\nc 2\n') };
        const options = { signal: new AbortController().signal, onProgress: () => undefined };

        await expect(installModel(root, model, { ...options, fetch: fetchOf(short) })).rejects.toThrow('ended early');
        await expect(installModel(root, model, { ...options, fetch: fetchOf(long) })).rejects.toThrow(
            'larger than expected'
        );
        expect(await modelInstalled(root, model)).toBe(false);
    });

    test('reports an HTTP failure', async () => {
        const model = modelOf(contents);

        await expect(
            installModel(root, model, {
                fetch: fetchOf({}),
                signal: new AbortController().signal,
                onProgress: () => undefined,
            })
        ).rejects.toThrow('answered 404');
    });

    test('cancels mid-file and leaves nothing', async () => {
        const model = modelOf(contents);
        const controller = new AbortController();

        await expect(
            installModel(root, model, {
                fetch: fetchOf(contents, (_url, index) => {
                    if (index === 2) controller.abort();
                }),
                signal: controller.signal,
                onProgress: () => undefined,
            })
        ).rejects.toThrow(SPEECH_CANCELLED);
        expect(await readdir(path.join(root, 'models'))).toEqual([]);
    });

    test('replaces a damaged install whole', async () => {
        const model = modelOf(contents);
        const options = { fetch: fetchOf(contents), signal: new AbortController().signal, onProgress: () => undefined };

        await installModel(root, model, options);
        await writeFile(path.join(modelDir(root, model), 'tokens.txt'), 'x');
        expect(await modelInstalled(root, model)).toBe(false);

        await installModel(root, model, options);
        expect(await modelInstalled(root, model)).toBe(true);

        await removeModel(root, model);
        expect(await modelInstalled(root, model)).toBe(false);
    });
});
