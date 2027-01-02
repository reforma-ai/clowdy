import * as m from '@clowdy/i18n/messages';
import { makeAutoObservable, observable, runInAction } from 'mobx';

import {
    enrolledDaemonId,
    LOCAL_DAEMON_ID,
    parseEnrolledDaemonId,
    parseSshDaemonId,
    sshDaemonId,
} from '../bridge/daemons';
import { createUnavailableTransport } from './config';
import { HttpTransport, type HttpTransportOptions } from './httpTransport';

import type { BackendWorkspaceBinding, BackendWorkspaceStatus } from '../bridge/backends';
import type { RemoteDaemonBinding } from '../bridge/remote';
import type { DaemonSession } from '../stores/DaemonSession';
import type { Transport } from './transport';

export type DaemonEntryKind = 'local' | 'enrolled' | 'ssh';
export type DaemonEntryStatus = 'connecting' | 'connected' | 'offline' | 'revoked' | 'unavailable' | 'failed';

export interface DaemonEntry {
    readonly daemonId: string;
    readonly kind: DaemonEntryKind;
    readonly connectionId?: string;
    readonly machineId?: string;
    readonly backendId?: string;
    readonly environmentId?: string;
    readonly backendTunnel?: boolean;
    transport: Transport;
    status: DaemonEntryStatus;
    error?: string;
    retryAt?: number;
}

export interface DaemonRegistryOptions {
    primaryId?: string;
    registerPrimary?: boolean;
    ensureWorkspace?: (input: { connectionId: string; machineId: string }) => Promise<BackendWorkspaceBinding>;
    ensureSshDaemon?: (environmentId: string) => Promise<RemoteDaemonBinding>;
    createSshTransport?: (binding: RemoteDaemonBinding) => Transport;
    wrapTransport?: (transport: Transport) => Transport;
    createEnrolledTransport?: (binding: BackendWorkspaceBinding) => Transport;
}

/** The one way to a device through its backend, for the desktop app and the web: both must hear what the device can do. A native shell brings its own network. */
export function enrolledTransport(
    binding: BackendWorkspaceBinding,
    overrides: Pick<HttpTransportOptions, 'fetch' | 'WebSocket'> = {}
): Transport {
    return new HttpTransport({
        url: binding.url,
        token: binding.token,
        isLocal: false,
        workspaceOperations: binding.capabilities?.operations,
        workspaceRevision: binding.capabilities?.revision,
        ...(binding.workspaceTurnPinning && { workspaceTurnPinning: true }),
        ...(binding.backendTunnel && { backendTunnel: true }),
        ...(binding.refreshToken && { refreshToken: binding.refreshToken }),
        ...(overrides.fetch && { fetch: overrides.fetch }),
        ...(overrides.WebSocket && { WebSocket: overrides.WebSocket }),
    });
}

function statusMessage(status: DaemonEntryStatus, error?: string): string {
    if (error) return error;
    switch (status) {
        case 'revoked':
            return 'Workspace access was revoked';
        case 'offline':
            return 'This device is offline';
        case 'connecting':
            return 'Connecting to this device';
        case 'failed':
            return "Couldn't reach this device";
        default:
            return 'This device is unavailable';
    }
}

function entryStatus(status: BackendWorkspaceStatus): DaemonEntryStatus {
    if (status === 'incompatible') return 'failed';
    return status === 'idle' ? 'connecting' : status;
}

/** Gives a connection the address its daemon has now. */
export function moveTransport(transport: Transport, { url, token }: { url: string; token: string }): void {
    const raw = transport as Transport & { setUrl?: (url: string) => void };
    if (typeof raw.setAddress === 'function') {
        raw.setAddress({ url, token });
    } else {
        if (typeof raw.setUrl === 'function') raw.setUrl(url);
        if (typeof raw.setToken === 'function') raw.setToken(token);
    }
}

/**
 * Pool of daemon transports in the renderer, keyed by canonical daemon ID (`local`, `enrolled:<connectionId>:<machineId>`).
 * Enrolled daemons never silently fall back to the local daemon when offline, revoked, or unregistered.
 */
export class DaemonRegistry {
    readonly entries = observable.map<string, DaemonEntry>({}, { deep: false });
    readonly sessions = observable.map<string, DaemonSession>({}, { deep: false });
    readonly primaryId: string;
    readonly primary: Transport;
    readonly #ensureWorkspace?: DaemonRegistryOptions['ensureWorkspace'];
    readonly #ensureSshDaemon?: DaemonRegistryOptions['ensureSshDaemon'];
    readonly #createSshTransport: (binding: RemoteDaemonBinding) => Transport;
    readonly #sshRevisions = new Map<string, number>();
    readonly #wrap: (transport: Transport) => Transport;
    readonly #createEnrolledTransport: (binding: BackendWorkspaceBinding) => Transport;
    readonly #pending = new Map<string, Promise<DaemonEntry>>();
    readonly #unavailable = new Map<string, { message: string; transport: Transport }>();
    readonly #unavailableOwners = new WeakMap<Transport, string>();
    readonly #excluded = new Set<string>();
    readonly #connectionRevisions = new Map<string, number>();
    #disposed = false;
    #enrolledPaused = false;
    #enrolledRevision = 0;

