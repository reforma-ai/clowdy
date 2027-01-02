import { Browser } from '@capacitor/browser';
import { Capacitor } from '@capacitor/core';
import { Preferences } from '@capacitor/preferences';
import {
    type BackendBinaryResponse,
    type BackendConnection,
    type BackendRemoteInput,
    type BackendRequest,
    type BackendResponse,
    type BackendSignInInput,
    type BackendSignInPending,
    type BackendsBridge,
    type BackendWorkspaceBinding,
    type BackendWorkspaceStatus,
    CLOUD_BACKEND_CONNECTION_ID,
    CLOUD_BACKEND_NAME,
} from '@clowdy/app/bridge/backends';
import { enrolledDaemonId } from '@clowdy/app/bridge/daemons';
import { openExternalUrl } from '@clowdy/lib/externalLink';
import {
    BACKEND_PROTOCOL_VERSION,
    type BackendIdentity,
    DEFAULT_CLOUD_BACKEND_URL,
    SSH_RELAY_MAX_FRAME_BYTES,
    SSH_RELAY_OPERATION,
    SSH_RELAY_REST,
    SSH_RELAY_SUBPROTOCOL,
    type SshRelayDesktopMessage,
    type SshRelayDeviceMessage,
    sshRelayDeviceMessageSchema,
    supportsWorkspace,
    terminalTokenProtocol,
    type WorkspaceCapabilities,
    workspaceCapabilitiesOf,
} from '@clowdy/protocol';

import { ClowdyNative, type ClowdyNativePlugin } from './clowdyNative';
import { nativeFetch } from './nativeFetch';
import { NativeWebSocket } from './nativeWebSocket';

import type { FetchRequest } from '@clowdy/app/daemon/requestScheduler';

const CONNECTIONS_KEY = 'clowdy:mobile:backends';
const TOKEN = /^[A-Za-z0-9_-]{20,200}$/;
const REFUSED = new Set([
    '/v1/pair',
    '/v1/worker/connect',
    '/v1/client-trust/physical-requests',
    '/v1/client-trust/physical-code',
]);
const MACHINE_ID = /^[A-Za-z0-9_-]{1,200}$/;
const RELAY_HANDSHAKE_TIMEOUT_MS = 12_000;
const RELAY_MAX_BUFFERED_BYTES = SSH_RELAY_MAX_FRAME_BYTES * 4;
const secretKey = (id: string) => `clowdy:backend:${id}`;
const record = (value: unknown): Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

type BackendFailure = Extract<BackendResponse, { ok: false }>;

interface SavedConnection {
    id: string;
    name: string;
    url: string;
    backendId: string | null;
    expiresAt?: number;
}

/** A connected device of the user whose programs can use the SSH keys of this phone. */
export interface SshRelayTarget {
    readonly daemonId: string;
    readonly machineId: string;
    /** The account and machine behind `daemonId`. What was allowed for one is not for another. */
    readonly deviceKey: string;
    /** Absent until the machine directory was read. */
    readonly name?: string;
    readonly revision: number;
    /** Aborts when the device goes away or its capabilities change. */
    readonly connected: AbortSignal;
}

export interface SshRelay {
    send(message: SshRelayDesktopMessage): void;
    /** What was sent before still goes out. */
    close(): void;
}

export interface SshRelayHandlers {
    /** Called as the channel opens, before its first message. */
    onOpen(relay: SshRelay): void;
    onMessage(message: SshRelayDeviceMessage): void;
    /** Called once for a channel that was open, however it ends. */
    onClose(): void;
}

interface ConnectedWorkspace {
    connectionId: string;
    machineId: string;
    deviceKey: string;
    capabilities: WorkspaceCapabilities;
    connected: AbortController;
}

export interface MobileBackendsOptions {
    fetch?: FetchRequest;
    WebSocket?: typeof WebSocket;
    preferences?: Pick<typeof Preferences, 'get' | 'set' | 'remove'>;
    secrets?: Pick<ClowdyNativePlugin, 'secretGet' | 'secretSet' | 'secretDelete'>;
    cloudUrl?: string;
    deviceName?: string;
    now?: () => number;
    closeBrowser?: () => Promise<void>;
    openExternal?: (url: string) => void | Promise<void>;
}

interface SignInTransaction {
    connection: BackendConnection;
    connectionId: string | null;
    state: string;
    proof?: { id: string; pollSecret: string; state: string };
    pending: BackendSignInPending | null;
    cancelled: boolean;
    finishing: boolean;
    wake?: () => void;
    done: Promise<BackendConnection>;
}

export class MobileSignInError extends Error {
    constructor(
        readonly reason: 'cancelled' | 'expired' | 'refused' | 'mismatch' | 'unsupported',
        message: string
    ) {
        super(message);
    }
}

