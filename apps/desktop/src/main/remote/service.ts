import { PROTOCOL_VERSION, ROUTES } from '@clowdy/protocol';

import { type EnrolledEnvironment, isEnrolledEnvironment } from '../../shared/remote';
import { parseHealth } from '../daemonProbe';
import {
    type ConnectionDeps,
    type ConnectionTimings,
    type DaemonAddress,
    RemoteConnection,
    resolveHost,
} from './connection';
import { installServer } from './install';
import { probeInstallTarget } from './installProbe';
import { type DaemonSource, daemonSource, type WindowDaemon, windowsMustReload } from './source';
import { RemoteError } from './ssh';
import { type EnvironmentStore } from './store';
import { confirmHostKey, type KnownHosts } from './trust';
import { probeUpdateTarget } from './updateProbe';
import { connectionKey, isRemoteId, parseFingerprint, parseRemoteId, RemoteInputError } from './validate';

import type { RemoteEnvironment, RemoteState, RemoteStatus } from '../../shared/remote';
import type { WorkspaceConnectionOptions } from '../backends/workspaceConnection';
import type { PackageSource } from './packages';

/** What the IPC handlers call. Every payload is `unknown`: it comes from a page, and is checked here. */
export interface RemoteActions {
    state: () => RemoteState;
    selectEnrolled?: (connectionId: unknown, machineId: unknown) => Promise<void>;
    save: (input: unknown) => Promise<RemoteEnvironment>;
    remove: (id: unknown) => Promise<void>;
    connect: (id: unknown) => Promise<void>;
    disconnect: () => Promise<void>;
    trust: (id: unknown, fingerprint: unknown) => Promise<void>;
    install: (id: unknown, operationId?: unknown) => Promise<void>;
    checkInstall: (id: unknown) => Promise<void>;
    checkUpdate: (id: unknown) => Promise<{ version: number; available: boolean }>;
    update: (id: unknown, operationId?: unknown) => Promise<void>;
}

export interface RemoteServiceDeps extends Omit<ConnectionDeps, 'timings'> {
    store: EnvironmentStore;
    enrolled?: {
        select?: (connectionId: string, machineId: string) => Promise<EnrolledEnvironment | undefined>;
        /** Canonical backend directory lookup, validates the saved account and machine access. */
        resolve: (selection: EnrolledEnvironment) => Promise<EnrolledEnvironment | undefined>;
        open: (
            selection: EnrolledEnvironment,
            status: WorkspaceConnectionOptions['status']
        ) => Promise<{ address: DaemonAddress | undefined }>;
        stop: (connectionId: string) => Promise<void>;
    };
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
    #enrolledConnection?: { address: DaemonAddress | undefined };
    #enrolledAbort?: AbortController;
    #enrolledOpenedId?: string;
    #enrolledRequest = 0;
    #resolving?: AbortController;
    #status: RemoteStatus = IDLE;
    #queue: Promise<unknown> = Promise.resolve();
    #disposed = false;
    #packageSource?: PackageSource;
    #installAbort?: AbortController;
    #installPending = false;
    #installations = new Map<string, 'pending' | 'failed' | 'succeeded'>();
    #checkAbort?: AbortController;
    #pendingCheck?: { id: string; promise: Promise<void> };
    #disconnectGeneration = 0;
    #installingId?: string;
    #updatingId?: string;
    #updateResult?: NonNullable<RemoteState['updateResult']>;

    setEnrolledBackend(deps: NonNullable<RemoteServiceDeps['enrolled']>): void {
        this.#deps.enrolled = deps;
    }

