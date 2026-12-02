import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { isRemoteId } from './validate';

export interface SecureStorage {
    isEncryptionAvailable(): boolean;
    encryptString(value: string): Buffer;
    decryptString(value: Buffer): string;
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

    save(id: string, token: string): Promise<void> {
        return this.#serial(() => this.#save(id, token));
    }

    async #save(id: string, token: string): Promise<void> {
        const file = this.#file(id);
        if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('Enter the server token');
        if (!this.storage.isEncryptionAvailable()) {
            throw new Error('Secure storage is unavailable. Unlock your system keychain and try again');
        }
        let encrypted: Buffer;
        try {
            encrypted = this.storage.encryptString(token);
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

    get(id: string): Promise<string | undefined> {
        return this.#serial(() => this.#get(id));
    }

    async #get(id: string): Promise<string | undefined> {
        const file = this.#file(id);
        const encrypted = await readFile(file).catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return undefined;
            throw error;
        });
        if (!encrypted) return undefined;
        if (!this.storage.isEncryptionAvailable()) {
            throw new Error('Secure storage is unavailable. Unlock your system keychain and try again');
        }
        try {
            const token = this.storage.decryptString(encrypted);
            if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('Invalid token');
            return token;
        } catch {
            throw new Error('Could not unlock the server token. Enter it again in the server settings');
        }
    }

    remove(id: string): Promise<void> {
        return this.#serial(() => rm(this.#file(id), { force: true }));
    }
}
