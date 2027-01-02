import * as m from '@clowdy/i18n/messages';
import { makeAutoObservable, observable, runInAction } from 'mobx';

import { CLOUD_BACKEND_CONNECTION_ID } from '../../bridge/backends';
import { browserStorage, readStored, writeStored } from '../../stores/storage';
import { reasonOf } from '../remote/remoteActions';
import { type BackendAccount, BackendCache } from './backendCache';
import { isConnected } from './backendsView';

import type { BackendMachineView, BackendTeam, WorkerBackendLink, WorkerBackendState } from '@clowdy/protocol';
import type {
    BackendBinaryResponse,
    BackendConnection,
    BackendMethod,
    BackendRequest,
    BackendsBridge,
} from '../../bridge/backends';
import type { Transport } from '../../daemon/transport';

/** What one connected backend told the page: the machines the person may see and the teams they belong to. */
export interface BackendDirectory {
    machines: BackendMachineView[];
    teams: BackendTeam[];
    machinesError?: string;
    /** The last read failed: what is shown may be out of date. */
    error?: string;
    /** Kept from an earlier read while the backend does not answer: nothing in it is known to be online. */
    cached?: true;
}

const DIRECTORY_PART = 'directory';
/** Which machine this computer is in each account, as its daemon said last. */
const MEMBERSHIPS_KEY = 'clowdy:own-memberships';

/** The account a connection speaks for, also while its backend does not answer. */
export const accountOf = (connection: BackendConnection | undefined): BackendAccount | undefined =>
    connection?.backendId && connection.user
        ? { backendId: connection.backendId, userId: connection.user.id }
        : undefined;

const isSameAccount = (a: BackendConnection, b: BackendConnection | undefined): boolean =>
    b !== undefined && a.backendId === b.backendId && a.user?.id === b.user?.id;

/** The backend does not answer now, and the account is still signed in. */
export const isAway = (connection: BackendConnection): boolean =>
    (connection.status === 'unreachable' || connection.status === 'starting') && accountOf(connection) !== undefined;

const offline = ({ machines, teams }: BackendDirectory): BackendDirectory => ({
    machines: machines.map(machine => ({ ...machine, online: false })),
    teams,
    cached: true,
});

const EMPTY_WORKER: WorkerBackendState = { memberships: [], links: [] };

/** A refusal of a backend route, with the words the page shows. */
export class BackendRequestError extends Error {
    constructor(
        message: string,
        readonly status: number,
        /** The body of the refusal, for a route that says more than a message. Absent from an older shell. */
        readonly details?: Record<string, unknown>
    ) {
        super(message);
        this.name = 'BackendRequestError';
    }
}

/** What a backend's `forbidden` refusal says when it gives no words of its own. */
export const NO_ACCESS = "You don't have access to that";

const REFUSALS: Record<string, string> = {
    get unreachable() {
        return m.desktop_connections_can_t_reach_the_backend();
    },
    get unauthorized() {
        return m.desktop_connections_the_backend_refused_the_credential();
    },
    forbidden: NO_ACCESS,
    get not_found() {
        return m.desktop_connections_the_backend_does_not_know_it();
    },
    get busy() {
        return m.desktop_connections_the_backend_connection_is_busy();
    },
};

/**
 * What the window knows of the collaboration backends it is connected to (`window.desktop.backends`, kept current by its change
 * events) and of this computer's own membership in them (the daemon's `/v1/backend-worker`). One for the window, started by `root.ts`.
 * The machines of each connected backend are read on demand: no push stream exists, so a page that shows them asks again every few seconds.
 */
export class Backends {
    bridge: BackendsBridge | undefined;
    transport: Transport | undefined;
    /** Whom to ask which machine this computer is: `transport`, or the daemon of a computer that is off for work, whose own links do not count. */
    #identity: Transport | undefined;
    connections: BackendConnection[] = [];
    /** The first list is in. */
    loaded = false;
    readFailed = false;
    /** This computer's memberships and the Spaces its projects are linked to. */
    worker: WorkerBackendState = EMPTY_WORKER;
    workerFailed = false;
    /** Whether the daemon's `/v1/backend-worker` state has been read once: `'ready'` after a read succeeds, `'failed'` when the first read fails. */
    workerStatus: 'loading' | 'ready' | 'failed' = 'loading';
    readonly directories = observable.map<string, BackendDirectory>({}, { deep: false });
    /** When the last read ended: relative times ("last seen") are counted from it. */
    now = Date.now();
    /** The number of the latest read of each directory, and of the daemon's state: an answer to an older read is dropped. */
    readonly #directoryReads = new Map<string, number>();
    #workerReads = 0;
    #cache: BackendCache | undefined;