    async selectEnrolled(connectionId: unknown, machineId: unknown): Promise<void> {
        if (
            typeof connectionId !== 'string' ||
            typeof machineId !== 'string' ||
            !/^[A-Za-z0-9_-]{1,200}$/.test(connectionId) ||
            !/^[A-Za-z0-9_-]{1,200}$/.test(machineId)
        )
            throw new RemoteInputError('Invalid machine selection');
        // Own token, not the disconnect generation: a refused lookup must leave the working environment untouched.
        const request = ++this.#enrolledRequest;
        const generation = this.#disconnectGeneration;
        const selected = await this.#deps.enrolled?.select?.(connectionId, machineId);
        if (this.#disposed || request !== this.#enrolledRequest || generation !== this.#disconnectGeneration) return;
        if (!selected) throw new RemoteInputError('Workspace access is unavailable');
        await this.connectEnrolled(selected);
    }

    windowAddress(): (DaemonAddress & { mode?: 'enrolled-http-sse'; selection?: EnrolledEnvironment }) | undefined {
        const address = this.address();
        const selected = this.#deps.store.enrolled;
        return address && (selected ? { ...address, mode: 'enrolled-http-sse', selection: selected } : address);
    }

    setPackageSource(source: PackageSource): void {
        this.#packageSource = source;
    }

    constructor(deps: RemoteServiceDeps) {
        this.#deps = deps;
    }

    state = (): RemoteState => ({
        environments: this.#deps.store.list(),
        activeId: this.#deps.store.activeId,
        ...(this.#deps.store.enrolled && { enrolled: this.#deps.store.enrolled }),
        status: this.#status,
        ...(this.#installingId !== undefined && { installingId: this.#installingId }),
        ...(this.#updatingId !== undefined && { updatingId: this.#updatingId }),
        ...(this.#updateResult !== undefined && { updateResult: this.#updateResult }),
        ...(this.#installations.size > 0 && { installations: Object.fromEntries(this.#installations) }),
    });

    /** The tunnel's address while the app uses a remote daemon, also while it is being restored; none for this machine's own daemon. */
    address(): DaemonAddress | undefined {
        return this.#deps.store.enrolled
            ? this.#status.state === 'failed'
                ? undefined
                : this.#enrolledConnection?.address
            : this.#connection?.address;
    }

    /** The daemon a window loaded now is given: the tunnel's, this machine's own (no environment is active), or none (one is, and has no address). */
    source(): DaemonSource {
        if (this.#deps.store.enrolled) return this.address() ? 'enrolled' : 'none';
        return daemonSource(this.#deps.store.activeId, this.address());
    }

    onChange(listener: (state: RemoteState) => void): () => void {
        this.#listeners.add(listener);

        return () => void this.#listeners.delete(listener);
    }

    /** Ends every `ssh` this service started, without waiting, and starts none after: for the app's exit. */
    dispose(): void {
        this.#disposed = true;
        this.#resolving?.abort();
        this.#stopEnrolled();
        this.#disconnectGeneration++;
        this.#pendingCheck = undefined;
        this.#checkAbort?.abort();
        this.#installAbort?.abort();
        this.#connection?.dispose();
    }

    /**
     * Connects the environment that was active when the app last ran, and waits up to `timeoutMs` for it to settle.
     * Resolves with the status then: anything but `connected` is for the person to decide about (retry, this Mac, quit).
     */
    launch(timeoutMs: number): Promise<RemoteStatus> {
        return this.#serial(async () => {
            const enrolled = this.#deps.store.enrolled;
            if (enrolled) {
                const generation = this.#disconnectGeneration;
                this.#status = { state: 'connecting' };
                this.#emit();
                const restoring = this.#resolveEnrolled(enrolled)
                    .then(canonical => {
                        if (!canonical) throw new RemoteInputError('The enrolled machine selection changed');
                        return this.#activateEnrolled(canonical, false);
                    })
                    .catch(() => {
                        if (generation !== this.#disconnectGeneration || this.#disposed) return;
                        // Still selected, never local: the window gets no daemon until access returns.
                        this.#status = { state: 'failed', failure: 'auth', message: 'Workspace access is unavailable' };
                        this.#emit();
                    });
                await Promise.race([restoring, new Promise<void>(resolve => setTimeout(resolve, timeoutMs).unref())]);
                return this.#status;
            }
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

    save = (input: unknown): Promise<RemoteEnvironment> => {
        this.#pendingCheck = undefined;
        return this.#serial(async () => {
            const { store, known } = this.#deps;
            const id = typeof input === 'object' && input !== null ? (input as { id?: unknown }).id : undefined;
            const before = isRemoteId(id) ? store.get(id) : undefined;
            if (before?.transport === 'direct' || (input as { transport?: unknown })?.transport === 'direct')
                throw new RemoteInputError(
                    'Direct connections have been retired. Enroll the machine through a backend'
                );
            const saved = await store.save(input);

            if (before && connectionKey(before) !== connectionKey(saved)) {
                if (before.host !== saved.host || before.port !== saved.port) await known.removeEnvironment(saved.id);
                if (store.activeId === saved.id) await this.#leave();
            }

            this.#emit();

            return saved;
        });
    };

    remove = async (id: unknown): Promise<void> => {
        const environmentId = parseRemoteId(id);
        this.#pendingCheck = undefined;

        return this.#serial(async () => {
            const { store, known } = this.#deps;

            if (store.get(environmentId)?.transport === 'direct')
                throw new RemoteInputError('Retired Direct records are preserved');
            if (store.activeId === environmentId) await this.#leave();
            await store.remove(environmentId);
            await known.removeEnvironment(environmentId);
            this.#emit();
        });
    };

    connect = async (id: unknown): Promise<void> => {
        const environmentId = parseRemoteId(id);
        if (this.#installPending) throw new RemoteInputError('Disconnect to cancel the installation first');
        // A refused target leaves the working environment as it is.
        if (!this.#deps.store.get(environmentId)) throw new RemoteInputError('That environment does not exist');
        const before = this.#windows();
        this.#resolving?.abort();
        // A pending enrolled selection must not activate over this switch.
        this.#enrolledRequest++;
        if (this.#deps.store.enrolled) {
            this.#disconnectGeneration++;
            this.#stopEnrolled();
        }
        this.#pendingCheck = undefined;

        return this.#serial(async () => {
            await this.#activate(environmentId, { reload: false });
            if (windowsMustReload(before, this.#windows())) this.#deps.reloadWindows();
        });
    };

    /** Main-only; no IPC exposes enrolled switching yet. */
    async connectEnrolled(selection: EnrolledEnvironment): Promise<void> {
        if (this.#installPending) throw new RemoteInputError('Disconnect to cancel the installation first');
        if (!isEnrolledEnvironment(selection)) throw new RemoteInputError('Invalid enrolled selection');
        const { connectionId, backendId, userId, machineId } = selection;
        const requested = Object.freeze({ connectionId, backendId, userId, machineId });
        const request = ++this.#enrolledRequest;
        const generation = this.#disconnectGeneration;
        // Validate first: a refused or superseded target must not disconnect the working environment.
        const abort = new AbortController();
        this.#resolving?.abort();
        this.#resolving = abort;
        let canonical: EnrolledEnvironment | undefined;
        try {
            canonical = await this.#resolveEnrolled(requested, abort.signal);
        } finally {
            if (this.#resolving === abort) this.#resolving = undefined;
        }
        if (
            this.#disposed ||
            request !== this.#enrolledRequest ||
            generation !== this.#disconnectGeneration ||
            abort.signal.aborted
        )
            return;
        if (!canonical) throw new RemoteInputError('The enrolled machine selection changed');
        if (this.#installPending) throw new RemoteInputError('Disconnect to cancel the installation first');
        return this.#serial(async () => {
            if (request !== this.#enrolledRequest || generation !== this.#disconnectGeneration || this.#disposed)
                return;
            // Teardown of the old environment happens inside, after the selection is persisted.
            await this.#activateEnrolled(canonical, true);
        });
    }

    /** Main composition calls this when BackendService invalidates a managed workspace without a status callback. */
    enrolledInvalidated(connectionId: string): void {
        if (this.#deps.store.enrolled?.connectionId !== connectionId) return;
        const before = this.#windows();
        this.#stopEnrolled();
        this.#status = { state: 'failed', failure: 'auth', message: 'Workspace access is unavailable' };
        this.#emit();
        if (windowsMustReload(before, this.#windows())) this.#deps.reloadWindows();
    }

    /** Stops the opened enrolled workspace, if any, and every wait on it. */
    #stopEnrolled(): Promise<void> {
        this.#enrolledAbort?.abort();
        this.#enrolledAbort = undefined;
        this.#enrolledConnection = undefined;
        const opened = this.#enrolledOpenedId;
        this.#enrolledOpenedId = undefined;
        return opened
            ? (this.#deps.enrolled?.stop(opened).catch(() => undefined) ?? Promise.resolve())
            : Promise.resolve();
    }

    /** The canonical tuple for a selection, or undefined when the directory no longer matches it; throws when it cannot be read. */
    async #resolveEnrolled(
        selection: EnrolledEnvironment,
        signal?: AbortSignal
    ): Promise<EnrolledEnvironment | undefined> {
        if (!this.#deps.enrolled) throw new RemoteInputError('Enrolled workspaces are unavailable');
        const canonical = await Promise.race([
            this.#deps.enrolled.resolve(selection),
            new Promise<undefined>(resolve =>
                signal?.addEventListener('abort', () => resolve(undefined), { once: true })
            ),
        ]);
        if (
            !canonical ||
            !isEnrolledEnvironment(canonical) ||
            (Object.keys(selection) as (keyof EnrolledEnvironment)[]).some(key => selection[key] !== canonical[key])
        )
            return undefined;
        const { connectionId, backendId, userId, machineId } = canonical;
        return Object.freeze({ connectionId, backendId, userId, machineId });
    }

    /** `selection` is already canonical. */
    async #activateEnrolled(
        selection: EnrolledEnvironment,
        reload: boolean,
        before: WindowDaemon = this.#windows()
    ): Promise<void> {
        if (!this.#deps.enrolled) throw new RemoteInputError('Enrolled workspaces are unavailable');
        const generation = this.#disconnectGeneration;
        // Persist first: when the write fails, the working environment is still the one running.
        await this.#deps.store.setEnrolled(selection);
        if (this.#disposed || generation !== this.#disconnectGeneration) return;
        await this.#end();
        if (this.#disposed || generation !== this.#disconnectGeneration) return;
        const abort = new AbortController();
        this.#enrolledAbort = abort;
        this.#enrolledOpenedId = selection.connectionId;
        this.#status = { state: 'connecting' };
        this.#emit();
        const current = () => !this.#disposed && !abort.signal.aborted && generation === this.#disconnectGeneration;
        try {
            const opening = this.#deps.enrolled.open(selection, status => {
                if (!current()) return;
                const previous = this.#windows();
                this.#status =
                    status === 'connected'
                        ? { state: 'connected', serverVersion: '', protocol: PROTOCOL_VERSION }
                        : status === 'offline'
                          ? {
                                state: 'reconnecting',
                                since: this.#deps.now(),
                                reason: 'The enrolled machine is offline',
                            }
                          : status === 'revoked' || status === 'idle'
                            ? { state: 'failed', failure: 'auth', message: 'Workspace access is unavailable' }
                            : { state: 'connecting' };
                this.#emit();
                if (this.#enrolledConnection && windowsMustReload(previous, this.#windows()))
                    this.#deps.reloadWindows();
            });
            const connection = await Promise.race([
                opening,
                new Promise<undefined>(resolve =>
                    abort.signal.addEventListener('abort', () => resolve(undefined), { once: true })
                ),
            ]);
            if (connection && current()) {
                this.#enrolledConnection = connection;
                this.#emit();
            }
        } catch {
            if (current()) {
                this.#status = { state: 'failed', failure: 'auth', message: 'Workspace access is unavailable' };
                this.#emit();
            }
        }
        if (current() && reload && windowsMustReload(before, this.#windows())) this.#deps.reloadWindows();
    }

    install = (id: unknown, operationId?: unknown): Promise<void> => this.#runInstall(id, operationId, 'fresh');
    update = (id: unknown, operationId?: unknown): Promise<void> => this.#runInstall(id, operationId, 'update');

    checkUpdate = (id: unknown): Promise<{ version: number; available: boolean }> =>
        this.#serial(async () => {
            const environmentId = parseRemoteId(id);
            const environment = this.#deps.store.get(environmentId);
            if (!environment || this.#deps.store.activeId !== environmentId || this.#status.state !== 'connected')
                throw new RemoteInputError('Connect to the server before checking for updates');
            if (environment.transport === 'direct') throw new RemoteInputError('Update this server manually');
            if (!this.#packageSource) throw new Error('Server packages are unavailable in this build');
            const { version, available } = await probeUpdateTarget(
                environment,
                this.#deps.runner,
                this.#deps.paths,
                this.#deps.known,
                this.#packageSource.bundleVersion
            );
            return { version, available };
        });

    #runInstall = async (id: unknown, operationId: unknown, mode: 'fresh' | 'update'): Promise<void> => {
        if (operationId !== undefined && (typeof operationId !== 'string' || !/^[a-f0-9-]{36}$/i.test(operationId)))
            throw new RemoteInputError('Invalid installation request');
        const environmentId = parseRemoteId(id);
        if (typeof operationId === 'string' && this.#installations.has(operationId))
            throw new RemoteInputError('Installation request already exists');
        const busy = this.#installPending;
        if (!busy) {
            this.#installPending = true;
            if (mode === 'fresh') this.#installingId = environmentId;
            else {
                this.#updatingId = environmentId;
                this.#updateResult = undefined;
            }
        }
        if (typeof operationId === 'string') {
            if (this.#installations.size >= 64) {
                const oldest = [...this.#installations].find(([, outcome]) => outcome !== 'pending')?.[0];
                if (oldest) this.#installations.delete(oldest);
            }
            this.#installations.set(operationId, busy ? 'failed' : 'pending');
        }
        this.#emit();
        if (busy) throw new RemoteInputError('An installation is already in progress');
        this.#pendingCheck = undefined;
        const generation = this.#disconnectGeneration;
        try {
            return await this.#serial(async () => {
                if (generation !== this.#disconnectGeneration) throw new RemoteInputError('Installation was cancelled');
                const environment = this.#deps.store.get(environmentId);
                if (
                    !environment ||
                    this.#deps.store.activeId !== environmentId ||
                    (mode === 'fresh'
                        ? this.#status.state !== 'failed' || this.#status.failure !== 'no-daemon'
                        : this.#status.state !== 'connected')
                ) {
                    throw new RemoteInputError('Connect to the server and verify its host key before installing');
                }
                if (environment.transport === 'direct')
                    throw new RemoteInputError('Install or update this server manually');
                if (!this.#packageSource) throw new Error('Server packages are unavailable in this build');
                if (this.#disposed) throw new Error('The app is closing');
                if (mode === 'update') {
                    const address = this.address();
                    if (!address) throw new Error('Server health is unavailable. Reconnect and try again');
                    const port = Number(new URL(address.url).port);
                    const answer = await this.#deps.get(port, ROUTES.health, { timeoutMs: 2000 });
                    const health =
                        answer.kind === 'answer' && answer.status === 200 ? parseHealth(answer.body) : undefined;
                    if (health?.activeRuns === undefined)
                        throw new Error('Server health is unavailable. Reconnect and try again');
                    if (health.activeRuns > 0)
                        throw new Error('Chats are active on the server. Wait for them to finish and try again');
                }
                if (generation !== this.#disconnectGeneration || this.#disposed)
                    throw new RemoteInputError('Operation was cancelled');
                const abort = new AbortController();
                this.#installAbort = abort;
                this.#emit();
                try {
                    await installServer(
                        environment,
                        this.#deps.runner,
                        this.#deps.paths,
                        this.#deps.known,
                        this.#packageSource,
                        abort.signal,
                        mode
                    );
                    abort.signal.throwIfAborted();
                    const before = this.#windows();
                    const status = await this.#activate(environmentId, { reload: false });
                    abort.signal.throwIfAborted();
                    if (status.state !== 'connected')
                        throw new Error(
                            mode === 'update'
                                ? 'Update finished, but the server did not connect. Check the server and try again'
                                : 'Installation finished, but the server did not connect. Check the server and try again'
                        );
                    if (mode === 'update')
                        this.#updateResult = { id: environmentId, message: 'Server updated', failed: false };
                    if (typeof operationId === 'string') this.#installations.set(operationId, 'succeeded');
                    this.#emit();
                    if (windowsMustReload(before, this.#windows())) this.#deps.reloadWindows();
                } catch (error) {
                    if (
                        !abort.signal.aborted &&
                        this.#status.state === 'failed' &&
                        this.#status.failure === 'no-daemon'
                    ) {
                        this.#status = {
                            ...this.#status,
                            message: error instanceof Error ? error.message : 'Installation failed',
                        };
                        this.#emit();
                    }
                    throw error;
                } finally {
                    this.#installAbort = undefined;
                    this.#installingId = undefined;
                    this.#updatingId = undefined;
                    this.#emit();
                }
            });
        } catch (error) {
            if (mode === 'update')
                this.#updateResult = {
                    id: environmentId,
                    message: error instanceof Error ? error.message : 'Server update failed',
                    failed: true,
                };
            if (typeof operationId === 'string') this.#installations.set(operationId, 'failed');
            this.#emit();
            throw error;
        } finally {
            this.#installPending = false;
            if (this.#installingId !== undefined || this.#updatingId !== undefined) {
                this.#installingId = undefined;
                this.#updatingId = undefined;
                this.#emit();
            }
        }
    };

    checkInstall = async (id: unknown): Promise<void> => {
        const environmentId = parseRemoteId(id);
        const generation = this.#disconnectGeneration;
        if (this.#pendingCheck?.id === environmentId) return this.#pendingCheck.promise;
        const promise = this.#serial(async () => {
            if (this.#disposed || generation !== this.#disconnectGeneration)
                throw new RemoteInputError('Installation check was cancelled');
            const environment = this.#deps.store.get(environmentId);
            if (
                !environment ||
                this.#deps.store.activeId !== environmentId ||
                this.#status.state !== 'failed' ||
                this.#status.failure !== 'no-daemon'
            ) {
                throw new RemoteInputError('Connect to the server and verify its host key first');
            }
            if (environment.transport === 'direct') throw new RemoteInputError('Install this server manually');
            const abort = new AbortController();
            this.#checkAbort = abort;
            try {
                await probeInstallTarget(
                    environment,
                    this.#deps.runner,
                    this.#deps.paths,
                    this.#deps.known,
                    abort.signal
                );
                abort.signal.throwIfAborted();
            } finally {
                this.#checkAbort = undefined;
            }
        });
        this.#pendingCheck = { id: environmentId, promise };
        try {
            await promise;
        } finally {
            if (this.#pendingCheck?.promise === promise) this.#pendingCheck = undefined;
        }
    };

    disconnect = (): Promise<void> => {
        // A connection still being made stops now; the change itself waits its turn.
        const before = this.#windows();

        this.#resolving?.abort();
        this.#stopEnrolled();
        this.#disconnectGeneration++;
        this.#pendingCheck = undefined;
        this.#checkAbort?.abort();
        this.#installAbort?.abort();
        this.#connection?.dispose();

        return this.#serial(() => this.#leave(before));
    };

    trust = async (id: unknown, fingerprint: unknown): Promise<void> => {
        const environmentId = parseRemoteId(id);
        const confirmed = parseFingerprint(fingerprint);
        this.#pendingCheck = undefined;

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

    async #create(environment: RemoteEnvironment): Promise<RemoteConnection> {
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

        if (environment.transport === 'direct')
            throw new RemoteInputError('Direct connections have been retired. Enroll the machine through a backend');
        connection = createConnection
            ? createConnection(environment, deps, listener)
            : new RemoteConnection(environment, deps, listener);

        return connection;
    }

    /** Stops the connection there is. */
    async #end(): Promise<void> {
        await this.#stopEnrolled();
        const connection = this.#connection;

        this.#connection = undefined;
        this.#status = IDLE;
        await connection?.stop();
    }

    /** What the windows are given now. */
    #windows(): WindowDaemon {
        const address = this.address();

        return {
            source: this.source(),
            selectionKey: this.#deps.store.enrolled
                ? JSON.stringify(this.#deps.store.enrolled)
                : (this.#deps.store.activeId ?? undefined),
            ...(address && { address }),
        };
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
        const generation = this.#disconnectGeneration;

        await this.#end();
        await store.setActive(id);

        // A `connect` or a `trust` that was waiting its turn when the app quit: its `ssh` would outlive the app.
        if (this.#disposed) return this.#status;

        let connection: RemoteConnection;
        try {
            connection = await this.#create(environment);
        } catch (error) {
            this.#status = {
                state: 'failed',
                failure: 'auth',
                message: error instanceof RemoteInputError ? error.message : 'The environment could not be started',
            };
            this.#emit();
            if (reload && windowsMustReload(before, this.#windows())) this.#deps.reloadWindows();
            return this.#status;
        }
        if (this.#disposed || generation !== this.#disconnectGeneration) {
            connection.dispose();
            return this.#status;
        }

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
