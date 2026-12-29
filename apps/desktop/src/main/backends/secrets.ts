import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { CLOUD_BACKEND_CONNECTION_ID } from '../../shared/backends';
import { isBackendConnectionId } from './ids';

export interface SecureStorage {
    isAsyncEncryptionAvailable(): Promise<boolean>;
    encryptStringAsync(value: string): Promise<Buffer>;
    decryptStringAsync(value: Buffer): Promise<{ result: string }>;
}

/** What a backend credential looks like: `randomBytes(32).toString('base64url')` is 43 characters. */
export const BACKEND_TOKEN = /^[A-Za-z0-9_-]{20,200}$/;

/** Member credentials of the remote backends, each encrypted by the system keychain in its own file; never in `connections.json`. */
export class BackendSecrets {
    #queue: Promise<unknown> = Promise.resolve();

    constructor(
        private readonly dir: string,
        private readonly storage: SecureStorage
    ) {}

    #serial<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.#queue.then(operation);

        this.#queue = result.catch(() => undefined);

        return result;
    }

    #file(id: string): string {
        if (!isBackendConnectionId(id) && id !== CLOUD_BACKEND_CONNECTION_ID) throw new Error('Invalid connection');

        return path.join(this.dir, `${id}.secret`);
    }

    async beginUpdate(id: string): Promise<void> {
        const file = this.#file(id);
        await mkdir(this.dir, { recursive: true, mode: 0o700 });
        await writeFile(`${file}.pending`, '', { mode: 0o600 });
    }

    async finishUpdate(id: string): Promise<void> {
        await rm(`${this.#file(id)}.pending`, { force: true });
    }

    save(id: string, token: string): Promise<void> {
        return this.#serial(async () => {
            const file = this.#file(id);

            if (!BACKEND_TOKEN.test(token)) throw new Error('Enter the member credential');

            if (!(await this.storage.isAsyncEncryptionAvailable())) {
                throw new Error('Secure storage is unavailable. Unlock your system keychain and try again');
            }

            let encrypted: Buffer;

            try {
                encrypted = await this.storage.encryptStringAsync(token);
            } catch {
                throw new Error('Could not protect the credential. Unlock your system keychain and try again');
            }

            await mkdir(this.dir, { recursive: true, mode: 0o700 });

            const temp = `${file}.${randomBytes(8).toString('hex')}.tmp`;

            try {
                await writeFile(temp, encrypted, { mode: 0o600, flag: 'wx' });
                await rename(temp, file);
            } finally {
                await rm(temp, { force: true });
            }
        });
    }

    /** The credential, or `undefined` when none is saved. Throws when it cannot be unlocked. */
    get(id: string): Promise<string | undefined> {
        return this.#serial(async () => {
            const pending = await readFile(`${this.#file(id)}.pending`).then(
                () => true,
                (error: NodeJS.ErrnoException) => {
                    if (error.code !== 'ENOENT') throw error;
                    return false;
                }
            );
            if (pending) throw new Error('Credential update was interrupted; remove this connection and add it again');
            const encrypted = await readFile(this.#file(id)).catch((error: NodeJS.ErrnoException) => {
                if (error.code === 'ENOENT') return undefined;

                throw error;
            });

            if (!encrypted) return undefined;

            if (!(await this.storage.isAsyncEncryptionAvailable())) {
                throw new Error('Secure storage is unavailable. Unlock your system keychain and try again');
            }

            try {
                const { result } = await this.storage.decryptStringAsync(encrypted);

                if (!BACKEND_TOKEN.test(result)) throw new Error('Invalid credential');

                return result;
            } catch {
                throw new Error('Could not unlock the credential. Add the backend again');
            }
        });
    }

    remove(id: string): Promise<void> {
        return this.#serial(() => rm(this.#file(id), { force: true }));
    }
}
