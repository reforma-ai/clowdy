import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { CLOUD_BACKEND_CONNECTION_ID } from '../../shared/backends';
import { isBackendConnectionId } from './ids';
import { checkBackendSsh } from './ssh';

import type { BackendProfileAvatar } from '@clowdy/protocol';
import type { BackendSsh } from '../../shared/backends';

/** What `connections.json` keeps of a remote backend. No credential: those are in `secrets.ts`. */
export interface StoredConnection {
    id: string;
    ssh?: BackendSsh;
    identityRejected?: boolean;
    name: string;
    url: string;
    /** PEM of the pinned certificate authority; not a secret. */
    ca: string | null;
    backendId: string;
    userId: string;
    /** The member's name as the backend gave it when the connection was added or refreshed. */
    userName?: string;
    /** The member's verified email when provided by the backend. */
    userEmail?: string | null;
    /** The member's avatar preference (`gaze`, hashed `gravatar`, or uploaded `dataUrl`). */
    userAvatar?: BackendProfileAvatar;
    /** This computer left the backend here, but the backend did not confirm revoking its machine yet. */
    revocationPending?: { machineId: string };
}

interface StoredFile {
    version: 1;
    connections: StoredConnection[];
}

const isText = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max;

function validAvatar(value: unknown): value is BackendProfileAvatar {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    const avatar = value as Record<string, unknown>;
    if (avatar.kind === 'gaze') return true;
    if (avatar.kind === 'gravatar') return isText(avatar.url, 512) && avatar.url.startsWith('https://');
    if (avatar.kind === 'upload')
        return isText(avatar.dataUrl, 2 * 1024 * 1024) && avatar.dataUrl.startsWith('data:image/');
    return false;
}

function valid(value: unknown): value is StoredConnection {
    if (typeof value !== 'object' || value === null) return false;

    const c = value as Record<string, unknown>;

    if (c.ssh !== undefined) {
        try {
            checkBackendSsh(c.ssh as BackendSsh);
        } catch {
            return false;
        }
    }

    return (
        (isBackendConnectionId(c.id) || c.id === CLOUD_BACKEND_CONNECTION_ID) &&
        isText(c.name, 80) &&
        c.name.length > 0 &&
        isText(c.url, 2048) &&
        (c.ca === null || isText(c.ca, 64 * 1024)) &&
        isText(c.backendId, 200) &&
        isText(c.userId, 200) &&
        (c.userName === undefined || isText(c.userName, 200)) &&
        (c.userEmail === undefined || c.userEmail === null || isText(c.userEmail, 320)) &&
        (c.userAvatar === undefined || validAvatar(c.userAvatar)) &&
        (c.revocationPending === undefined ||
            (typeof c.revocationPending === 'object' &&
                c.revocationPending !== null &&
                isText((c.revocationPending as Record<string, unknown>).machineId, 200) &&
                (c.revocationPending as { machineId: string }).machineId.length > 0))
    );
}

/** `<userData>/backends/connections.json` (folder 0700, file 0600, written whole and renamed): the remote backends this app is connected to. */
export class ConnectionStore {
    #connections: StoredConnection[] = [];
    #queue: Promise<unknown> = Promise.resolve();
    readonly file: string;

    constructor(
        readonly dir: string,
        private readonly log: (message: string) => void = () => undefined
    ) {
        this.file = path.join(dir, 'connections.json');
    }

    async load(): Promise<void> {
        this.#connections = [];

        const text = await readFile(this.file, 'utf8').catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') this.log(`The connections file cannot be read: ${error.code}`);

            return undefined;
        });

        if (text === undefined) return;

        try {
            const stored = JSON.parse(text) as Partial<StoredFile>;

            if (!Array.isArray(stored.connections)) throw new Error('Not a connections file');

            this.#connections = stored.connections.filter(valid).map(c => ({ ...c }));
        } catch {
            this.log('The connections file is not valid; it was set aside');
            await rename(this.file, `${this.file}.bad`).catch(() => undefined);
        }
    }

    list(): StoredConnection[] {
        return this.#connections.map(c => ({ ...c }));
    }

    get(id: string): StoredConnection | undefined {
        const found = this.#connections.find(c => c.id === id);

        return found && { ...found };
    }

    save(connection: StoredConnection): Promise<void> {
        return this.#change(() => {
            const index = this.#connections.findIndex(c => c.id === connection.id);

            if (index === -1) this.#connections.push({ ...connection });
            else this.#connections[index] = { ...connection };
        });
    }

    remove(id: string): Promise<void> {
        return this.#change(() => {
            this.#connections = this.#connections.filter(c => c.id !== id);
        });
    }

    #change(apply: () => void): Promise<void> {
        const result = this.#queue.then(async () => {
            const previous = [...this.#connections];

            try {
                apply();
                await this.#write();
            } catch (error) {
                this.#connections = previous;

                throw error;
            }
        });

        this.#queue = result.catch(() => undefined);

        return result;
    }

    async #write(): Promise<void> {
        const stored: StoredFile = { version: 1, connections: this.#connections };
        const temp = `${this.file}.${randomBytes(4).toString('hex')}.tmp`;

        await mkdir(this.dir, { recursive: true, mode: 0o700 });

        try {
            await writeFile(temp, `${JSON.stringify(stored, null, 4)}\n`, { mode: 0o600 });
            await rename(temp, this.file);
        } finally {
            await rm(temp, { force: true });
        }
    }
}
