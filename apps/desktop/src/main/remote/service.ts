import { PROTOCOL_VERSION, ROUTES, type ServerAutoUpdateSettings } from '@clowdy/protocol';

import { daemonCaller } from '../backends/localBackend';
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
import { closeControlMaster, RemoteError } from './ssh';
import { type EnvironmentStore } from './store';
import { confirmHostKey } from './trust';
import { uninstallServer } from './uninstall';
import { probeUpdateTarget } from './updateProbe';
import { connectionKey, isRemoteId, parseFingerprint, parseRemoteId, RemoteInputError } from './validate';

import type { RemoteEnvironment, RemoteState, RemoteStatus } from '../../shared/remote';
import type { PackageSource } from './packages';

/** What the IPC handlers call. Every payload is `unknown`: it comes from a page, and is checked here. */
export interface RemoteActions {
    state: () => RemoteState;
    save: (input: unknown) => Promise<RemoteEnvironment>;
    remove: (id: unknown) => Promise<void>;
    connect: (id: unknown) => Promise<void>;
    disconnect: (id: unknown) => Promise<void>;
    trust: (id: unknown, fingerprint: unknown) => Promise<void>;
    install: (id: unknown, operationId?: unknown) => Promise<void>;
    checkInstall: (id: unknown) => Promise<void>;
    checkUpdate: (id: unknown) => Promise<{ version: number; available: boolean }>;
    serverAutoUpdate: (id: unknown, enabled?: unknown) => Promise<ServerAutoUpdateSettings | null>;
    update: (id: unknown, operationId?: unknown) => Promise<void>;
    uninstall: (id: unknown, purge?: unknown) => Promise<void>;
}

export interface RemoteServiceDeps extends Omit<ConnectionDeps, 'timings'> {
    store: EnvironmentStore;
    timings?: Partial<ConnectionTimings>;
    /** Called when an active connection's daemon address changes. */
    daemonChanged?: (environmentId: string, address: DaemonAddress) => void;
    /** Called when an SSH tunnel closes so dependent workspace proxies can fall back or stop. */
    daemonDisconnected?: (environmentId: string) => void;
    /** Pairs a connected SSH daemon into the local and remote backends through its tunnel. */
    pairDaemon?: (
        environment: RemoteEnvironment,
        address: DaemonAddress,
        isCurrent: () => boolean
    ) => Promise<{ machineId?: string } | void>;
    /** Cleans up an enrolled machine on the local backend when its SSH entry is removed. */
    onMachineRemoved?: (machineId: string) => Promise<void> | void;
    /** For tests: how a connection is made. */
    createConnection?: (
        environment: RemoteEnvironment,
        deps: ConnectionDeps,
        listener: ConstructorParameters<typeof RemoteConnection>[2]
    ) => RemoteConnection;
}

/**
 * Saved SSH remote hosts and their concurrent tunnels (`RemoteConnection`).
 * Each saved host connects, trusts its host key, installs/updates the Linux server, and disconnects independently
 * without replacing or reloading the desktop window's primary daemon.
 */
export class RemoteService implements RemoteActions {
    readonly #deps: RemoteServiceDeps;
    readonly #listeners = new Set<(state: RemoteState) => void>();
    readonly #connections = new Map<string, RemoteConnection>();
    readonly #statuses = new Map<string, RemoteStatus>();
    readonly #disconnectGeneration = new Map<string, number>();
    readonly #pendingChecks = new Map<string, { abort: AbortController; promise: Promise<void> }>();
    readonly #pairedSignatures = new Map<string, string>();
    readonly #machineIds = new Map<string, string>();
    #queue: Promise<unknown> = Promise.resolve();
    #pairQueue: Promise<unknown> = Promise.resolve();
    #disposed = false;
    #paused = false;
    #connectionOperations = new AbortController();
    #packageSource?: PackageSource;
    #installAbort?: AbortController;
    #installPending = false;
    #installations = new Map<string, 'pending' | 'failed' | 'succeeded'>();
    #installingId?: string;
    #updatingId?: string;
    #uninstallingId?: string;
    #updateResult?: NonNullable<RemoteState['updateResult']>;

    setPackageSource(source: PackageSource): void {
        this.#packageSource = source;
    }