    constructor(primary: Transport, options: DaemonRegistryOptions = {}) {
        const primaryId = options.primaryId ?? LOCAL_DAEMON_ID;
        this.primary = primary;
        this.primaryId = primaryId;
        this.#ensureWorkspace = options.ensureWorkspace;
        this.#ensureSshDaemon = options.ensureSshDaemon;
        this.#createSshTransport =
            options.createSshTransport ??
            (binding => new HttpTransport({ url: binding.url, token: binding.token, isLocal: false }));
        this.#wrap = options.wrapTransport ?? (t => t);
        this.#createEnrolledTransport = options.createEnrolledTransport ?? enrolledTransport;
        if (options.registerPrimary !== false) {
            this.entries.set(primaryId, {
                daemonId: primaryId,
                kind: 'local',
                transport: primary,
                status: 'connected',
            });
        }
        makeAutoObservable<DaemonRegistry, 'primary' | 'primaryId'>(this, {
            primary: false,
            primaryId: false,
            entries: observable,
            sessions: observable,
        });
    }

    /** Returns the transport bound to `daemonId`, or a fail-closed unavailable transport for unknown/inactive non-local IDs. */
    transportOf(daemonId: string | undefined): Transport {
        const key = daemonId ?? this.primaryId;
        const entry = this.entries.get(key);
        if (entry) {
            if (entry.kind !== 'local' && entry.status !== 'connected') {
                return this.#unavailableTransport(key, statusMessage(entry.status, entry.error));
            }
            return entry.transport;
        }
        if (key === LOCAL_DAEMON_ID) return this.primary;
        return this.#unavailableTransport(key, 'This device is unavailable');
    }

    entryOf(daemonId: string | undefined): DaemonEntry | undefined {
        return this.entries.get(daemonId ?? this.primaryId);
    }

    /** Returns the canonical daemon ID owning `transport` (including unavailable transports), or `undefined` when unknown. */
    daemonIdOf(transport: Transport | undefined): string | undefined {
        if (!transport) return undefined;
        if (transport === this.primary) return this.primaryId;
        for (const session of this.sessions.values()) {
            if (session.gatedTransport === transport) return session.daemonId;
        }
        for (const [daemonId, entry] of this.entries) {
            if (entry.transport === transport) return daemonId;
        }
        return this.#unavailableOwners.get(transport);
    }

    registerSession(session: DaemonSession): void {
        this.sessions.set(session.daemonId, session);
    }

    unregisterSession(session: DaemonSession): void {
        if (this.sessions.get(session.daemonId) === session) this.sessions.delete(session.daemonId);
    }

    sessionForTransport(transport: Transport | undefined): DaemonSession | undefined {
        return this.sessions.get(transport ? (this.daemonIdOf(transport) ?? '') : this.primaryId);
    }

