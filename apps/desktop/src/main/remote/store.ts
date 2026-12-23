import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { sanitizeLinuxDistro } from '@clowdy/protocol';

import { type RemoteEnvironment, type RemoteEnvironmentInput } from '../../shared/remote';
import { isRemoteId, parseEnvironmentInput, RemoteInputError, type ValidateOptions } from './validate';

const FILE_VERSION = 1;

interface StoredFile {
    version: number;
    environments: RemoteEnvironment[];
}

export interface EnvironmentStoreOptions extends ValidateOptions {
    log?: (message: string) => void;
}

/**
 * The environments the person saved, in `<userData>/remote/environments.json` (mode 0600, written whole and renamed).
 * No secret is in it: SSH keeps the key, and the daemon's token lives in memory (`connection.ts`).
 */
export class EnvironmentStore {
    #environments: RemoteEnvironment[] = [];
    #queue: Promise<unknown> = Promise.resolve();
    readonly file: string;
    readonly #options: EnvironmentStoreOptions;

    constructor(
        readonly dir: string,
        options: EnvironmentStoreOptions = {}
    ) {
        this.file = path.join(dir, 'environments.json');
        this.#options = options;
    }

    /** Reads the file. One that cannot be read or parsed is set aside as `environments.json.bad` and the store starts empty. */
    async load(): Promise<void> {
        const text = await readFile(this.file, 'utf8').catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') this.#options.log?.(`The environments file cannot be read: ${error.code}`);

            return undefined;
        });

        this.#environments = [];

        if (text === undefined) return;

        let stored: Partial<StoredFile>;

        try {
            stored = JSON.parse(text) as Partial<StoredFile>;

            if (typeof stored !== 'object' || stored === null || !Array.isArray(stored.environments)) {
                throw new Error('Not an environments file');
            }
        } catch {
            this.#options.log?.('The environments file is not valid; it was set aside');
            await rename(this.file, `${this.file}.bad`).catch(() => undefined);

            return;
        }

        for (const candidate of stored.environments) {
            try {
                const input = parseEnvironmentInput(candidate, this.#options);

                if (input.id === undefined) throw new RemoteInputError('No id');

                this.#environments.push({ ...input, id: input.id });
            } catch {
                this.#options.log?.('An environment in the file is not valid; it was left out');
            }
        }
    }

    list(): RemoteEnvironment[] {
        return this.#environments.map(env => ({ ...env }));
    }

    get(id: string): RemoteEnvironment | undefined {
        const found = this.#environments.find(env => env.id === id);

        return found && { ...found };
    }

    validate(value: unknown): RemoteEnvironmentInput {
        return parseEnvironmentInput(value, this.#options);
    }

    /** Adds an environment, or replaces the one with the same id. Throws `RemoteInputError`. */
    async save(value: unknown): Promise<RemoteEnvironment> {
        const input: RemoteEnvironmentInput = parseEnvironmentInput(value, this.#options);
        const id = input.id ?? this.#newId();

        if (input.id !== undefined && !this.#environments.some(env => env.id === id)) {
            // A person does not choose an id: one that names nothing is not an edit.
            throw new RemoteInputError('That environment does not exist');
        }

        const environment: RemoteEnvironment = { ...input, id };

        await this.#change(() => {
            const index = this.#environments.findIndex(env => env.id === id);

            if (index === -1) this.#environments.push(environment);
            else this.#environments[index] = environment;
        });

        return { ...environment };
    }

    async remove(id: string): Promise<void> {
        await this.#change(() => {
            this.#environments = this.#environments.filter(env => env.id !== id);
        });
    }

    async setRemoteMachineIds(id: string, nextIds: Record<string, string>): Promise<boolean> {
        const existing = this.get(id);
        if (!existing) return false;
        const sanitized = parseEnvironmentInput({ ...existing, remoteMachineIds: nextIds });
        if (!sanitized.remoteMachineIds) return false;
        let updated = false;
        await this.#change(() => {
            const index = this.#environments.findIndex(env => env.id === id);
            if (index === -1) return;
            const current = this.#environments[index]!;
            const merged = { ...current.remoteMachineIds, ...sanitized.remoteMachineIds };
            const previous = current.remoteMachineIds ?? {};
            const keys = Object.keys(merged);
            if (keys.length === Object.keys(previous).length && keys.every(key => previous[key] === merged[key])) {
                return;
            }
            this.#environments[index] = {
                ...current,
                remoteMachineIds: merged,
            };
            updated = true;
        });
        return updated;
    }

    async setDistro(id: string, distro: string): Promise<boolean> {
        const sanitized = sanitizeLinuxDistro(distro);
        if (!sanitized) return false;
        let updated = false;
        await this.#change(() => {
            const index = this.#environments.findIndex(env => env.id === id);
            if (index === -1) return;
            const current = this.#environments[index]!;
            if (current.distro === sanitized) return;
            this.#environments[index] = { ...current, distro: sanitized };
            updated = true;
        });
        return updated;
    }

    #newId(): string {
        let id: string;

        do id = `env_${randomBytes(8).toString('hex')}`;
        while (this.#environments.some(env => env.id === id) || !isRemoteId(id));

        return id;
    }

    /** Applies a change and writes the file, one change at a time. */
    #change(apply: () => void): Promise<void> {
        const result = this.#queue.then(async () => {
            const previous = [...this.#environments];
            try {
                apply();
                await this.#write();
            } catch (error) {
                this.#environments = previous;
                throw error;
            }
        });

        this.#queue = result.catch(() => undefined);

        return result;
    }

    async #write(): Promise<void> {
        const stored: StoredFile = {
            version: FILE_VERSION,
            environments: this.#environments,
        };

        await mkdir(this.dir, { recursive: true, mode: 0o700 });

        const temp = `${this.file}.${process.pid}.tmp`;

        await writeFile(temp, `${JSON.stringify(stored, null, 4)}\n`, { mode: 0o600 });
        await rename(temp, this.file);
    }
}