export function validateMobileBackendUrl(value: string): string {
    const url = new URL(value.trim());
    const loopback =
        url.hostname === 'localhost' || url.hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(url.hostname);
    if (
        (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
        url.username ||
        url.password ||
        (url.pathname !== '/' && url.pathname !== '') ||
        url.search ||
        url.hash
    ) {
        throw new Error('Use an HTTPS server origin');
    }
    return url.origin;
}

function allowedPath(path: string): boolean {
    if (path.length > 2048 || !/^\/v1\/[\x21-\x7e]*$/.test(path) || path.includes('#') || path.includes('\\'))
        return false;
    const pathname = path.split('?')[0]!;
    if (
        pathname.includes('//') ||
        /%(2e|2f|5c|00)/i.test(pathname) ||
        pathname.split('/').some(part => part === '.' || part === '..')
    )
        return false;
    const normalized = pathname.replace(/\/+$/, '').toLowerCase();
    return !REFUSED.has(normalized) && !normalized.startsWith('/v1/client-trust/physical-');
}

function connection(saved: SavedConnection, builtin = false): BackendConnection {
    return {
        id: saved.id,
        name: saved.name,
        url: saved.url,
        backendId: saved.backendId,
        kind: 'remote',
        builtin,
        ca: null,
        user: null,
        status: 'signedOut',
    };
}

/** Mobile owns each credential in native secure storage. Preferences only contains connection metadata and UI caches. */
export class MobileBackendsBridge {
    readonly bridge: BackendsBridge;
    readonly #fetch: FetchRequest;
    readonly #preferences: NonNullable<MobileBackendsOptions['preferences']>;
    readonly #secrets: NonNullable<MobileBackendsOptions['secrets']>;
    readonly #options: MobileBackendsOptions;
    readonly #connections = new Map<string, BackendConnection>();
    readonly #expiry = new Map<string, number>();
    readonly #mismatched = new Set<string>();
    readonly #listeners = new Set<(connections: BackendConnection[]) => void>();
    readonly #beforeSignOutListeners = new Set<(connectionId: string, deletePush: () => void) => void>();
    readonly #signInListeners = new Set<(pending: BackendSignInPending | null) => void>();
    readonly #workspaceListeners = new Set<(event: { daemonId: string; status: BackendWorkspaceStatus }) => void>();
    readonly #workspaceStatuses = new Map<string, BackendWorkspaceStatus>();
    readonly #connectedWorkspaces = new Map<string, ConnectedWorkspace>();
    /** Names from the machine directory, by daemon ID. */
    readonly #machineNames = new Map<string, string>();
    readonly #sshRelayListeners = new Set<() => void>();
    #loaded?: Promise<void>;
    #persisting: Promise<void> = Promise.resolve();
    #starting: Promise<void> = Promise.resolve();
    #signIn?: SignInTransaction;

    constructor(options: MobileBackendsOptions = {}) {
        this.#options = options;
        this.#fetch = options.fetch ?? nativeFetch;
        this.#preferences = options.preferences ?? Preferences;
        this.#secrets = options.secrets ?? ClowdyNative;
        const cloudUrl = validateMobileBackendUrl(
            options.cloudUrl ?? import.meta.env.VITE_CLOWDY_CLOUD_URL ?? DEFAULT_CLOUD_BACKEND_URL
        );
        this.#connections.set(
            CLOUD_BACKEND_CONNECTION_ID,
            connection(
                { id: CLOUD_BACKEND_CONNECTION_ID, name: CLOUD_BACKEND_NAME, url: cloudUrl, backendId: null },
                true
            )
        );
        this.bridge = {
            list: async () => {
                await this.#load();
                return this.#snapshot();
            },
            addRemote: input => this.#addRemote(input),
            rename: async (id, name) => {
                await this.#load();
                const current = this.#get(id);
                if (current.builtin) throw new Error('Clowdy Cloud cannot be renamed');
                if (!name.trim()) throw new Error('Enter a server name');
                const next = { ...current, name: name.trim() };
                this.#connections.set(id, next);
                await this.#persist();
                this.#emit();
                return next;
            },
            remove: async id => {
                await this.#load();
                if (this.#get(id).builtin) throw new Error('Clowdy Cloud cannot be removed');
                if (this.#signIn?.connection.id === id) await this.bridge.cancelSignIn();
                await this.bridge.signOut(id);
                this.#connections.delete(id);
                this.#expiry.delete(id);
                await this.#persist();
                this.#emit();
            },
            leave: async () => {
                throw new Error('This mobile device is not enrolled as a worker');
            },
            retry: async id => {
                await this.#load();
                return this.#retry(id);
            },
            request: req => this.#request(req),
            readBinary: req => this.#readBinary(req),
            signIn: input => this.#startSignIn(input),
            cancelSignIn: () => this.#cancelSignIn(),
            pendingSignIn: async () => this.#signIn?.pending ?? null,
            onSignInChange: listener => {
                this.#signInListeners.add(listener);
                return () => {
                    this.#signInListeners.delete(listener);
                };
            },
            signOut: id => this.#signOut(id),
            openAdministration: async (id, scope) => {
                await this.#load();
                const current = await this.#retry(id);
                if (current.status !== 'connected') throw new Error('Sign in to administer this server');
                const url = new URL(current.url);
                url.pathname = '/account';
                if (scope) {
                    const response = await this.#request({
                        connectionId: id,
                        method: 'GET',
                        path: scope.spaceId ? `/v1/spaces/${encodeURIComponent(scope.spaceId)}` : '/v1/teams',
                    });
                    if (!response.ok) throw new Error('Administration unavailable for this scope');
                    const space = record(response.body);
                    if (
                        scope.spaceId
                            ? space.id !== scope.spaceId || space.teamId !== scope.organizationId
                            : !Array.isArray(response.body) ||
                              !response.body.some(team => record(team).id === scope.organizationId)
                    ) {
                        throw new Error('Administration unavailable for this scope');
                    }
                    url.pathname = '/';
                    url.searchParams.set('organization', scope.organizationId);
                    url.searchParams.set('page', scope.spaceId ? 'space' : 'overview');
                    if (scope.spaceId) url.searchParams.set('space', scope.spaceId);
                }
                const active = this.#get(id);
                if (
                    active.status !== 'connected' ||
                    active.backendId !== current.backendId ||
                    active.user?.id !== current.user?.id
                )
                    throw new Error('Backend connection changed');
                await (this.#options.openExternal ?? openExternalUrl)(url.toString());
            },
            ensureWorkspace: input => this.#ensureWorkspace(input),
            onWorkspaceStatus: listener => {
                this.#workspaceListeners.add(listener);
                for (const [daemonId, status] of this.#workspaceStatuses) listener({ daemonId, status });
                return () => {
                    this.#workspaceListeners.delete(listener);
                };
            },
            onChange: listener => {
                this.#listeners.add(listener);
                return () => {
                    this.#listeners.delete(listener);
                };
            },
            readCache: async key => (await this.#preferences.get({ key: `clowdy:mobile:cache:${key}` })).value,
            writeCache: async (key, value) => {
                const entry = { key: `clowdy:mobile:cache:${key}` };
                if (value === null) await this.#preferences.remove(entry);
                else await this.#preferences.set({ ...entry, value });
            },
        };
    }

    #now(): number {
        return (this.#options.now ?? Date.now)();
    }
    #snapshot(): BackendConnection[] {
        return [...this.#connections.values()].map(item => ({ ...item }));
    }
    #emit(): void {
        for (const listener of this.#listeners) listener(this.#snapshot());
        this.#emitSshRelay();
    }
    #emitSshRelay(): void {
        for (const listener of this.#sshRelayListeners) listener();
    }
    #emitSignIn(): void {
        for (const listener of this.#signInListeners) listener(this.#signIn?.pending ?? null);
    }
    #get(id: string): BackendConnection {
        const found = this.#connections.get(id);
        if (!found) throw new Error('Connection not found');
        return found;
    }
    #set(next: BackendConnection): BackendConnection {
        this.#connections.set(next.id, next);
        this.#emit();
        return next;
    }
    #workspace(daemonId: string, status: BackendWorkspaceStatus): void {
        // A probe of a connected device says nothing yet, so its channels stay open meanwhile.
        if (status !== 'connected' && status !== 'connecting') {
            const workspace = this.#connectedWorkspaces.get(daemonId);
            this.#connectedWorkspaces.delete(daemonId);
            workspace?.connected.abort();
            if (workspace) this.#emitSshRelay();
        }
        if (this.#workspaceStatuses.get(daemonId) === status) return;
        this.#workspaceStatuses.set(daemonId, status);
        for (const listener of this.#workspaceListeners) listener({ daemonId, status });
    }
    #persist(): Promise<void> {
        const value = JSON.stringify(
            [...this.#connections.values()].map(({ id, name, url, backendId }) => ({
                id,
                name,
                url,
                backendId,
                expiresAt: this.#expiry.get(id),
            }))
        );
        const save = this.#persisting
            .catch(() => undefined)
            .then(() => this.#preferences.set({ key: CONNECTIONS_KEY, value }));
        this.#persisting = save;
        return save;
    }
    #load(): Promise<void> {
        this.#loaded ??= (async () => {
            const stored = await this.#preferences.get({ key: CONNECTIONS_KEY });
            let rows: unknown = [];
            try {
                rows = JSON.parse(stored.value ?? '[]');
            } catch {
                /* Recover a malformed preferences value with the built-in connection. */
            }
            if (Array.isArray(rows))
                for (const row of rows) {
                    const saved = record(row);
                    if (
                        typeof saved.id !== 'string' ||
                        !/^[A-Za-z0-9_-]{1,128}$/.test(saved.id) ||
                        typeof saved.url !== 'string' ||
                        typeof saved.name !== 'string'
                    )
                        continue;
                    try {
                        const url = validateMobileBackendUrl(saved.url);
                        const previous = this.#connections.get(saved.id);
                        if (previous?.builtin && previous.url !== url) continue;
                        this.#connections.set(
                            saved.id,
                            connection(
                                {
                                    id: saved.id,
                                    name: previous?.builtin ? CLOUD_BACKEND_NAME : saved.name,
                                    url,
                                    backendId: typeof saved.backendId === 'string' ? saved.backendId : null,
                                },
                                previous?.builtin
                            )
                        );
                        if (typeof saved.expiresAt === 'number') this.#expiry.set(saved.id, saved.expiresAt);
                    } catch {
                        /* Ignore a saved origin that no longer passes validation. */
                    }
                }
            await Promise.all([...this.#connections.keys()].map(id => this.#retry(id)));
        })();
        return this.#loaded;
    }
    async #token(id: string): Promise<string | null> {
        const expiresAt = this.#expiry.get(id);
        if (expiresAt && expiresAt <= this.#now()) return null;
        try {
            const { value } = await this.#secrets.secretGet({ key: secretKey(id) });
            return value && TOKEN.test(value) ? value : null;
        } catch {
            return null;
        }
    }
    async #send(current: BackendConnection, path: string, init: RequestInit, token?: string | null): Promise<Response> {
        return this.#fetch(`${current.url}${path}`, {
            ...init,
            headers: {
                'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
                ...(token && { authorization: `Bearer ${token}` }),
                ...init.headers,
            },
            redirect: 'error',
            signal: init.signal ?? AbortSignal.timeout(8000),
        });
    }
    async #retry(id: string): Promise<BackendConnection> {
        const current = this.#get(id);
        const token = await this.#token(id);
        if (!token) return this.#set({ ...current, user: null, status: 'signedOut', detail: undefined });
        try {
            const response = await this.#send(current, '/v1/identity', { method: 'GET' }, token);
            if (!response.ok)
                return this.#set({
                    ...current,
                    status: response.status === 401 || response.status === 403 ? 'unauthorized' : 'unreachable',
                });
            const identity = (await response.json()) as BackendIdentity;
            if (
                identity.principal?.kind !== 'client' ||
                !identity.backendId ||
                (current.backendId && current.backendId !== identity.backendId)
            ) {
                this.#mismatched.add(id);
                return this.#set({
                    ...current,
                    status: 'unauthorized',
                    detail: 'The server identity does not match this connection',
                });
            }
            this.#mismatched.delete(id);
            const next = this.#set({
                ...current,
                backendId: identity.backendId,
                user: identity.user ?? null,
                status: 'connected',
                detail: undefined,
            });
            await this.#persist();
            return next;
        } catch {
            return this.#set({ ...current, status: 'unreachable' });
        }
    }
    async #addRemote(input: BackendRemoteInput): Promise<BackendConnection> {
        await this.#load();
        if (input.ssh || input.ca) throw new Error('Install the server certificate authority in system settings');
        const url = validateMobileBackendUrl(input.url);
        if (!input.name.trim() || !TOKEN.test(input.token))
            throw new Error('Enter a server name and member credential');
        const existing = input.id
            ? this.#get(input.id)
            : [...this.#connections.values()].find(item => item.url === url);
        if (existing && existing.url !== url) throw new Error('A saved connection cannot change its server origin');
        const current =
            existing ?? connection({ id: crypto.randomUUID(), name: input.name.trim(), url, backendId: null });
        const response = await this.#send(current, '/v1/identity', { method: 'GET' }, input.token);
        if (!response.ok) throw new Error('The server refused this credential');
        const identity = (await response.json()) as BackendIdentity;
        if (
            identity.principal?.kind !== 'client' ||
            !identity.backendId ||
            (current.backendId && current.backendId !== identity.backendId)
        )
            throw new Error('The server identity does not match this connection');
        await this.#secrets.secretSet({ key: secretKey(current.id), value: input.token });
        this.#expiry.delete(current.id);
        this.#mismatched.delete(current.id);
        const next = {
            ...current,
            backendId: identity.backendId,
            user: identity.user ?? null,
            status: 'connected' as const,
        };
        this.#connections.set(next.id, next);
        await this.#persist();
        this.#emit();
        return next;
    }
    async #authorized(req: BackendRequest): Promise<Response | BackendFailure> {
        await this.#load();
        const current = this.#connections.get(req.connectionId);
        if (!current) return { ok: false, status: 404, error: 'not_found' };
        if (!allowedPath(req.path)) return { ok: false, status: 403, error: 'forbidden' };
        if (this.#mismatched.has(current.id)) return { ok: false, status: 409, error: 'backend_mismatch' };
        const token = await this.#token(current.id);
        if (!token) {
            this.#set({ ...current, status: 'signedOut', user: null });
            return { ok: false, status: 401, error: 'unauthorized' };
        }
        const headers: Record<string, string> = {};
        let body: BodyInit | undefined;
        if (req.binary) {
            headers['content-type'] = req.binary.mediaType;
            body = req.binary.bytes;
        } else if (req.body !== undefined) {
            headers['content-type'] = 'application/json';
            body = JSON.stringify(req.body);
        }
        try {
            const response = await this.#send(current, req.path, { method: req.method, headers, body }, token);
            if (response.status === 401) this.#set({ ...current, status: 'unauthorized' });
            const tunnel = /^\/v1\/machines\/([^/?]+)\/daemon(?:\/|$)/.exec(req.path);
            if (tunnel && !response.ok)
                this.#workspace(
                    enrolledDaemonId(current.id, decodeURIComponent(tunnel[1]!)),
                    response.status === 403 ? 'revoked' : 'offline'
                );
            return response;
        } catch {
            return { ok: false, status: 0, error: 'unreachable' };
        }
    }
    async #failure(response: Response): Promise<BackendFailure> {
        const info = record(await response.json().catch(() => null));
        const { error: _error, message: _message, ...details } = info;
        return {
            ok: false,
            status: response.status,
            error: typeof info.error === 'string' ? info.error : `http_${response.status}`,
            ...(typeof info.message === 'string' && { message: info.message }),
            ...(Object.keys(details).length > 0 && { details }),
        };
    }
    async #request<T>(req: BackendRequest): Promise<BackendResponse<T>> {
        const response = await this.#authorized(req);
        if (!(response instanceof Response)) return response;
        if (!response.ok) return this.#failure(response);
        const body = response.status === 204 ? undefined : await response.json().catch(() => undefined);
        if (req.method === 'GET' && req.path === '/v1/machines') this.#keepMachineNames(req.connectionId, body);
        return { ok: true, status: response.status, body: body as T };
    }
    async #readBinary(req: Omit<BackendRequest, 'body' | 'binary'>): Promise<BackendBinaryResponse> {
        const response = await this.#authorized(req);
        if (!(response instanceof Response)) return response;
        if (!response.ok) return this.#failure(response);
        return {
            ok: true,
            status: response.status,
            mediaType: response.headers.get('content-type') ?? 'application/octet-stream',
            bytes: await response.arrayBuffer(),
        };
    }
    async #signOut(id: string): Promise<BackendConnection> {
        await this.#load();
        if (this.#signIn?.connection.id === id) await this.#cancelSignIn();
        const current = this.#get(id);
        // An expired credential is still sent to revoke. A backend 401 confirms it is already gone.
        const token = await this.#secrets
            .secretGet({ key: secretKey(id) })
            .then(result => result.value)
            .catch(() => null);
        if (token) {
            for (const listener of this.#beforeSignOutListeners) {
                try {
                    listener(id, () => {
                        void this.#send(current, '/v1/session/push', { method: 'DELETE' }, token).catch(
                            () => undefined
                        );
                    });
                } catch {
                    // Best-effort cleanup never blocks sign out.
                }
            }
            const response = await this.#send(current, '/v1/session/revoke', { method: 'POST' }, token);
            if (!response.ok && response.status !== 401) throw new Error('The server could not confirm sign out');
        }
        await this.#secrets.secretDelete({ key: secretKey(id) });
        this.#expiry.delete(id);
        const next = this.#set({ ...current, status: 'signedOut', user: null, detail: undefined });
        for (const daemonId of this.#workspaceStatuses.keys())
            if (daemonId.startsWith(`enrolled:${id}:`)) this.#workspace(daemonId, 'revoked');
        await this.#persist();
        return next;
    }
    async #ensureWorkspace({
        connectionId,
        machineId,
    }: {
        connectionId: string;
        machineId: string;
    }): Promise<BackendWorkspaceBinding> {
        await this.#load();
        const current = this.#get(connectionId);
        if (this.#mismatched.has(connectionId)) throw new Error('The server identity does not match this connection');
        const token = await this.#token(connectionId);
        if (!token) throw new Error('Sign in again to connect to this machine');
        const daemonId = enrolledDaemonId(connectionId, machineId);
        const path = `/v1/machines/${encodeURIComponent(machineId)}/daemon`;
        this.#workspace(daemonId, 'connecting');
        const probe = await this.#request({ connectionId, path: `${path}/v1/health`, method: 'GET' });
        const capabilities = probe.ok ? workspaceCapabilitiesOf(probe.body) : undefined;
        const status: BackendWorkspaceStatus = probe.ok
            ? supportsWorkspace(probe.body, undefined, capabilities)
                ? 'connected'
                : 'incompatible'
            : probe.status === 401 || probe.status === 403
              ? 'revoked'
              : probe.error === 'incompatible'
                ? 'incompatible'
                : 'offline';
        if (status === 'connected' && capabilities)
            this.#keepWorkspace(daemonId, { connection: current, machineId, capabilities });
        this.#workspace(daemonId, status);
        if (!probe.ok && probe.status === 401) throw new Error('Sign in again to connect to this machine');
        return {
            daemonId,
            url: `${current.url}${path}`,
            token,
            status,
            backendTunnel: true,
            ...(capabilities && { capabilities }),
        };
    }
    #deviceKey({ backendId, user }: BackendConnection, machineId: string): string | undefined {
        return backendId && user ? `${backendId}:${user.id}:${machineId}` : undefined;
    }
    #keepWorkspace(
        daemonId: string,
        {
            connection: { id },
            machineId,
            capabilities,
        }: { connection: BackendConnection; machineId: string; capabilities: WorkspaceCapabilities }
    ): void {
        const current = this.#connections.get(id);
        const deviceKey = current && this.#deviceKey(current, machineId);
        const known = this.#connectedWorkspaces.get(daemonId);
        const isSame =
            known?.deviceKey === deviceKey && JSON.stringify(known?.capabilities) === JSON.stringify(capabilities);
        if (!deviceKey || (known && isSame)) return;
        this.#connectedWorkspaces.set(daemonId, {
            connectionId: id,
            machineId,
            deviceKey,
            capabilities,
            connected: new AbortController(),
        });
        known?.connected.abort();
        this.#emitSshRelay();
    }
    #keepMachineNames(connectionId: string, machines: unknown): void {
        if (!Array.isArray(machines)) return;
        let changed = false;
        for (const machine of machines) {
            const { id, name } = record(machine);
            if (typeof id !== 'string' || !MACHINE_ID.test(id) || typeof name !== 'string' || !name) continue;
            const daemonId = enrolledDaemonId(connectionId, id);
            if (this.#machineNames.get(daemonId) === name) continue;
            this.#machineNames.set(daemonId, name);
            changed = true;
        }
        if (changed) this.#emitSshRelay();
    }
    /** Connected devices that can ask for the SSH keys of this phone. */
    sshRelayTargets(): SshRelayTarget[] {
        return [...this.#connectedWorkspaces].flatMap(([daemonId, workspace]) => {
            const { connectionId, machineId, deviceKey, capabilities, connected } = workspace;
            const current = this.#connections.get(connectionId);
            if (
                current?.status !== 'connected' ||
                this.#mismatched.has(connectionId) ||
                this.#deviceKey(current, machineId) !== deviceKey ||
                !capabilities.operations.includes(SSH_RELAY_OPERATION)
            )
                return [];
            const name = this.#machineNames.get(daemonId);
            return [
                {
                    daemonId,
                    machineId,
                    deviceKey,
                    revision: capabilities.revision,
                    connected: connected.signal,
                    ...(name && { name }),
                },
            ];
        });
    }
    /** Called when `sshRelayTargets` may have changed. */
    onSshRelayChange(listener: () => void): () => void {
        this.#sshRelayListeners.add(listener);
        return () => void this.#sshRelayListeners.delete(listener);
    }
    /** Connects to a machine known only by its ID, as in a push. False when that is worth another try. */
    async ensureMachine(machineId: string): Promise<boolean> {
        if (!MACHINE_ID.test(machineId)) return true;
        await this.#load();
        const results = await Promise.all(
            [...this.#connections.keys()].map(async id => {
                let current = this.#get(id);
                if (current.status === 'signedOut' || this.#mismatched.has(id)) return 'absent';
                if (current.status !== 'connected') current = await this.#retry(id);
                if (current.status !== 'connected') return current.status === 'unreachable' ? 'retry' : 'absent';
                if (!this.#machineNames.has(enrolledDaemonId(id, machineId))) {
                    const machines = await this.#request<unknown>({
                        connectionId: id,
                        method: 'GET',
                        path: '/v1/machines',
                    });
                    if (!machines.ok) return 'retry';
                    const isListed =
                        Array.isArray(machines.body) && machines.body.some(machine => record(machine).id === machineId);
                    if (!isListed) return 'absent';
                }
                const { status } = await this.#ensureWorkspace({ connectionId: id, machineId });
                return status === 'offline' ? 'retry' : 'found';
            })
        ).catch(() => ['retry']);
        return results.includes('found') || !results.includes('retry');
    }
    /** Opens the channel on which one device asks for signatures. It closes on anything it does not expect, and does not reconnect by itself. */
    async openSshRelay(daemonId: string, handlers: SshRelayHandlers, signal: AbortSignal): Promise<void> {
        const find = () => this.sshRelayTargets().find(target => target.daemonId === daemonId);
        const target = find();
        const workspace = this.#connectedWorkspaces.get(daemonId);
        if (!target || !workspace) throw new Error('This device does not offer the channel');
        const { connectionId } = workspace;
        const token = await this.#token(connectionId);
        if (signal.aborted || !token || find()?.connected !== target.connected)
            throw new Error('The connection to this device changed');
        if (!target.name) void this.#request({ connectionId, method: 'GET', path: '/v1/machines' });
        const base = this.#get(connectionId).url.replace(/^http/, 'ws');
        const url = `${base}/v1/machines/${encodeURIComponent(target.machineId)}/daemon/v1/${SSH_RELAY_REST}`;
        // The native socket takes the token out of the protocols and sends it, with the backend protocol, as a header.
        const Socket = this.#options.WebSocket ?? NativeWebSocket;
        const socket = new Socket(url, [SSH_RELAY_SUBPROTOCOL, terminalTokenProtocol(token)]);
        await new Promise<void>((resolve, reject) => {
            let state: 'connecting' | 'open' | 'closed' = 'connecting';
            const close = () => {
                if (state === 'closed') return;
                const wasOpen = state === 'open';
                state = 'closed';
                clearTimeout(timer);
                signal.removeEventListener('abort', close);
                target.connected.removeEventListener('abort', close);
                socket.close(1000);
                if (wasOpen) handlers.onClose();
                else reject(new Error('The device channel did not open'));
            };
            const timer = setTimeout(close, RELAY_HANDSHAKE_TIMEOUT_MS);
            signal.addEventListener('abort', close, { once: true });
            target.connected.addEventListener('abort', close, { once: true });
            socket.onerror = close;
            socket.onclose = close;
            socket.onopen = () => {
                if (state !== 'connecting') return;
                if (socket.protocol !== SSH_RELAY_SUBPROTOCOL) return close();
                state = 'open';
                clearTimeout(timer);
                handlers.onOpen({
                    send: message => {
                        if (state !== 'open') return;
                        if (socket.bufferedAmount > RELAY_MAX_BUFFERED_BYTES) return close();
                        socket.send(JSON.stringify(message));
                    },
                    close,
                });
                resolve();
            };
            socket.onmessage = ({ data }) => {
                if (state !== 'open') return;
                let message: SshRelayDeviceMessage;
                try {
                    if (typeof data !== 'string' || data.length > SSH_RELAY_MAX_FRAME_BYTES) return close();
                    message = sshRelayDeviceMessageSchema.parse(JSON.parse(data));
                } catch {
                    return close();
                }
                handlers.onMessage(message);
            };
        });
    }
    wakeSignInPoll(): void {
        this.#signIn?.wake?.();
    }
    onBeforeSignOut(listener: (connectionId: string, deletePush: () => void) => void): () => void {
        this.#beforeSignOutListeners.add(listener);
        return () => {
            this.#beforeSignOutListeners.delete(listener);
        };
    }
    async #startSignIn(input: BackendSignInInput): Promise<BackendConnection> {
        await this.#load();
        let transaction: SignInTransaction | undefined;
        const install = this.#starting
            .catch(() => undefined)
            .then(async () => {
                await this.#cancelSignIn();
                let current: BackendConnection;
                let connectionId: string | null;
                if ('connectionId' in input) {
                    current = this.#get(input.connectionId);
                    connectionId = current.id;
                } else {
                    if (input.ca) throw new Error('Install the server certificate authority in system settings');
                    const url = validateMobileBackendUrl(input.url);
                    if (!input.name.trim()) throw new Error('Enter a server name');
                    const existing = [...this.#connections.values()].find(item => item.url === url);
                    current =
                        existing ??
                        connection({ id: crypto.randomUUID(), name: input.name.trim(), url, backendId: null });
                    connectionId = existing?.id ?? null;
                }
                transaction = {
                    connection: current,
                    connectionId,
                    state: crypto.randomUUID() + crypto.randomUUID(),
                    pending: null,
                    cancelled: false,
                    finishing: false,
                    done: Promise.resolve(current),
                };
                this.#signIn = transaction;
                transaction.done = this.#runSignIn(transaction).finally(() => {
                    if (this.#signIn === transaction) {
                        this.#signIn = undefined;
                        this.#emitSignIn();
                    }
                });
                void transaction.done.catch(() => undefined);
            });
        this.#starting = install;
        await install;
        return transaction!.done;
    }
    async #cancelSignIn(): Promise<boolean> {
        const transaction = this.#signIn;
        if (!transaction) return false;
        if (!transaction.finishing) {
            transaction.cancelled = true;
            transaction.wake?.();
        }
        return transaction.done.then(
            () => false,
            error => error instanceof MobileSignInError && error.reason === 'cancelled'
        );
    }
    async #authCall(transaction: SignInTransaction, path: string, body: object): Promise<Response> {
        return this.#send(transaction.connection, path, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
        });
    }
    async #dropSignIn(transaction: SignInTransaction): Promise<void> {
        if (transaction.proof)
            await this.#authCall(transaction, '/auth/desktop/cancel', transaction.proof).catch(() => undefined);
    }
    async #runSignIn(transaction: SignInTransaction): Promise<BackendConnection> {
        const deadline = this.#now() + 5 * 60_000;
        try {
            const deviceName =
                this.#options.deviceName ??
                (Capacitor.getPlatform() === 'android'
                    ? 'Clowdy on Android'
                    : typeof navigator !== 'undefined' &&
                        (/iPad/.test(navigator.userAgent) ||
                            (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1))
                      ? 'Clowdy on iPad'
                      : 'Clowdy on iPhone');
            const started = await this.#authCall(transaction, '/auth/desktop/start', {
                state: transaction.state,
                deviceName,
            });
            if (!started.ok) throw new MobileSignInError('refused', 'The server refused sign in');
            const start = record(await started.json());
            if (
                typeof start.id !== 'string' ||
                !/^[A-Za-z0-9-]{8,128}$/.test(start.id) ||
                typeof start.pollSecret !== 'string' ||
                !TOKEN.test(start.pollSecret) ||
                start.state !== transaction.state ||
                typeof start.backendId !== 'string' ||
                !start.backendId ||
                typeof start.verificationCode !== 'string' ||
                !/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/.test(start.verificationCode)
            )
                throw new MobileSignInError('unsupported', 'This server does not offer browser sign in');
            transaction.proof = { id: start.id, pollSecret: start.pollSecret, state: transaction.state };
            if (transaction.cancelled) throw new MobileSignInError('cancelled', 'Sign in cancelled');
            if (transaction.connection.backendId && transaction.connection.backendId !== start.backendId)
                throw new MobileSignInError('mismatch', 'The server identity does not match this connection');
            const expiresAt = typeof start.expiresAt === 'number' ? Math.min(start.expiresAt, deadline) : deadline;
            transaction.pending = {
                connectionId: transaction.connectionId,
                url: transaction.connection.url,
                verificationCode: start.verificationCode,
                authorizeUrl: `${transaction.connection.url}/?desktop=${encodeURIComponent(start.id)}&state=${encodeURIComponent(transaction.state)}`,
                loopback: false,
                expiresAt,
            };
            this.#emitSignIn();
            for (;;) {
                if (transaction.cancelled) throw new MobileSignInError('cancelled', 'Sign in cancelled');
                if (this.#now() >= expiresAt) throw new MobileSignInError('expired', 'Sign in expired');
                await new Promise<void>(resolve => {
                    const timer = setTimeout(done, Math.min(2000, Math.max(0, expiresAt - this.#now())));
                    function done() {
                        clearTimeout(timer);
                        transaction.wake = undefined;
                        resolve();
                    }
                    transaction.wake = done;
                });
                if (transaction.cancelled) throw new MobileSignInError('cancelled', 'Sign in cancelled');
                if (this.#now() >= expiresAt) throw new MobileSignInError('expired', 'Sign in expired');
                let polled: Response;
                try {
                    polled = await this.#authCall(transaction, '/auth/desktop/poll', transaction.proof);
                } catch {
                    continue;
                }
                if (!polled.ok) {
                    if (polled.status >= 500) continue;
                    throw new MobileSignInError('refused', 'Sign in expired or was refused');
                }
                const answer = record(await polled.json());
                if (answer.status === 'complete') {
                    transaction.finishing = true;
                    const credential = record(answer.credential);
                    const principal = record(credential.principal);
                    const token = credential.token;
                    if (
                        answer.backendId !== start.backendId ||
                        answer.state !== transaction.state ||
                        typeof token !== 'string' ||
                        !TOKEN.test(token) ||
                        principal.kind !== 'client' ||
                        principal.backendId !== start.backendId ||
                        typeof principal.userId !== 'string' ||
                        !principal.userId ||
                        (typeof answer.expiresAt === 'number' && answer.expiresAt <= this.#now())
                    ) {
                        if (typeof token === 'string' && TOKEN.test(token))
                            await this.#send(
                                transaction.connection,
                                '/v1/session/revoke',
                                { method: 'POST' },
                                token
                            ).catch(() => undefined);
                        throw new MobileSignInError('mismatch', 'The server returned a credential for another sign in');
                    }
                    await this.#secrets.secretSet({ key: secretKey(transaction.connection.id), value: token });
                    if (typeof answer.expiresAt === 'number' && answer.expiresAt > 0)
                        this.#expiry.set(transaction.connection.id, answer.expiresAt);
                    else this.#expiry.delete(transaction.connection.id);
                    let next: BackendConnection = {
                        ...transaction.connection,
                        backendId: start.backendId,
                        user: { id: principal.userId, name: '' },
                        status: 'connected',
                        detail: undefined,
                    };
                    this.#mismatched.delete(next.id);
                    this.#connections.set(next.id, next);
                    await this.#persist();
                    // The credential is durable before profile hydration, so a lost connection cannot lose an approved grant.
                    let identityResponse: Response | undefined;
                    try {
                        identityResponse = await this.#send(next, '/v1/identity', { method: 'GET' }, token);
                    } catch {
                        // A transient profile lookup failure leaves the securely saved sign-in available for Retry.
                    }
                    if (identityResponse?.ok) {
                        const identity = (await identityResponse.json()) as BackendIdentity;
                        if (
                            identity.backendId !== next.backendId ||
                            identity.principal?.kind !== 'client' ||
                            identity.principal.backendId !== next.backendId ||
                            identity.principal.userId !== principal.userId ||
                            (identity.user &&
                                (identity.user.id !== principal.userId || typeof identity.user.name !== 'string'))
                        ) {
                            this.#mismatched.add(next.id);
                            this.#set({ ...next, user: null, status: 'unauthorized' });
                            throw new MobileSignInError('mismatch', 'The server returned another account identity');
                        }
                        next = { ...next, user: identity.user ?? next.user };
                    } else if (identityResponse?.status === 401 || identityResponse?.status === 403) {
                        this.#set({ ...next, user: null, status: 'unauthorized' });
                        throw new MobileSignInError('refused', 'The server refused the signed in credential');
                    }
                    this.#connections.set(next.id, next);
                    this.#emit();
                    await (this.#options.closeBrowser ?? (() => Browser.close()))().catch(() => undefined);
                    return next;
                }
                if (answer.status === 'cancelled') throw new MobileSignInError('cancelled', 'Sign in cancelled');
                if (answer.status !== 'pending')
                    throw new MobileSignInError('mismatch', 'The server returned an unknown sign in response');
            }
        } catch (error) {
            await this.#dropSignIn(transaction);
            if (transaction.cancelled && !transaction.finishing)
                throw new MobileSignInError('cancelled', 'Sign in cancelled');
            throw error;
        }
    }
}

export function createMobileBackendsBridge(options: MobileBackendsOptions = {}): MobileBackendsBridge {
    return new MobileBackendsBridge(options);
}

export const mobileBackends = createMobileBackendsBridge();
