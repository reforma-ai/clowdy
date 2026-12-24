import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';

const MAX_CACHE_BYTES = 32 * 1024 * 1024;

/** Keys include the backend/account identity chosen by the caller. Hashing keeps filenames bounded and path-safe. */
export function cacheFilename(key: unknown): string {
    if (typeof key !== 'string' || !key.trim() || key.length > 1024 || /[\0\r\n]/.test(key)) {
        throw new Error('The cache key is not valid');
    }
    return `${createHash('sha256').update(key).digest('hex')}.json`;
}

export function checkCacheValue(value: unknown): asserts value is string | null {
    if (value === null) return;
    if (typeof value !== 'string' || Buffer.byteLength(value) > MAX_CACHE_BYTES) {
        throw new Error('The cache value is not valid');
    }
    JSON.parse(value);
}

/** Durable renderer cache/outbox files. Writes and deletes are ordered, and reads wait for preceding writes. */
export class BackendCache {
    #queue: Promise<unknown> = Promise.resolve();

    constructor(readonly dir: string) {}

    async read(key: string): Promise<string | null> {
        const file = path.join(this.dir, cacheFilename(key));
        await this.#queue;
        try {
            const value = await readFile(file, 'utf8');
            checkCacheValue(value);
            return value;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
            throw error;
        }
    }

    write(key: string, value: string | null): Promise<void> {
        const file = path.join(this.dir, cacheFilename(key));
        checkCacheValue(value);
        const result = this.#queue.then(async () => {
            await mkdir(this.dir, { recursive: true, mode: 0o700 });
            await chmod(this.dir, 0o700);
            if (value === null) {
                await rm(file, { force: true });
            } else {
                const temp = `${file}.${randomUUID()}.tmp`;
                try {
                    const handle = await open(temp, 'wx', 0o600);
                    try {
                        await handle.writeFile(value, 'utf8');
                        await handle.sync();
                    } finally {
                        await handle.close();
                    }
                    await rename(temp, file);
                } finally {
                    await rm(temp, { force: true });
                }
            }
            // Windows does not support opening directories for fsync.
            if (process.platform !== 'win32') {
                const directory = await open(this.dir, 'r');
                try {
                    await directory.sync();
                } finally {
                    await directory.close();
                }
            }
        });
        this.#queue = result.catch(() => undefined);
        return result;
    }
}
