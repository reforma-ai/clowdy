import { lookup } from 'node:dns/promises';
import { ROUTES } from '@clowdy/protocol';

import { parseHealth } from '../daemonProbe';
import {
    type ConnectionDeps,
    type ConnectionTimings,
    type DaemonAddress,
    RemoteConnection,
    resolveHost,
} from './connection';
import { DirectConnection } from './directConnection';
import { installServer } from './install';
import { probeInstallTarget } from './installProbe';
import { type DaemonSource, daemonSource, type WindowDaemon, windowsMustReload } from './source';
import { RemoteError } from './ssh';
import { type EnvironmentStore } from './store';
import { confirmHostKey, type KnownHosts } from './trust';
import { probeUpdateTarget } from './updateProbe';
import { connectionKey, isRemoteId, parseFingerprint, parseRemoteId, RemoteInputError } from './validate';

import type { RemoteEnvironment, RemoteState, RemoteStatus } from '../../shared/remote';
import type { DirectSecrets } from './directSecrets';
import type { PackageSource } from './packages';

/** What the IPC handlers call. Every payload is `unknown`: it comes from a page, and is checked here. */
export interface RemoteActions {
    state: () => RemoteState;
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
    secrets?: DirectSecrets;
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

function directBinding(environment: Pick<RemoteEnvironment, 'host' | 'port' | 'pinnedAddress'>): string {
    return JSON.stringify([environment.host, environment.port, environment.pinnedAddress]);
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
    #connection?: RemoteConnection | DirectConnection;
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

    setPackageSource(source: PackageSource): void {
        this.#packageSource = source;
    }

    constructor(deps: RemoteServiceDeps) {
        this.#deps = deps;
    }

    state = (): RemoteState => ({
        environments: this.#deps.store.list(),
        activeId: this.#deps.store.activeId,
        status: this.#status,
        ...(this.#installingId !== undefined && { installingId: this.#installingId }),
        ...(this.#updatingId !== undefined && { updatingId: this.#updatingId }),
        ...(this.#updateResult !== undefined && { updateResult: this.#updateResult }),
        ...(this.#installations.size > 0 && { installations: Object.fromEntries(this.#installations) }),
    });

    /** The tunnel's address while the app uses a remote daemon, also while it is being restored; none for this machine's own daemon. */
    address(): DaemonAddress | undefined {
        return this.#connection?.address;
    }

    /** Signals an SSH generation ending; absence or possession does not authorize browser access. */
    sshConnectionSignal(): AbortSignal | undefined {
        return this.#connection instanceof RemoteConnection ? this.#connection.connectedSignal : undefined;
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
        const generation = this.#disconnectGeneration;
        return this.#serial(async () => {
            const { store, known } = this.#deps;
            const id = typeof input === 'object' && input !== null ? (input as { id?: unknown }).id : undefined;
            const before = isRemoteId(id) ? store.get(id) : undefined;
            const raw = input as { transport?: unknown; token?: unknown };
            if (before && (before.transport ?? 'ssh') !== (raw.transport ?? 'ssh'))
                throw new RemoteInputError('Cannot change the connection type');
            const parsed = store.validate(input);
            const destinationChanged =
                before?.transport === 'direct' && (before.host !== parsed.host || before.port !== parsed.port);
            if (destinationChanged && (typeof raw.token !== 'string' || raw.token === ''))
                throw new RemoteInputError('Enter the token for the new server address');
            const token = raw.transport === 'direct' ? raw.token : undefined;
            let storedInput = input;
            if (parsed.transport === 'direct') {
                const pinnedAddress =
                    before?.transport === 'direct' && !destinationChanged && before.pinnedAddress
                        ? before.pinnedAddress
                        : (await lookup(parsed.host)).address;
                storedInput = {
                    ...parsed,
                    pinnedAddress,
                    ...(before?.secretBound || token !== undefined ? { secretBound: true } : {}),
                };
            }
            if (raw.transport === 'direct' && (!this.#deps.secrets || (!before && typeof token !== 'string')))
                throw new RemoteInputError('Enter the server token');
            let previousSecret: Buffer | undefined;
            if (before && token !== undefined) {
                if (typeof token !== 'string') throw new RemoteInputError('Enter the server token');
                previousSecret = await this.#deps.secrets!.snapshot(before.id);
                await this.#deps.secrets!.save(
                    before.id,
                    token,
                    directBinding(storedInput as RemoteEnvironment),
                    destinationChanged ? directBinding(before) : undefined,
                    before.secretBound === true
                );
            }
            let saved: RemoteEnvironment;
            try {
                saved = await store.save(storedInput);
            } catch (error) {
                if (before && token !== undefined) {
                    await this.#deps.secrets!.restore(before.id, previousSecret);
                }
                throw error;
            }
            if (!before && saved.transport === 'direct') {
                try {
                    await this.#deps.secrets!.save(saved.id, token as string, directBinding(saved));
                } catch (error) {
                    await store.remove(saved.id);
                    throw error;
                }
            }

            if (before && (token !== undefined || connectionKey(before) !== connectionKey(saved))) {
                // What was trusted for the old address is not trusted for the new one.
                if (before.transport !== 'direct' && (before.host !== saved.host || before.port !== saved.port))
                    await known.removeEnvironment(saved.id);

                if (store.activeId === saved.id) {
                    if (saved.transport === 'direct') {
                        if (!this.#disposed && generation === this.#disconnectGeneration)
                            await this.#activate(saved.id, { reload: true });
                    } else await this.#leave();
                }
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

            if (store.activeId === environmentId) await this.#leave();

            await this.#deps.secrets?.remove(environmentId);
            await store.remove(environmentId);
            await known.removeEnvironment(environmentId);
            this.#emit();
        });
    };

    connect = async (id: unknown): Promise<void> => {
        const environmentId = parseRemoteId(id);
        if (this.#installPending) throw new RemoteInputError('Disconnect to cancel the installation first');
        this.#pendingCheck = undefined;

        return this.#serial(async () => void (await this.#activate(environmentId, { reload: true })));
    };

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

    async #create(environment: RemoteEnvironment): Promise<RemoteConnection | DirectConnection> {
        const { runner, paths, known, get, freePort, hold, now, log, timings, daemonChanged, createConnection } =
            this.#deps;
        let connection: RemoteConnection | DirectConnection | undefined;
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

        if (environment.transport === 'direct') {
            let token: string | undefined;
            try {
                token = await this.#deps.secrets?.get(
                    environment.id,
                    directBinding(environment),
                    environment.secretBound === true
                );
            } catch {
                throw new RemoteInputError(
                    'Could not unlock the server token. Unlock your system keychain and try again'
                );
            }
            connection = new DirectConnection(environment, token, deps, listener);
            return connection;
        }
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
        const generation = this.#disconnectGeneration;

        await this.#end();
        await store.setActive(id);

        // A `connect` or a `trust` that was waiting its turn when the app quit: its `ssh` would outlive the app.
        if (this.#disposed) return this.#status;

        let connection: RemoteConnection | DirectConnection;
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
