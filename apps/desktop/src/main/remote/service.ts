import {
    type ConnectionDeps,
    type ConnectionTimings,
    type DaemonAddress,
    RemoteConnection,
    resolveHost,
} from './connection';
import { type DaemonSource, daemonSource, type WindowDaemon, windowsMustReload } from './source';
import { RemoteError } from './ssh';
import { type EnvironmentStore } from './store';
import { confirmHostKey, type KnownHosts } from './trust';
import { connectionKey, isRemoteId, parseFingerprint, parseRemoteId, RemoteInputError } from './validate';

import type { RemoteEnvironment, RemoteState, RemoteStatus } from '../../shared/remote';

/** What the IPC handlers call. Every payload is `unknown`: it comes from a page, and is checked here. */
export interface RemoteActions {
    state: () => RemoteState;
    save: (input: unknown) => Promise<RemoteEnvironment>;
    remove: (id: unknown) => Promise<void>;
    connect: (id: unknown) => Promise<void>;
    disconnect: () => Promise<void>;
    trust: (id: unknown, fingerprint: unknown) => Promise<void>;
}

export interface RemoteServiceDeps extends Omit<ConnectionDeps, 'timings'> {
    store: EnvironmentStore;
    timings?: Partial<ConnectionTimings>;
    /** Every window loads again, so each asks `getDaemon` for the address it is to use now. */
    reloadWindows: () => void;
    /** The daemon on the host was restarted with another address (or token) while the window is open. */
    daemonChanged: (address: DaemonAddress) => void;
    /** For tests: how a connection is made. */
    createConnection?: (
        environment: RemoteEnvironment,
        deps: ConnectionDeps,
        listener: ConstructorParameters<typeof RemoteConnection>[2]
    ) => RemoteConnection;
}

const IDLE: RemoteStatus = { state: 'idle' };

/**
 * The environment the app uses: local, or one remote. It owns the one `RemoteConnection` there may be, changes it for
 * `connect`, `disconnect` and `trust`, and reloads the windows when the address they use changes, so the cursors, caches
 * and open streams of one daemon never meet another's. The local daemon is not touched by any of it.
 */
export class RemoteService implements RemoteActions {
    readonly #deps: RemoteServiceDeps;
    readonly #listeners = new Set<(state: RemoteState) => void>();
    #connection?: RemoteConnection;
    #status: RemoteStatus = IDLE;
    #queue: Promise<unknown> = Promise.resolve();
    #disposed = false;

    constructor(deps: RemoteServiceDeps) {
        this.#deps = deps;
    }

    state = (): RemoteState => ({
        environments: this.#deps.store.list(),
        activeId: this.#deps.store.activeId,
        status: this.#status,
    });

    /** The tunnel's address while the app uses a remote daemon, also while it is being restored; none for this machine's own daemon. */
    address(): DaemonAddress | undefined {
        return this.#connection?.address;
    }

