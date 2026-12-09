import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';

import { SPEECH_CANCELLED } from '../../shared/speech';

import type { SpeechModel } from './catalog';

export type Fetch = (url: string, init: { signal: AbortSignal }) => Promise<Response>;

/** The folder an installed model lives in, under the app's speech folder. */
export function modelDir(root: string, model: SpeechModel): string {
    return path.join(root, 'models', model.id);
}

/** Whether every file of the model is in its folder at its pinned size. The hashes were checked when it was installed. */
export async function modelInstalled(root: string, model: SpeechModel): Promise<boolean> {
    const dir = modelDir(root, model);

    for (const file of model.files) {
        const info = await stat(path.join(dir, file.name)).catch(() => undefined);

        if (!info?.isFile() || info.size !== file.size) return false;
    }

    return true;
}

export async function removeModel(root: string, model: SpeechModel): Promise<void> {
    await rm(modelDir(root, model), { recursive: true, force: true });
}

/**
 * Downloads the model's files into a folder beside its own, checks each against its pinned size and SHA-256 while it
 * streams, and only then renames that folder into place, so the model folder is either whole or absent. `onProgress` gets
 * the bytes received of all files so far. Rejects with `SPEECH_CANCELLED` when `signal` aborts, and leaves nothing behind
 * in either case.
 */
export async function installModel(
    root: string,
    model: SpeechModel,
    {
        fetch,
        signal,
        onProgress,
    }: { fetch: Fetch; signal: AbortSignal; onProgress: (received: number, total: number) => void }
): Promise<void> {
    const target = modelDir(root, model);
    const staging = `${target}.partial`;
    let received = 0;

    await rm(staging, { recursive: true, force: true });
    await mkdir(staging, { recursive: true });

    try {
        for (const file of model.files) {
            signal.throwIfAborted();
            await downloadFile(`${model.base}/${file.name}`, path.join(staging, file.name), file, {
                fetch,
                signal,
                onBytes: bytes => {
                    received += bytes;
                    onProgress(received, model.size);
                },
            });
        }

        await rm(target, { recursive: true, force: true });
        await rename(staging, target);
    } catch (error) {
        await rm(staging, { recursive: true, force: true });

        throw signal.aborted ? new Error(SPEECH_CANCELLED) : error;
    }
}

async function downloadFile(
    url: string,
    destination: string,
    expected: { name: string; size: number; sha256: string },
    { fetch, signal, onBytes }: { fetch: Fetch; signal: AbortSignal; onBytes: (bytes: number) => void }
): Promise<void> {
    const response = await fetch(url, { signal }).catch((error: unknown) => {
        if (signal.aborted) throw error;

        throw new Error('Could not reach the model download, check the connection and try again');
    });

    if (!response.ok || !response.body) throw new Error(`The model download answered ${response.status}`);

    const hash = createHash('sha256');
    const out = createWriteStream(destination);
    const closed = new Promise<void>((resolve, reject) => {
        out.once('close', resolve);
        out.once('error', reject);
    });
    const reader = response.body.getReader();
    let size = 0;

    // Settled by a disk error while the loop waits on `drain`, which then never comes; also keeps it from going unhandled.
    closed.catch(() => undefined);

    try {
        for (;;) {
            const { done, value } = await reader.read();

            if (done) break;

            size += value.byteLength;

            if (size > expected.size) throw new Error(`${expected.name} is larger than expected`);

            hash.update(value);

            // Waits for the disk when the write buffer is full, so a fast network does not hold the file in memory.
            if (!out.write(value))
                await Promise.race([new Promise<void>(resolve => out.once('drain', resolve)), closed]);

            onBytes(value.byteLength);
        }
    } finally {
        void reader.cancel().catch(() => undefined);
        out.end();
        await closed.catch(() => undefined);
    }

    if (out.errored) throw out.errored;

    if (size !== expected.size) throw new Error(`${expected.name} ended early, try again`);

    if (hash.digest('hex') !== expected.sha256) throw new Error(`${expected.name} does not match its checksum`);
}
