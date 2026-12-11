import { makeAutoObservable, runInAction } from 'mobx';

import { reasonOf } from '../remote/remoteActions';
import { isConnected } from './backendsView';

import type { BackendMachineView, BackendTeam, WorkerBackendLink, WorkerBackendState } from '@clowdy/protocol';
import type { BackendConnection, BackendMethod, BackendRequest, BackendsBridge } from '../../../shared/backends';
import type { Transport } from '../../daemon/transport';

/** What one connected backend told the page: the machines the person may see and the teams they belong to. */
export interface BackendDirectory {
    machines: BackendMachineView[];
    teams: BackendTeam[];
    /** The last read failed: what is shown may be out of date. */
    error?: string;
}

const EMPTY_WORKER: WorkerBackendState = { memberships: [], links: [] };

/** A refusal of a backend route, with the words the page shows. */
export class BackendRequestError extends Error {
    constructor(
        message: string,
        readonly status: number
    ) {
        super(message);
        this.name = 'BackendRequestError';
    }
}

/** What a backend's `forbidden` refusal says when it gives no words of its own. */
export const NO_ACCESS = "You don't have access to that";

const REFUSALS: Record<string, string> = {
    unreachable: "Can't reach the backend",
    unauthorized: 'The backend refused the credential',
    forbidden: NO_ACCESS,
    not_found: 'The backend does not know it',
};

/**
 * What the window knows of the collaboration backends it is connected to (`window.desktop.backends`, kept current by its change
 * events) and of this computer's own membership in them (the daemon's `/v1/backend-worker`). One for the window, started by `root.ts`.
 * The machines of each connected backend are read on demand: no push stream exists, so a page that shows them asks again every few seconds.
 */
export class Backends {
    chatListRevision = 0;
    bridge: BackendsBridge | undefined;
    transport: Transport | undefined;
    connections: BackendConnection[] = [];
    /** The first list is in. */
    loaded = false;
    readFailed = false;
    /** This computer's memberships and the Spaces its projects are linked to. */
    worker: WorkerBackendState = EMPTY_WORKER;
    workerFailed = false;
    /**
     * Whether the routed chats of this computer are known: `ready` once a read answered with them, `failed` when the read failed before that or the daemon
     * answered without them. Until `ready`, a place of a project linked to a Space cannot tell which GitHub identity it may use.
     */
    workerChats: 'loading' | 'ready' | 'failed' = 'loading';
    directories = new Map<string, BackendDirectory>();
    /** When the last read ended: relative times ("last seen") are counted from it. */
    now = Date.now();
    /** The number of the latest read of each directory, and of the daemon's state: an answer to an older read is dropped. */
    readonly #directoryReads = new Map<string, number>();
    #workerReads = 0;

    constructor() {
        makeAutoObservable(this, { bridge: false, transport: false });
    }

    get available(): boolean {
        return this.bridge !== undefined;
    }

    /** The backends that answer: the ones whose machines and Spaces can be read. */
    get connected(): BackendConnection[] {
        return this.connections.filter(isConnected);
    }

    connectionOf(id: string): BackendConnection | undefined {
        return this.connections.find(connection => connection.id === id);
    }

    /** The connection to the backend with that own id. */
    connectionOfBackend(backendId: string): BackendConnection | undefined {
        return this.connections.find(connection => connection.backendId === backendId);
    }

    linkOf(projectId: string): WorkerBackendLink | undefined {
        return this.worker.links.find(link => link.projectId === projectId);
    }

    /**
     * Takes the bridge and the daemon's transport, reads the list and follows its changes until the returned function is called.
     * `loaded` settles once the first list and the first machine reads are in.
     */
    start(bridge: BackendsBridge | undefined, transport?: Transport): { stop: () => void; loaded: Promise<void> } {
        this.bridge = bridge;
        this.transport = transport;
        this.connections = [];
        this.loaded = false;
        this.readFailed = false;
        this.worker = EMPTY_WORKER;
        this.workerFailed = false;
        this.workerChats = 'loading';
        this.directories = new Map();

        if (!bridge) return { stop: () => undefined, loaded: Promise.resolve() };

        let changed = false;
        const stopListening = bridge.onChange(connections => {
            changed = true;
            this.apply(connections);
        });
        const loaded = bridge.list().then(
            connections => {
                // A change that came while the first read was on its way is newer than the read.
                if (!changed) this.apply(connections);
            },
            () =>
                runInAction(() => {
                    this.readFailed = true;
                })
        );

        return { stop: stopListening, loaded };
    }