    /** The daemon a window loaded now is given: the tunnel's, this machine's own (no environment is active), or none (one is, and has no address). */
    source(): DaemonSource {
        return daemonSource(this.#deps.store.activeId, this.address());
    }

    onChange(listener: (state: RemoteState) => void): () => void {
        this.#listeners.add(listener);

        return () => void this.#listeners.delete(listener);
    }

    /** Ends every `ssh` this service started, without waiting, and starts none after: for the app's exit. */
    dispose(): void {
        this.#disposed = true;
        this.#connection?.dispose();
    }

    /**
     * Connects the environment that was active when the app last ran, and waits up to `timeoutMs` for it to settle.
     * Resolves with the status then: anything but `connected` is for the person to decide about (retry, this Mac, quit).
     */
    launch(timeoutMs: number): Promise<RemoteStatus> {
        return this.#serial(async () => {
            const id = this.#deps.store.activeId;

            if (id === null) return IDLE;

            // The app has no window yet to show a failure in: it is a status the launch dialog reads, never a rejection that ends the launch.
            return this.#activate(id, { reload: false, timeoutMs }).catch(
                (): RemoteStatus => ({
                    state: 'failed',
                    failure: 'unknown',
                    message: 'The environment could not be started',
                })
            );
        });
    }

    /** Tries the active environment again, as at launch. */
    retry(timeoutMs: number): Promise<RemoteStatus> {
        return this.launch(timeoutMs);
    }

    save = (input: unknown): Promise<RemoteEnvironment> =>
        this.#serial(async () => {
            const { store, known } = this.#deps;
            const id = typeof input === 'object' && input !== null ? (input as { id?: unknown }).id : undefined;
            const before = isRemoteId(id) ? store.get(id) : undefined;
            const saved = await store.save(input);

            if (before && connectionKey(before) !== connectionKey(saved)) {
                // What was trusted for the old address is not trusted for the new one.
                if (before.host !== saved.host || before.port !== saved.port) await known.removeEnvironment(saved.id);

                if (store.activeId === saved.id) await this.#leave();
            }

            this.#emit();

            return saved;
        });

    remove = async (id: unknown): Promise<void> => {
        const environmentId = parseRemoteId(id);

        return this.#serial(async () => {
            const { store, known } = this.#deps;

            if (store.activeId === environmentId) await this.#leave();

            await store.remove(environmentId);
            await known.removeEnvironment(environmentId);
            this.#emit();
        });
    };

    connect = async (id: unknown): Promise<void> => {
        const environmentId = parseRemoteId(id);

        return this.#serial(async () => void (await this.#activate(environmentId, { reload: true })));
    };

    disconnect = (): Promise<void> => {
        // A connection still being made stops now; the change itself waits its turn.
        const before = this.#windows();

        this.#connection?.dispose();

        return this.#serial(() => this.#leave(before));
    };

    trust = async (id: unknown, fingerprint: unknown): Promise<void> => {
        const environmentId = parseRemoteId(id);
        const confirmed = parseFingerprint(fingerprint);

        return this.#serial(async () => {
            const { store, runner, paths, known } = this.#deps;
            const environment = store.get(environmentId);

            if (!environment) throw new RemoteInputError('That environment does not exist');

            if (store.activeId !== environmentId || this.#status.state !== 'needs-trust') {
                throw new RemoteInputError('There is no host key waiting to be trusted for that environment');
            }

            // A host may offer several keys: only the one this app showed is what the person looked at.
            if (this.#status.fingerprint !== confirmed) {
                throw new RemoteInputError('That is not the host key that was shown');
            }

            try {
                const host = await resolveHost(runner, paths, environment, 25_000);

                await confirmHostKey(
                    runner,
                    known,
                    {
                        name: host.name,
                        hostname: host.config.hostname,
                        port: host.config.port,
                        environmentId,
                        label: environment.host,
                    },
                    confirmed
                );
            } catch (error) {
                // The host shows another key than the one confirmed: show the person the one it shows now.
                if (error instanceof RemoteError && error.failure === 'host-key-changed') {
                    await this.#activate(environmentId, { reload: false });
                }

                throw error;
            }

            await this.#activate(environmentId, { reload: true });
        });
    };

    #serial<T>(run: () => Promise<T>): Promise<T> {
        const result = this.#queue.then(run);

        this.#queue = result.catch(() => undefined);

        return result;
    }

    #emit(): void {
        const state = this.state();

        for (const listener of this.#listeners) listener(state);
    }

    #create(environment: RemoteEnvironment): RemoteConnection {
        const { runner, paths, known, get, freePort, hold, now, log, timings, daemonChanged, createConnection } =
            this.#deps;
        let connection: RemoteConnection | undefined;
        const listener = {
            status: (status: RemoteStatus) => {
                if (this.#connection !== connection) return;

                this.#status = status;
                this.#emit();
            },
            address: (address: DaemonAddress) => {
                if (this.#connection === connection) daemonChanged(address);
            },
        };
        const deps: ConnectionDeps = { runner, paths, known, get, freePort, hold, now, log, timings };

        connection = createConnection
            ? createConnection(environment, deps, listener)
            : new RemoteConnection(environment, deps, listener);

        return connection;
    }

    /** Stops the connection there is. */
    async #end(): Promise<void> {
        const connection = this.#connection;

        this.#connection = undefined;
        this.#status = IDLE;
        await connection?.stop();
    }

    /** What the windows are given now. */
    #windows(): WindowDaemon {
        const address = this.address();

        return { source: this.source(), ...(address && { address }) };
    }

    /** Back to this machine's daemon. `before` is what the windows had, when the caller saw it earlier. */
    async #leave(before: WindowDaemon = this.#windows()): Promise<void> {
        await this.#end();
        await this.#deps.store.setActive(null);
        this.#emit();

        if (windowsMustReload(before, this.#windows())) this.#deps.reloadWindows();
    }

    /**
     * Makes the environment the active one and connects it; the windows reload when what they are given is another thing: also when
     * the connection ends without an address (its host key waits for the person, or it failed), which takes a window off this machine's daemon.
     */
    async #activate(id: string, { reload, timeoutMs }: { reload: boolean; timeoutMs?: number }): Promise<RemoteStatus> {
        const { store } = this.#deps;
        const environment = store.get(id);

        if (!environment) throw new RemoteInputError('That environment does not exist');

        const before = this.#windows();

        await this.#end();
        await store.setActive(id);

        // A `connect` or a `trust` that was waiting its turn when the app quit: its `ssh` would outlive the app.
        if (this.#disposed) return this.#status;

        const connection = this.#create(environment);

        this.#connection = connection;
        this.#status = { state: 'connecting' };
        this.#emit();

        const started = connection.start();

        if (timeoutMs === undefined) await started;
        else await Promise.race([started, new Promise(resolve => setTimeout(resolve, timeoutMs).unref())]);

        if (reload && windowsMustReload(before, this.#windows())) this.#deps.reloadWindows();

        return connection.status;
    }
}
