import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
    type EnrolledEnvironment,
    isEnrolledEnvironment,
    type RemoteEnvironment,
    type RemoteEnvironmentInput,
} from '../../shared/remote';
import { isRemoteId, parseEnvironmentInput, RemoteInputError, type ValidateOptions } from './validate';

const FILE_VERSION = 1;

interface StoredFile {
    version: number;
    activeId: string | null;
    enrolled?: EnrolledEnvironment;
    environments: RemoteEnvironment[];
}

export interface EnvironmentStoreOptions extends ValidateOptions {
    log?: (message: string) => void;
}

/**
 * The environments the person saved, in `<userData>/remote/environments.json` (mode 0600, written whole and renamed),
 * and which one is active. No secret is in it: SSH keeps the key, and the daemon's token lives in memory (`connection.ts`).
 */
export class EnvironmentStore {
    #environments: RemoteEnvironment[] = [];
    #activeId: string | null = null;
    #enrolled?: EnrolledEnvironment;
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
    async load({ restoreEnrolled = true } = {}): Promise<void> {
        const text = await readFile(this.file, 'utf8').catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') this.#options.log?.(`The environments file cannot be read: ${error.code}`);

            return undefined;
        });

        this.#environments = [];
        this.#activeId = null;
        this.#enrolled = undefined;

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

        if (restoreEnrolled && isEnrolledEnvironment(stored.enrolled)) {
            const { connectionId, backendId, userId, machineId } = stored.enrolled;
            this.#enrolled = { connectionId, backendId, userId, machineId };
            return;
        }
        this.#activeId = this.#environments.some(env => env.id === stored.activeId)
            ? (stored.activeId as string)
            : null;
    }

    list(): RemoteEnvironment[] {
        return this.#environments.map(env => ({ ...env }));
    }

    get(id: string): RemoteEnvironment | undefined {
        const found = this.#environments.find(env => env.id === id);

        return found && { ...found };
    }

    get enrolled(): EnrolledEnvironment | undefined {
        return this.#enrolled && { ...this.#enrolled };
    }

    async setEnrolled(selection: EnrolledEnvironment): Promise<void> {
        if (!isEnrolledEnvironment(selection)) throw new RemoteInputError('Invalid enrolled selection');
        const { connectionId, backendId, userId, machineId } = selection;
        await this.#change(() => {
            this.#activeId = null;
            this.#enrolled = { connectionId, backendId, userId, machineId };
        });
    }

    get activeId(): string | null {
        return this.#activeId;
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

            if (this.#activeId === id) this.#activeId = null;
        });
    }

    async setActive(id: string | null): Promise<void> {
        if (id !== null && !this.#environments.some(env => env.id === id)) {
            throw new RemoteInputError('That environment does not exist');
        }

        await this.#change(() => {
            this.#activeId = id;
            this.#enrolled = undefined;
        });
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
            const activeId = this.#activeId;
            const enrolled = this.#enrolled;
            try {
                apply();
                await this.#write();
            } catch (error) {
                this.#environments = previous;
                this.#activeId = activeId;
                this.#enrolled = enrolled;
                throw error;
            }
        });

        this.#queue = result.catch(() => undefined);

        return result;
    }

    async #write(): Promise<void> {
        const stored: StoredFile = {
            version: FILE_VERSION,
            activeId: this.#activeId,
            environments: this.#environments,
            ...(this.#enrolled && { enrolled: this.#enrolled }),
        };

        await mkdir(this.dir, { recursive: true, mode: 0o700 });

        const temp = `${this.file}.${process.pid}.tmp`;

        await writeFile(temp, `${JSON.stringify(stored, null, 4)}\n`, { mode: 0o600 });
        await rename(temp, this.file);
    }
}
