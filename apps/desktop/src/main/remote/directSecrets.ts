import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { isRemoteId } from './validate';

export interface SecureStorage {
    isAsyncEncryptionAvailable(): Promise<boolean>;
    encryptStringAsync(value: string): Promise<Buffer>;
    decryptStringAsync(value: Buffer): Promise<{ result: string }>;
}

/** Stores only OS-encrypted tokens in a private directory, separate from environment metadata. */
export class DirectSecrets {
    #queue: Promise<unknown> = Promise.resolve();

    #serial<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.#queue.then(operation);
        this.#queue = result.catch(() => undefined);
        return result;
    }

    constructor(
        private readonly dir: string,
        private readonly storage: SecureStorage
    ) {}

    #file(id: string): string {
        if (!isRemoteId(id)) throw new Error('Invalid environment');
        return path.join(this.dir, `${id}.secret`);
    }

    save(id: string, token: string, binding?: string, previousBinding?: string, previousBound = false): Promise<void> {
        return this.#serial(() => this.#save(id, token, binding, previousBinding, previousBound));
    }

    async #save(
        id: string,
        token: string,
        binding?: string,
        previousBinding?: string,
        previousBound = false
    ): Promise<void> {
        const file = this.#file(id);
        if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('Enter the server token');
        if (!(await this.storage.isAsyncEncryptionAvailable())) {
            throw new Error('Secure storage is unavailable. Unlock your system keychain and try again');
        }
        let encrypted: Buffer;
        // Keep the current destination's credential until metadata selects the new one.
        // A crash between the two atomic file replacements can then use either pair.
        const previousToken =
            previousBinding !== undefined && previousBinding !== binding
                ? await this.#get(id, previousBinding, previousBound).catch(() => undefined)
                : undefined;
        try {
            encrypted = await this.storage.encryptStringAsync(
                binding === undefined
                    ? token
                    : JSON.stringify({
                          token,
                          binding,
                          ...(previousToken && { previous: { token: previousToken, binding: previousBinding } }),
                      })
            );
        } catch {
            throw new Error('Could not protect the server token. Unlock your system keychain and try again');
        }
        await mkdir(this.dir, { recursive: true, mode: 0o700 });
        const temp = `${file}.${randomBytes(8).toString('hex')}.tmp`;
        try {
            await writeFile(temp, encrypted, { mode: 0o600, flag: 'wx' });
            await rename(temp, file);
        } finally {
            await rm(temp, { force: true });
        }
    }

    get(id: string, binding?: string, requireBound = false): Promise<string | undefined> {
        return this.#serial(() => this.#get(id, binding, requireBound));
    }

    async #get(id: string, binding?: string, requireBound = false): Promise<string | undefined> {
        const file = this.#file(id);
        const encrypted = await readFile(file).catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return undefined;
            throw error;
        });
        if (!encrypted) return undefined;
        if (!(await this.storage.isAsyncEncryptionAvailable())) {
            throw new Error('Secure storage is unavailable. Unlock your system keychain and try again');
        }
        try {
            const { result: value } = await this.storage.decryptStringAsync(encrypted);
            let token = value;
            if (requireBound && !value.startsWith('{')) return undefined;
            if (value.startsWith('{')) {
                const record = JSON.parse(value) as {
                    token?: unknown;
                    binding?: unknown;
                    previous?: { token?: unknown; binding?: unknown };
                };
                const match = record.binding === binding ? record : record.previous;
                if (!match || match.binding !== binding) return undefined;
                if (typeof match.token !== 'string') throw new Error('Invalid token');
                token = match.token;
            }
            if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('Invalid token');
            return token;
        } catch {
            throw new Error('Could not unlock the server token. Enter it again in the server settings');
        }
    }

    /** Encrypted bytes for rollback; no plaintext leaves secure storage. */
    snapshot(id: string): Promise<Buffer | undefined> {
        return this.#serial(() =>
            readFile(this.#file(id)).catch((error: NodeJS.ErrnoException) => {
                if (error.code === 'ENOENT') return undefined;
                throw error;
            })
        );
    }

    restore(id: string, encrypted: Buffer | undefined): Promise<void> {
        return this.#serial(async () => {
            const file = this.#file(id);
            if (!encrypted) {
                await rm(file, { force: true });
                return;
            }
            const temp = `${file}.${randomBytes(8).toString('hex')}.tmp`;
            try {
                await writeFile(temp, encrypted, { mode: 0o600, flag: 'wx' });
                await rename(temp, file);
            } finally {
                await rm(temp, { force: true });
            }
        });
    }

    remove(id: string): Promise<void> {
        return this.#serial(() => rm(this.#file(id), { force: true }));
    }
}