    constructor(deps: RemoteServiceDeps) {
        this.#deps = deps;
    }

    state = (): RemoteState => {
        const statuses: Record<string, RemoteStatus> = {};
        for (const [id, status] of this.#statuses) {
            if (status.state !== 'idle') statuses[id] = status;
        }
        return {
            environments: this.#deps.store.list(),
            statuses,
            ...(this.#installingId !== undefined && { installingId: this.#installingId }),
            ...(this.#updatingId !== undefined && { updatingId: this.#updatingId }),
            ...(this.#uninstallingId !== undefined && { uninstallingId: this.#uninstallingId }),
            ...(this.#updateResult !== undefined && { updateResult: this.#updateResult }),
            ...(this.#installations.size > 0 && { installations: Object.fromEntries(this.#installations) }),
        };
    };

    /** The tunnel address of a connected SSH environment, if any. */
    address(id: string): DaemonAddress | undefined {
        return this.#connections.get(id)?.address;
    }

    /** Nudges any reconnecting SSH environments to try again at once after wake. */
    reconnectNow(): void {
        if (this.#disposed) return;
        for (const connection of this.#connections.values()) connection.reconnectNow();
    }

    onChange(listener: (state: RemoteState) => void): () => void {
        this.#listeners.add(listener);

        return () => void this.#listeners.delete(listener);
    }

    /** Ends every `ssh` this service started, without waiting, and starts none after: for the app's exit. */
    dispose(): void {
        this.#disposed = true;
        this.#connectionOperations.abort();
        const targets = [...this.#connections.values()].map(connection => connection.environment);
        for (const id of this.#connections.keys()) this.#bumpGeneration(id);
        for (const pending of this.#pendingChecks.values()) pending.abort.abort();
        this.#pendingChecks.clear();
        this.#installAbort?.abort();
        for (const connection of this.#connections.values()) connection.dispose();
        for (const target of targets) void closeControlMaster(this.#deps.runner, target, this.#deps.paths);
        this.#connections.clear();
        this.#statuses.clear();
        this.#pairedSignatures.clear();
    }

    save = (input: unknown): Promise<RemoteEnvironment> => {
        return this.#serial(async () => {
            const { store, known } = this.#deps;
            const id = typeof input === 'object' && input !== null ? (input as { id?: unknown }).id : undefined;
            const before = isRemoteId(id) ? store.get(id) : undefined;
            if (before?.transport === 'direct' || (input as { transport?: unknown })?.transport === 'direct')
                throw new RemoteInputError(
                    'Direct connections have been retired. Enroll the machine through a backend'
                );
            const rawInput = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : input;
            const validated = store.validate(rawInput);
            const sameTarget =
                before !== undefined && connectionKey({ ...validated, id: before.id }) === connectionKey(before);
            const changedTarget = before !== undefined && !sameTarget;
            const sameMachine =
                before !== undefined &&
                before.host === validated.host &&
                before.port === validated.port &&
                before.user === validated.user &&
                before.dataDir === validated.dataDir;
            if (
                changedTarget &&
                (this.#installingId === before.id ||
                    this.#updatingId === before.id ||
                    this.#uninstallingId === before.id)
            ) {
                throw new RemoteInputError('Wait for the server operation to finish before editing the SSH connection');
            }
            const preserved: Record<string, unknown> =
                typeof rawInput === 'object' && rawInput !== null
                    ? {
                          ...rawInput,
                          ...(before?.autoConnect === false &&
                              (rawInput as { autoConnect?: unknown }).autoConnect === undefined && {
                                  autoConnect: false,
                              }),
                          ...(sameMachine &&
                              before.remoteMachineIds &&
                              (rawInput as { remoteMachineIds?: unknown }).remoteMachineIds === undefined && {
                                  remoteMachineIds: before.remoteMachineIds,
                              }),
                          ...(sameMachine &&
                              before?.distro &&
                              (rawInput as { distro?: unknown }).distro === undefined && {
                                  distro: before.distro,
                              }),
                          ...(before && !sameMachine && { remoteMachineIds: undefined, distro: undefined }),
                      }
                    : (rawInput as Record<string, unknown>);

            if (changedTarget) {
                const reconnect = this.#connections.has(before.id);
                const generation = this.#generation(before.id);
                this.#clearCheck(before.id);
                if (reconnect) await this.#end(before.id);
                await closeControlMaster(this.#deps.runner, before, this.#deps.paths);

                let saved: RemoteEnvironment | undefined;
                try {
                    saved = await store.save(preserved);
                    if (before.host !== saved.host || before.port !== saved.port)
                        await known.removeEnvironment(saved.id);
                } catch (error) {
                    try {
                        if (saved) await store.save(before);
                        if (reconnect && generation === this.#generation(before.id)) {
                            await this.#connect(before.id).catch(() => undefined);
                        }
                    } finally {
                        this.#emit();
                    }
                    throw error;
                }
                if (!sameMachine) this.#machineIds.delete(saved.id);
                if (generation === this.#generation(saved.id)) {
                    this.#bumpGeneration(saved.id);
                    if (reconnect && saved.autoConnect !== false) await this.#connect(saved.id);
                }
                this.#emit();
                return saved;
            }

            const saved = await store.save(preserved);
            this.#emit();

            return saved;
        });
    };

    remove = async (id: unknown): Promise<void> => {
        const environmentId = parseRemoteId(id);
        if (this.#deps.store.get(environmentId)?.transport !== 'direct') this.#cancelPending(environmentId);

        return this.#serial(async () => {
            const { store, known } = this.#deps;
            const before = store.get(environmentId);

            if (before?.transport === 'direct') throw new RemoteInputError('Retired Direct records are preserved');
            const machineId = this.#machineIds.get(environmentId);
            this.#machineIds.delete(environmentId);
            await this.#end(environmentId);
            if (before) await closeControlMaster(this.#deps.runner, before, this.#deps.paths);
            await store.remove(environmentId);
            await known.removeEnvironment(environmentId);
            if (machineId) await this.#deps.onMachineRemoved?.(machineId);
            this.#emit();
        });
    };

    connect = async (id: unknown): Promise<void> => {
        const environmentId = parseRemoteId(id);
        this.#assertEnabled();
        const generation = this.#generation(environmentId);
        if (
            this.#installPending &&
            (this.#installingId === environmentId ||
                this.#updatingId === environmentId ||
                this.#uninstallingId === environmentId)
        )
            throw new RemoteInputError('Disconnect to cancel the installation first');
        if (!this.#deps.store.get(environmentId)) throw new RemoteInputError('That environment does not exist');
        this.#clearCheck(environmentId);

        return this.#serial(async () => {
            this.#assertEnabled();
            if (generation !== this.#generation(environmentId)) return;
            const environment = this.#deps.store.get(environmentId);
            if (!environment) throw new RemoteInputError('That environment does not exist');
            if (environment.transport !== 'direct' && environment.autoConnect === false) {
                await this.#deps.store.save({ ...environment, autoConnect: true });
            }
            await this.#connect(environmentId);
        });
    };

    /** Connects all saved SSH environments unless they were explicitly disconnected. */
    async connectAuto(): Promise<void> {
        if (this.#disposed || this.#paused) return;
        const targets = this.#deps.store.list().filter(environment => environment.transport !== 'direct');
        await Promise.all(
            targets.map(({ id }) => {
                const generation = this.#generation(id);
                return this.#serial(async () => {
                    if (this.#disposed || this.#paused || generation !== this.#generation(id)) return;
                    const environment = this.#deps.store.get(id);
                    if (!environment || environment.autoConnect === false || this.#connections.has(id)) return;
                    this.#clearCheck(id);
                    await this.#connect(id);
                }).catch(() => undefined);
            })
        );
    }

    assertCanPause(): void {
        if (this.#installPending) throw new RemoteInputError('Wait for the server operation to finish before pausing');
    }

    setPaused(paused: boolean): void {
        if (paused === this.#paused) return;
        this.#paused = paused;
        if (!paused) {
            this.#connectionOperations = new AbortController();
            void this.connectAuto();
            return;
        }
        this.#connectionOperations.abort(new RemoteInputError('Remote device connections are paused'));

        const targets = this.#deps.store.list().filter(environment => environment.transport !== 'direct');
        const stopping = Promise.allSettled(
            targets.map(({ id }) => {
                this.#bumpGeneration(id);
                this.#clearCheck(id);
                return this.#end(id);
            })
        );
        // A fast resume waits for the old forwards and control masters to close.
        void this.#serial(async () => {
            await stopping;
            const { runner, paths } = this.#deps;
            await Promise.allSettled(targets.map(environment => closeControlMaster(runner, environment, paths)));
        });
        this.#emit();
    }

    #assertEnabled(): void {
        if (this.#paused) throw new RemoteInputError('Remote device connections are paused');
    }

    install = (id: unknown, operationId?: unknown): Promise<void> => this.#runInstall(id, operationId, 'fresh');
    update = (id: unknown, operationId?: unknown): Promise<void> => this.#runInstall(id, operationId, 'update');

    #hasPackageSource(): this is { readonly packageSource: PackageSource } {
        return Boolean(
            this.#packageSource &&
                this.#packageSource.bundleVersion &&
                (this.#packageSource.publicKey || this.#packageSource.buildLocalPackage)
        );
    }

    uninstall = async (id: unknown, purge: unknown = false): Promise<void> => {
        this.#assertEnabled();
        if (purge !== undefined && typeof purge !== 'boolean') throw new RemoteInputError('Invalid uninstall request');
        const environmentId = parseRemoteId(id);
        if (this.#installPending) throw new RemoteInputError('Another server operation is already in progress');
        this.#installPending = true;
        this.#uninstallingId = environmentId;
        this.#clearCheck(environmentId);
        const generation = this.#generation(environmentId);
        this.#emit();
        try {
            return await this.#serial(async () => {
                if (this.#disposed || generation !== this.#generation(environmentId))
                    throw new RemoteInputError('Uninstall was cancelled');
                const environment = this.#deps.store.get(environmentId);
                if (!environment) throw new RemoteInputError('That environment does not exist');
                if (environment.transport === 'direct') throw new RemoteInputError('Uninstall this server manually');
                const abort = new AbortController();
                this.#installAbort = abort;
                this.#emit();
                try {
                    await this.#end(environmentId);
                    await uninstallServer(
                        environment,
                        this.#deps.runner,
                        this.#deps.paths,
                        this.#deps.known,
                        Boolean(purge),
                        abort.signal
                    );
                    abort.signal.throwIfAborted();
                    const machineId = this.#machineIds.get(environmentId);
                    this.#machineIds.delete(environmentId);
                    this.#pairedSignatures.delete(environmentId);
                    if (machineId) await this.#deps.onMachineRemoved?.(machineId);
                    await this.#connect(environmentId);
                } finally {
                    this.#installAbort = undefined;
                }
            });
        } finally {
            this.#installPending = false;
            this.#uninstallingId = undefined;
            this.#emit();
        }
    };

    checkUpdate = (id: unknown): Promise<{ version: number; available: boolean }> =>
        this.#serial(async () => {
            this.#assertEnabled();
            const environmentId = parseRemoteId(id);
            const environment = this.#deps.store.get(environmentId);
            const status = this.#statuses.get(environmentId);
            if (!environment || status?.state !== 'connected')
                throw new RemoteInputError('Connect to the server before checking for updates');
            if (environment.transport === 'direct') throw new RemoteInputError('Update this server manually');
            if (!this.#packageSource || !this.#hasPackageSource())
                throw new Error('Automatic server updates are unavailable in this development build');
            const { version, available } = await probeUpdateTarget(
                environment,
                this.#deps.runner,
                this.#deps.paths,
                this.#deps.known,
                this.#packageSource.bundleVersion,
                this.#connectionOperations.signal
            );
            return { version, available };
        });

    serverAutoUpdate = async (id: unknown, enabled?: unknown): Promise<ServerAutoUpdateSettings | null> => {
        const environmentId = parseRemoteId(id);
        if (enabled !== undefined && typeof enabled !== 'boolean') {
            throw new RemoteInputError('Invalid automatic update setting');
        }
        const address = this.address(environmentId);
        if (this.#paused || this.#disposed || this.#statuses.get(environmentId)?.state !== 'connected' || !address) {
            throw new RemoteInputError('Connect to the server to manage automatic updates');
        }
        const call = daemonCaller({
            port: Number(new URL(address.url).port),
            token: address.token,
            protocol: PROTOCOL_VERSION,
        });
        const response = await call(
            enabled === undefined ? 'GET' : 'POST',
            ROUTES.serverAutoUpdate,
            enabled === undefined ? undefined : { enabled }
        );
        if (enabled === undefined && (response.status === 404 || (response.status === 200 && response.body === null))) {
            return null;
        }
        const actual = (response.body as Partial<ServerAutoUpdateSettings> | null)?.enabled;
        if (response.status !== 200 || typeof actual !== 'boolean') {
            throw new Error('Could not read or change automatic updates on the server');
        }
        return { enabled: actual };
    };

    #runInstall = async (id: unknown, operationId: unknown, mode: 'fresh' | 'update'): Promise<void> => {
        this.#assertEnabled();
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
        this.#clearCheck(environmentId);
        const generation = this.#generation(environmentId);
        try {
            return await this.#serial(async () => {
                if (generation !== this.#generation(environmentId))
                    throw new RemoteInputError('Installation was cancelled');
                const environment = this.#deps.store.get(environmentId);
                const status = this.#statuses.get(environmentId);
                if (
                    !environment ||
                    (mode === 'fresh'
                        ? status?.state !== 'failed' || status.failure !== 'no-daemon'
                        : status?.state !== 'connected')
                ) {
                    throw new RemoteInputError('Connect to the server and verify its host key before installing');
                }
                if (environment.transport === 'direct')
                    throw new RemoteInputError('Install or update this server manually');
                if (!this.#packageSource || !this.#hasPackageSource()) {
                    throw new Error(
                        mode === 'update'
                            ? 'Automatic server updates are unavailable in this development build'
                            : 'Automatic server installation is unavailable in this development build. Run ./clowdy server install from the repository checkout instead'
                    );
                }
                if (this.#disposed) throw new Error('The app is closing');
                if (mode === 'update') {
                    const address = this.address(environmentId);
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
                if (generation !== this.#generation(environmentId) || this.#disposed)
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
                    const nextStatus = await this.#connect(environmentId);
                    abort.signal.throwIfAborted();
                    if (nextStatus.state !== 'connected')
                        throw new Error(
                            mode === 'update'
                                ? 'Update finished, but the server did not connect. Check the server and try again'
                                : 'Installation finished, but the server did not connect. Check the server and try again'
                        );
                    if (mode === 'update')
                        this.#updateResult = { id: environmentId, message: 'Server updated', failed: false };
                    if (typeof operationId === 'string') this.#installations.set(operationId, 'succeeded');
                    this.#emit();
                } catch (error) {
                    const current = this.#statuses.get(environmentId);
                    if (!abort.signal.aborted && current?.state === 'failed' && current.failure === 'no-daemon') {
                        this.#statuses.set(environmentId, {
                            ...current,
                            message: error instanceof Error ? error.message : 'Installation failed',
                        });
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
        this.#assertEnabled();
        const environmentId = parseRemoteId(id);
        const generation = this.#generation(environmentId);
        const existing = this.#pendingChecks.get(environmentId);
        if (existing) return existing.promise;
        const abort = new AbortController();
        const promise = this.#serial(async () => {
            if (this.#disposed || generation !== this.#generation(environmentId))
                throw new RemoteInputError('Installation check was cancelled');
            const environment = this.#deps.store.get(environmentId);
            const status = this.#statuses.get(environmentId);
            if (!environment || status?.state !== 'failed' || status.failure !== 'no-daemon') {
                throw new RemoteInputError('Connect to the server and verify its host key first');
            }
            if (environment.transport === 'direct') throw new RemoteInputError('Install this server manually');
            await probeInstallTarget(environment, this.#deps.runner, this.#deps.paths, this.#deps.known, abort.signal);
            abort.signal.throwIfAborted();
        });
        this.#pendingChecks.set(environmentId, { abort, promise });
        try {
            await promise;
        } finally {
            if (this.#pendingChecks.get(environmentId)?.promise === promise) this.#pendingChecks.delete(environmentId);
        }
    };

    disconnect = (id: unknown): Promise<void> => {
        const environmentId = parseRemoteId(id);
        this.#cancelPending(environmentId);

        return this.#serial(async () => {
            const environment = this.#deps.store.get(environmentId);
            await this.#end(environmentId);
            if (environment) await closeControlMaster(this.#deps.runner, environment, this.#deps.paths);
            if (environment && environment.transport !== 'direct' && environment.autoConnect !== false) {
                await this.#deps.store.save({ ...environment, autoConnect: false });
            }
            this.#emit();
        });
    };

    trust = async (id: unknown, fingerprint: unknown): Promise<void> => {
        const environmentId = parseRemoteId(id);
        this.#assertEnabled();
        const generation = this.#generation(environmentId);
        const confirmed = parseFingerprint(fingerprint);
        this.#clearCheck(environmentId);

        return this.#serial(async () => {
            this.#assertEnabled();
            if (generation !== this.#generation(environmentId)) return;
            const { store, runner, paths, known } = this.#deps;
            const environment = store.get(environmentId);

            if (!environment) throw new RemoteInputError('That environment does not exist');

            const status = this.#statuses.get(environmentId);
            if (status?.state !== 'needs-trust') {
                throw new RemoteInputError('There is no host key waiting to be trusted for that environment');
            }

            // A host may offer several keys: only the one this app showed is what the person looked at.
            if (status.fingerprint !== confirmed) {
                throw new RemoteInputError('That is not the host key that was shown');
            }

            const signal = this.#connectionOperations.signal;
            try {
                const host = await resolveHost(runner, paths, environment, 25_000, signal);
                signal.throwIfAborted();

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
                    confirmed,
                    signal
                );
            } catch (error) {
                // The host shows another key than the one confirmed: show the person the one it shows now.
                if (!signal.aborted && error instanceof RemoteError && error.failure === 'host-key-changed') {
                    await this.#connect(environmentId);
                }

                throw error;
            }

            signal.throwIfAborted();
            await this.#connect(environmentId);
        });
    };

    #cancelPending(environmentId: string): void {
        this.#bumpGeneration(environmentId);
        this.#clearCheck(environmentId);
        if (
            this.#installingId === environmentId ||
            this.#updatingId === environmentId ||
            this.#uninstallingId === environmentId
        ) {
            this.#installAbort?.abort();
        }
        this.#connections.get(environmentId)?.dispose();
    }

    #generation(id: string): number {
        return this.#disconnectGeneration.get(id) ?? 0;
    }

    #bumpGeneration(id: string): void {
        this.#disconnectGeneration.set(id, this.#generation(id) + 1);
    }

    #clearCheck(id: string): void {
        const pending = this.#pendingChecks.get(id);
        if (!pending) return;
        pending.abort.abort();
        this.#pendingChecks.delete(id);
    }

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
        const {
            runner,
            paths,
            known,
            get,
            freePort,
            hold,
            reverseTarget,
            now,
            log,
            timings,
            daemonChanged,
            createConnection,
        } = this.#deps;
        let connection: RemoteConnection | undefined;
        const listener = {
            status: (status: RemoteStatus) => {
                if (!connection || this.#connections.get(environment.id) !== connection) return;

                if (status.state === 'idle') this.#statuses.delete(environment.id);
                else this.#statuses.set(environment.id, status);
                this.#emit();
                if (status.state === 'connected') {
                    if (status.distro && this.#deps.store.get(environment.id)?.distro !== status.distro) {
                        void this.#deps.store
                            .setDistro(environment.id, status.distro)
                            .then(changed => {
                                if (changed && !this.#disposed) this.#emit();
                            })
                            .catch(() => undefined);
                    }
                    this.#onConnected(environment, connection);
                }
            },
            address: (address: DaemonAddress) => {
                if (!connection || this.#connections.get(environment.id) !== connection) return;
                daemonChanged?.(environment.id, address);
                if (connection.status.state === 'connected') this.#onConnected(environment, connection);
            },
        };
        const deps: ConnectionDeps = { runner, paths, known, get, freePort, hold, reverseTarget, now, log, timings };

        if (environment.transport === 'direct')
            throw new RemoteInputError('Direct connections have been retired. Enroll the machine through a backend');
        connection = createConnection
            ? createConnection(environment, deps, listener)
            : new RemoteConnection(environment, deps, listener);

        return connection;
    }

    /** Ensures connected SSH tunnels match the current local backend port (`-R`). */
    syncLocalBackend(localPort: number | undefined): void {
        if (localPort === undefined || this.#disposed) return;
        for (const [id, connection] of this.#connections) {
            if (connection.status.state === 'connected' && connection.address?.reverseLocalPort !== localPort) {
                void this.connect(id).catch(() => undefined);
            }
        }
    }

    #onConnected(environment: RemoteEnvironment, connection: RemoteConnection): void {
        const address = connection.address;
        if (!address || this.#disposed) return;
        const desiredReverse = this.#deps.reverseTarget?.();
        if (desiredReverse !== undefined && address.reverseLocalPort !== desiredReverse) {
            void this.connect(environment.id).catch(() => undefined);
            return;
        }
        const pairDaemon = this.#deps.pairDaemon;
        if (!pairDaemon) return;
        const signature = `${address.url}|${address.token}|${address.relayPort ?? ''}|${address.reverseLocalPort ?? ''}|${environment.name}`;
        if (this.#pairedSignatures.get(environment.id) === signature) return;
        this.#pairQueue = this.#pairQueue
            .then(async () => {
                if (this.#disposed || this.#connections.get(environment.id) !== connection) return;
                if (this.#pairedSignatures.get(environment.id) === signature) return;
                const result = await pairDaemon(environment, address, () => this.address(environment.id) === address);
                if (this.#disposed || this.#connections.get(environment.id) !== connection) return;
                this.#pairedSignatures.set(environment.id, signature);
                if (result?.machineId) this.#machineIds.set(environment.id, result.machineId);
            })
            .catch(error => {
                const detail = error instanceof Error ? error.message : String(error);
                this.#deps.log(`Pairing ${environment.name} with a backend failed: ${detail}`);
            });
    }

    /** Records persisted remote backend machine IDs for an SSH environment. */
    async setRemoteMachineIds(environmentId: string, nextIds: Record<string, string>): Promise<void> {
        if (this.#disposed || !this.#deps.store.get(environmentId)) return;
        const changed = await this.#deps.store.setRemoteMachineIds(environmentId, nextIds);
        if (changed && !this.#disposed) this.#emit();
    }

    /** Stops the connection for `id`. */
    async #end(id: string): Promise<void> {
        const connection = this.#connections.get(id);

        this.#connections.delete(id);
        this.#statuses.delete(id);
        this.#pairedSignatures.delete(id);
        this.#deps.daemonDisconnected?.(id);
        await connection?.stop();
    }

    /** Connects `id` without touching any other connection or the window's primary daemon. */
    async #connect(id: string, { timeoutMs }: { timeoutMs?: number } = {}): Promise<RemoteStatus> {
        if (this.#paused) return { state: 'idle' };
        const environment = this.#deps.store.get(id);

        if (!environment) throw new RemoteInputError('That environment does not exist');

        const generation = this.#generation(id);

        await this.#end(id);

        if (this.#disposed || this.#paused || generation !== this.#generation(id)) return { state: 'idle' };

        let connection: RemoteConnection;
        try {
            connection = await this.#create(environment);
        } catch (error) {
            if (this.#paused || generation !== this.#generation(id)) return { state: 'idle' };
            const failed: RemoteStatus = {
                state: 'failed',
                failure: 'auth',
                message: error instanceof RemoteInputError ? error.message : 'The environment could not be started',
            };
            this.#statuses.set(id, failed);
            this.#emit();
            return failed;
        }
        if (this.#disposed || this.#paused || generation !== this.#generation(id)) {
            connection.dispose();
            return { state: 'idle' };
        }

        this.#connections.set(id, connection);
        this.#statuses.set(id, { state: 'connecting' });
        this.#emit();

        const started = connection.start();

        if (timeoutMs === undefined) await started;
        else await Promise.race([started, new Promise(resolve => setTimeout(resolve, timeoutMs).unref())]);

        return connection.status;
    }
}