    /** Opens or reuses an enrolled daemon connection through the main-process loopback proxy without leaking raw backend credentials. */
    openEnrolled({
        connectionId,
        machineId,
        backendId,
    }: {
        connectionId: string;
        machineId: string;
        backendId?: string;
    }): Promise<DaemonEntry> {
        if (this.#enrolledPaused) return Promise.reject(new Error('Remote device connections are paused'));
        const daemonId = enrolledDaemonId(connectionId, machineId);
        if (this.#excluded.has(daemonId)) return Promise.reject(new Error('This device is this computer'));
        const existing = this.entries.get(daemonId);
        if (existing && existing.status === 'connected') {
            return Promise.resolve(existing);
        }
        const inflight = this.#pending.get(daemonId);
        if (inflight) return inflight;

        const open = this.#openEnrolled(daemonId, connectionId, machineId, backendId).finally(() => {
            if (this.#pending.get(daemonId) === open) this.#pending.delete(daemonId);
        });
        this.#pending.set(daemonId, open);
        return open;
    }

    /** Opens a saved SSH environment directly, without requiring a backend account. */
    openSsh(environmentId: string): Promise<DaemonEntry> {
        if (this.#disposed) return Promise.reject(new Error('DaemonRegistry is disposed'));
        if (this.#enrolledPaused) return Promise.reject(new Error('Remote device connections are paused'));
        const daemonId = sshDaemonId(environmentId);
        const existing = this.entries.get(daemonId);
        if (existing?.status === 'connected' && !this.#unavailableOwners.has(existing.transport))
            return Promise.resolve(existing);
        const inflight = this.#pending.get(daemonId);
        if (inflight) return inflight;
        const open = this.#openSsh(environmentId, daemonId).finally(() => {
            if (this.#pending.get(daemonId) === open) this.#pending.delete(daemonId);
        });
        this.#pending.set(daemonId, open);
        return open;
    }

    async #openSsh(environmentId: string, daemonId: string): Promise<DaemonEntry> {
        if (!this.#ensureSshDaemon) throw new Error('SSH daemon transport bridge is unavailable');
        const revision = this.#enrolledRevision;
        const environmentRevision = this.#sshRevisions.get(environmentId) ?? 0;
        const binding = await this.#ensureSshDaemon(environmentId);
        if (this.#disposed) throw new Error('DaemonRegistry is disposed');
        if (revision !== this.#enrolledRevision || environmentRevision !== (this.#sshRevisions.get(environmentId) ?? 0))
            throw new Error('The remote device connection changed');
        const previous = this.entries.get(daemonId);
        const reusable = previous && !this.#unavailableOwners.has(previous.transport);
        const transport = reusable ? previous.transport : this.#wrap(this.#createSshTransport(binding));
        if (reusable && binding.status === 'connected') moveTransport(transport, binding);
        const entry: DaemonEntry = {
            daemonId,
            kind: 'ssh',
            environmentId,
            transport,
            status: binding.status,
            ...(binding.error && { error: binding.error }),
        };
        runInAction(() => {
            this.entries.set(daemonId, entry);
            this.#unavailable.delete(daemonId);
        });
        return entry;
    }

    /** Removes a direct route, including any open that has not settled yet. */
    dropSsh(environmentId: string): void {
        const daemonId = sshDaemonId(environmentId);
        this.#sshRevisions.set(environmentId, (this.#sshRevisions.get(environmentId) ?? 0) + 1);
        this.#pending.delete(daemonId);
        this.sessions.get(daemonId)?.dispose();
        this.sessions.delete(daemonId);
        this.entries.get(daemonId)?.transport.close?.();
        this.entries.delete(daemonId);
        this.#unavailable.delete(daemonId);
    }

    async #openEnrolled(
        daemonId: string,
        connectionId: string,
        machineId: string,
        backendId?: string
    ): Promise<DaemonEntry> {
        if (!this.#ensureWorkspace) {
            throw new Error('Enrolled daemon transport bridge is unavailable');
        }
        const revision = this.#enrolledRevision;
        const connectionRevision = this.#connectionRevisions.get(connectionId) ?? 0;
        const binding = await this.#ensureWorkspace({ connectionId, machineId });
        if (this.#disposed) throw new Error('DaemonRegistry is disposed');
        if (
            revision !== this.#enrolledRevision ||
            connectionRevision !== (this.#connectionRevisions.get(connectionId) ?? 0)
        )
            throw new Error('The remote device connection changed');
        const status = entryStatus(binding.status);
        const resolvedDaemonId = binding.daemonId || daemonId;
        if (this.#excluded.has(resolvedDaemonId)) throw new Error('This device is this computer');
        const previous = this.entries.get(resolvedDaemonId);
        const reusable =
            previous?.kind === 'enrolled' &&
            !this.#unavailableOwners.has(previous.transport) &&
            (status !== 'connected' || typeof previous.transport.setAddress === 'function');
        const transport = reusable ? previous.transport : this.#wrap(this.#createEnrolledTransport(binding));
        if (reusable && status === 'connected')
            transport.setAddress?.({
                url: binding.url,
                token: binding.token,
                workspaceOperations: binding.capabilities?.operations,
                workspaceRevision: binding.capabilities?.revision,
                ...(binding.workspaceTurnPinning && { workspaceTurnPinning: true }),
            });
        const entry: DaemonEntry = {
            daemonId: resolvedDaemonId,
            kind: 'enrolled',
            connectionId,
            machineId,
            ...(backendId && { backendId }),
            ...(binding.backendTunnel && { backendTunnel: true }),
            transport,
            status,
            ...(binding.status === 'incompatible' && {
                error: m.desktop_conversation_workspace_connection_requires_update(),
            }),
        };
        if (previous && previous.kind === 'enrolled' && previous.transport !== transport) {
            previous.transport.close?.();
        }
        runInAction(() => {
            this.entries.set(entry.daemonId, entry);
        });
        return entry;
    }

    setEnrolledPaused(paused: boolean): void {
        if (paused === this.#enrolledPaused) return;
        this.#enrolledPaused = paused;
        this.#enrolledRevision++;
        if (!paused) return;
        this.#pending.clear();
        for (const [id, entry] of this.entries) {
            if (entry.kind === 'local') continue;
            if (entry.kind === 'ssh') {
                this.dropSsh(entry.environmentId!);
                continue;
            }
            entry.transport.close?.();
            this.entries.delete(id);
            this.#unavailable.delete(id);
        }
    }

    /** Closes and removes all enrolled entries belonging to `connectionId` (e.g. after sign-out, removal, or account switch). */
    dropConnection(connectionId: string): void {
        this.#connectionRevisions.set(connectionId, (this.#connectionRevisions.get(connectionId) ?? 0) + 1);
        for (const key of [...this.#pending.keys()]) {
            if (parseEnrolledDaemonId(key)?.connectionId === connectionId) this.#pending.delete(key);
        }
        runInAction(() => {
            for (const [id, entry] of [...this.entries]) {
                if (entry.kind !== 'enrolled' || entry.connectionId !== connectionId) continue;
                entry.transport.close?.();
                this.entries.delete(id);
                this.#unavailable.delete(id);
            }
        });
        for (const key of [...this.#unavailable.keys()]) {
            if (parseEnrolledDaemonId(key)?.connectionId === connectionId) this.#unavailable.delete(key);
        }
    }

    /** Closes a device that must not be open, and keeps it closed whatever asks for it or reports on it later: this computer, reached through its account. */
    exclude(daemonId: string): void {
        this.#excluded.add(daemonId);
        const entry = this.entries.get(daemonId);
        if (entry?.kind !== 'enrolled') return;
        entry.transport.close?.();
        this.entries.delete(daemonId);
        this.#unavailable.delete(daemonId);
    }

    /** Updates an existing daemon's loopback address (e.g., daemon replacement or reconnect) without reloading the window. */
    applyDaemonChange(payload: { daemonId?: string; url: string; token: string }): void {
        const key = payload.daemonId ?? this.primaryId;
        const entry = this.entries.get(key);
        if (!entry) return;
        moveTransport(entry.transport, payload);
        if (entry.status !== 'connected') {
            runInAction(() => {
                this.entries.set(key, { ...entry, status: 'connected', error: undefined });
            });
        }
    }

    /** Updates the in-memory bearer token for all enrolled transports belonging to `connectionId`. */
    applyEnrolledToken(connectionId: string, token: string): void {
        if (!token) return;
        for (const entry of this.entries.values()) {
            if (entry.kind !== 'enrolled' || entry.connectionId !== connectionId) continue;
            if (typeof entry.transport.setToken === 'function') entry.transport.setToken(token);
        }
    }

    /** Updates enrolled workspace status (`open` | `connecting` | `revoked` | `closed`) from main-process lifecycle events. */
    applyWorkspaceStatus({
        daemonId,
        status,
        error,
    }: {
        daemonId: string;
        status: BackendWorkspaceStatus;
        error?: string;
    }): void {
        if (this.#enrolledPaused || this.#excluded.has(daemonId)) return;
        const entry = this.entries.get(daemonId);
        const parsed = parseEnrolledDaemonId(daemonId);
        const ssh = parseSshDaemonId(daemonId);
        const mapped = entryStatus(status);
        error ??= status === 'incompatible' ? m.desktop_conversation_workspace_connection_requires_update() : undefined;
        runInAction(() => {
            if (entry) {
                this.entries.set(daemonId, { ...entry, status: mapped, error });
            } else if (parsed || ssh) {
                this.entries.set(daemonId, {
                    daemonId,
                    kind: ssh ? 'ssh' : 'enrolled',
                    ...(parsed && { connectionId: parsed.connectionId, machineId: parsed.machineId }),
                    ...(ssh && { environmentId: ssh.environmentId }),
                    transport: this.#unavailableTransport(daemonId, statusMessage(mapped, error)),
                    status: mapped,
                    error,
                });
            }
        });
    }

    #unavailableTransport(key: string, message: string): Transport {
        // Return a deterministic fail-closed non-local transport; replace only when the failure reason changes.
        let cached = this.#unavailable.get(key);
        if (!cached || cached.message !== message) {
            const transport = createUnavailableTransport(message, false);
            this.#unavailableOwners.set(transport, key);
            cached = { message, transport };
            this.#unavailable.set(key, cached);
        }
        return cached.transport;
    }

    dispose(): void {
        this.#disposed = true;
        for (const entry of this.entries.values()) {
            entry.transport.close?.();
        }
        this.#pending.clear();
        this.#unavailable.clear();
        this.sessions.clear();
    }
}