    constructor() {
        makeAutoObservable(this, {
            bridge: false,
            transport: false,
            directories: false,
            cache: false,
            // Read before `start` too, which sets the unobserved `#identity`: a computed would keep the answer of then.
            isWorkerUnread: false,
        });
    }

    get available(): boolean {
        return this.bridge !== undefined;
    }

    /** What earlier reads of the backends left on this computer. */
    get cache(): BackendCache {
        this.#cache ??= new BackendCache(this.bridge);

        return this.#cache;
    }

    /** The backends that answer: the ones whose machines and Spaces can be read. */
    get connected(): BackendConnection[] {
        return this.connections.filter(isConnected);
    }

    get hasSignedInAccount(): boolean {
        return this.connections.some(connection => isConnected(connection) || isAway(connection));
    }

    /**
     * The active collaboration backend: one that answers, else one the person is signed in to, else the one to sign in to. A configured self-hosted server
     * goes before Clowdy Cloud each time.
     */
    get activeRemote(): BackendConnection | undefined {
        const cloud = this.connectionOf(CLOUD_BACKEND_CONNECTION_ID);
        const ordered = [
            ...this.connections.filter(connection => connection.id !== CLOUD_BACKEND_CONNECTION_ID),
            ...(cloud ? [cloud] : []),
        ];

        return ordered.find(isConnected) ?? ordered.find(isAway) ?? ordered[0];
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
     * `loaded` settles once the first list and the first machine reads are in. While work on this computer is off there is no `transport`, only its `identity`.
     */
    start(
        bridge: BackendsBridge | undefined,
        transport?: Transport,
        identity: Transport | undefined = transport
    ): { stop: () => void; loaded: Promise<void> } {
        this.bridge = bridge;
        this.transport = transport;
        this.#identity = identity;
        this.#cache = undefined;
        this.connections = [];
        this.loaded = false;
        this.readFailed = false;
        this.worker = EMPTY_WORKER;
        this.workerFailed = false;
        this.workerStatus = 'loading';
        this.directories.clear();

        if (!bridge) return { stop: () => undefined, loaded: Promise.resolve() };

        let changed = false;
        const stopListening = bridge.onChange(connections => {
            changed = true;
            this.apply(connections);
        });
        const loaded = bridge.list().then(
            connections => {
                if (this.bridge !== bridge) return;
                // A change that came while the first read was on its way is newer than the read.
                if (!changed) this.apply(connections);
            },
            () => {
                if (this.bridge !== bridge) return;
                runInAction(() => {
                    this.readFailed = true;
                });
            }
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

        // A directory belongs to one account on one backend: it goes with the connection or the account, and is only out of date while the backend is away.
        for (const [id, directory] of [...this.directories]) {
            const connection = connections.find(candidate => candidate.id === id);
            const before = previous.find(candidate => candidate.id === id);

            if (!connection || !before || !isSameAccount(connection, before)) this.directories.delete(id);
            else if (isConnected(connection)) continue;
            else if (isAway(connection)) this.directories.set(id, directory.cached ? directory : offline(directory));
            else this.directories.delete(id);
        }

        for (const before of previous) {
            const account = accountOf(before);
            const after = connections.find(candidate => candidate.id === before.id);

            // Signed out, or removed: what was read as that account does not stay on the computer.
            if (account && (!after || after.status === 'signedOut') && !this.#speaksFor(account))
                void this.cache.clear(account);
        }

        for (const connection of connections)
            if (accountOf(connection) && !this.directories.has(connection.id))
                void this.#readSavedDirectory(connection);
    }

    #speaksFor({ backendId, userId }: BackendAccount): boolean {
        return this.connections.some(
            connection =>
                connection.backendId === backendId &&
                connection.user?.id === userId &&
                connection.status !== 'signedOut'
        );
    }

    /** Shows the machines and teams of the last read until the backend answers. */
    async #readSavedDirectory(connection: BackendConnection): Promise<void> {
        const saved = await this.cache.read<BackendDirectory>(accountOf(connection)!, DIRECTORY_PART);

        runInAction(() => {
            const current = this.connectionOf(connection.id);

            if (!saved || !current || !isAway(current) || !isSameAccount(connection, current)) return;
            if (!this.directories.has(connection.id)) this.directories.set(connection.id, offline(saved));
        });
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

    /** Nobody has said yet which machine this computer is. */
    get isWorkerUnread(): boolean {
        return this.#identity !== undefined && this.workerStatus === 'loading';
    }

    /** Reads what this computer is paired with. A failure keeps the last answer and says so. Answers whether this read's answer is the one now kept. */
    async refreshWorker(): Promise<boolean> {
        const identity = this.#identity;

        if (!identity) return false;

        const read = ++this.#workerReads;

        try {
            const answer = await identity.getBackendWorker();
            const worker = this.transport ? answer : { ...answer, links: [] };

            if (read === this.#workerReads) writeStored(browserStorage(), MEMBERSHIPS_KEY, worker.memberships);

            return runInAction(() => {
                if (read !== this.#workerReads) return false;

                this.worker = worker;
                this.workerFailed = false;
                this.workerStatus = 'ready';
                return true;
            });
        } catch {
            runInAction(() => {
                if (read !== this.#workerReads) return;
                this.workerFailed = true;
                if (this.workerStatus === 'ready') return;
                this.workerStatus = 'failed';
                // This computer is hidden while work on it is off, also when its daemon cannot say which machine it is.
                const known = this.transport ? undefined : readStored(browserStorage(), MEMBERSHIPS_KEY);
                if (Array.isArray(known)) this.worker = { memberships: known, links: [] };
            });
            return false;
        }
    }

    /** Has this computer let go of the Spaces that were deleted. A daemon that cannot say it now finds them out by itself later. */
    async verifyLinks(): Promise<void> {
        const { transport } = this;

        if (!transport) return;

        try {
            await transport.verifyBackendWorkerLinks();
        } catch {
            return;
        }
        await this.refreshWorker();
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
            this.directories.set(connection.id, {
                machines: machines.status === 'fulfilled' ? machines.value : (known?.machines ?? []),
                teams: teams.status === 'fulfilled' ? teams.value : (known?.teams ?? []),
                get machinesError() {
                    if (machines.status === 'rejected')
                        return m.desktop_connections_couldnt_read_machines({ error: reasonOf(machines.reason) });
                    return undefined;
                },
                get error() {
                    if (this.machinesError) return this.machinesError;
                    if (teams.status === 'rejected')
                        return m.desktop_connections_couldnt_read_teams({ error: reasonOf(teams.reason) });
                    return undefined;
                },
            });

            const account = accountOf(connection);

            if (account && machines.status === 'fulfilled' && teams.status === 'fulfilled')
                this.cache.save(account, DIRECTORY_PART, { machines: machines.value, teams: teams.value });
        });
    }

    /** Updates one machine in the cached directory after a confirmed mutation. */
    updateMachine(connection: BackendConnection, machine: BackendMachineView): void {
        if (!this.#stillServes(connection)) return;
        const known = this.directories.get(connection.id);
        if (!known) return;
        const index = known.machines.findIndex(item => item.id === machine.id);
        if (index < 0) return;
        const machines = [...known.machines];
        machines[index] = machine;
        this.directories.set(connection.id, { ...known, machines });
    }

    /** Applies a confirmed account preference before the directory refresh returns. */
    setMachineAccountEnabled(connection: BackendConnection, machineId: string, enabled: boolean): void {
        if (!this.#stillServes(connection)) return;
        this.#directoryReads.set(connection.id, (this.#directoryReads.get(connection.id) ?? 0) + 1);
        const machine = this.directories.get(connection.id)?.machines.find(machine => machine.id === machineId);
        if (machine) this.updateMachine(connection, { ...machine, accountEnabled: enabled });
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

    async uploadBinary<T = unknown>(
        connectionId: string,
        method: BackendMethod,
        path: string,
        binary: { bytes: ArrayBuffer; mediaType: string }
    ): Promise<T> {
        return this.#request<T>({ connectionId, method, path, binary });
    }

    async readBinary(connectionId: string, path: string): Promise<{ mediaType: string; bytes: ArrayBuffer }> {
        const { bridge } = this;
        if (!bridge?.readBinary) throw new BackendRequestError('Backends are unavailable', 0);
        const response: BackendBinaryResponse = await bridge.readBinary({ connectionId, method: 'GET', path });
        if (response.ok) return { mediaType: response.mediaType, bytes: response.bytes };
        throw new BackendRequestError(response.message || REFUSALS[response.error] || response.error, response.status);
    }

    async #request<T>(request: BackendRequest): Promise<T> {
        const { bridge } = this;

        if (!bridge) throw new BackendRequestError('Backends are unavailable', 0);

        const response = await bridge.request<T>(request);

        if (response.ok) return response.body;

        throw new BackendRequestError(
            response.message || REFUSALS[response.error] || response.error,
            response.status,
            response.details
        );
    }
}

/** The window's one set of backends, started by `root.ts`. */
export const backends = new Backends();