    apply(connections: BackendConnection[]): void {
        const previous = this.connections;
        // Invalidate in-flight reads too, including an account that changes away and back before the response arrives.
        for (const before of previous) {
            const after = connections.find(connection => connection.id === before.id);
            if (
                !after ||
                !isConnected(after) ||
                after.backendId !== before.backendId ||
                after.user?.id !== before.user?.id
            ) {
                this.#directoryReads.set(before.id, (this.#directoryReads.get(before.id) ?? 0) + 1);
            }
        }

        this.connections = connections;
        this.loaded = true;
        this.readFailed = false;

        // A directory belongs to one backend: it goes when its connection is gone, down, or now answers for another backend.
        for (const id of [...this.directories.keys()]) {
            const connection = connections.find(candidate => candidate.id === id);

            if (
                !connection ||
                !isConnected(connection) ||
                connection.backendId !== previous.find(candidate => candidate.id === id)?.backendId ||
                connection.user?.id !== previous.find(candidate => candidate.id === id)?.user?.id
            ) {
                this.directories.delete(id);
            }
        }
    }

    /** The connection still answers for the backend it answered for when a read began. */
    #stillServes(connection: BackendConnection): boolean {
        const current = this.connectionOf(connection.id);

        return (
            current !== undefined &&
            isConnected(current) &&
            current.backendId === connection.backendId &&
            current.user?.id === connection.user?.id
        );
    }

    /** Reads what this computer is paired with. A failure keeps the last answer and says so. Answers whether this read's answer is the one now kept. */
    async refreshWorker(): Promise<boolean> {
        const { transport } = this;

        if (!transport) return false;

        const read = ++this.#workerReads;

        try {
            const worker = await transport.getBackendWorker();

            return runInAction(() => {
                if (read !== this.#workerReads) return false;

                this.worker = worker;
                this.workerFailed = false;
                this.workerChats = Array.isArray(worker.chats) ? 'ready' : 'failed';
                return true;
            });
        } catch {
            runInAction(() => {
                if (read !== this.#workerReads) return;
                this.workerFailed = true;
                if (this.workerChats !== 'ready') this.workerChats = 'failed';
            });
            return false;
        }
    }

    /**
     * Reads the machines and the teams of one connected backend. A failed read keeps what was shown and says why; the teams failing
     * alone still lets the machines in. An answer that comes after a newer read, or after the connection changed, is dropped.
     */
    async refreshDirectory(connection: BackendConnection): Promise<void> {
        const read = (this.#directoryReads.get(connection.id) ?? 0) + 1;

        this.#directoryReads.set(connection.id, read);

        const [machines, teams] = await Promise.allSettled([
            this.request<BackendMachineView[]>(connection.id, 'GET', '/v1/machines'),
            this.request<BackendTeam[]>(connection.id, 'GET', '/v1/teams'),
        ]);

        runInAction(() => {
            if (this.#directoryReads.get(connection.id) !== read || !this.#stillServes(connection)) return;

            const known = this.directories.get(connection.id);
            const failure =
                machines.status === 'rejected'
                    ? `Couldn't read the machines: ${reasonOf(machines.reason)}`
                    : teams.status === 'rejected'
                      ? `Couldn't read the teams: ${reasonOf(teams.reason)}`
                      : undefined;

            this.directories.set(connection.id, {
                machines: machines.status === 'fulfilled' ? machines.value : (known?.machines ?? []),
                teams: teams.status === 'fulfilled' ? teams.value : (known?.teams ?? []),
                ...(failure && { error: failure }),
            });
        });
    }

    /** Reads this computer's memberships and the machines of every connected backend. */
    async refresh(): Promise<void> {
        await Promise.all([
            this.refreshWorker(),
            ...this.connected.map(connection => this.refreshDirectory(connection)),
        ]);
        runInAction(() => {
            this.now = Date.now();
        });
    }

    /** One request to a backend route, with the connection's credential added by the main process. Answers the body; a refusal throws with its reason. */
    async request<T = unknown>(connectionId: string, method: BackendMethod, path: string, body?: unknown): Promise<T> {
        return this.#request<T>({ connectionId, method, path, ...(body !== undefined && { body }) });
    }

    async upload<T>(connectionId: string, path: string, file: File): Promise<T> {
        return this.#request<T>({
            connectionId,
            method: 'POST',
            path,
            binary: { bytes: await file.arrayBuffer(), mediaType: file.type || 'application/octet-stream' },
        });
    }

    async #request<T>(request: BackendRequest): Promise<T> {
        const { bridge } = this;

        if (!bridge) throw new BackendRequestError('Backends are unavailable', 0);

        const response = await bridge.request<T>(request);

        if (response.ok) return response.body;

        throw new BackendRequestError(response.message ?? REFUSALS[response.error] ?? response.error, response.status);
    }
}

/** The window's one set of backends, started by `root.ts`. */
export const backends = new Backends();
