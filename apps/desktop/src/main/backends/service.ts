import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import {
    BACKEND_PROTOCOL_VERSION,
    type BackendClientTrustStatus,
    type BackendIdentity,
    type BackendMachinePlatform,
    type BackendUser,
    type BackendWorkspaceOperation,
    BROWSER_TUNNEL_OPERATION,
    MAX_ATTACHMENT_BYTES,
    PROTOCOL_VERSION,
    REMOTE_BROWSER_CONTROL_OPERATION,
    ROUTES,
    SSH_RELAY_OPERATION,
} from '@clowdy/protocol';

import { CLOUD_BACKEND_CONNECTION_ID, CLOUD_BACKEND_NAME } from '../../shared/backends';
import { enrolledDaemonId, parseEnrolledDaemonId } from '../../shared/daemons';
import { type DaemonCall, daemonCaller } from '../localProcess';
import { CloudBrowserTunnelError, openCloudBrowserProxy } from '../remote/browserCloudProxy';
import { CloudBrowserControlClient, type CloudBrowserControlHandlers } from '../remote/browserControlCloud';
import { CloudSocketError } from '../remote/cloudSocket';
import { openCloudSshRelay } from '../remote/sshRelayCloud';
import { administrationAvailable } from './administration';
import { BACKEND_BUSY, type BackendLane, BackendPool, type BackendTarget } from './client';
import { newBackendConnectionId } from './ids';
import { InteractiveBackendPool } from './interactive';
import { BACKEND_TOKEN, type BackendSecrets } from './secrets';
import { DesktopSignIn, isCancelled, revokeOwnCredential, type SignedIn } from './signIn';
import { BackendTunnels, checkBackendSsh } from './ssh';
import { type ConnectionStore, type StoredConnection } from './store';
import { WorkspaceConnection, type WorkspaceConnectionOptions, type WorkspaceSelection } from './workspaceConnection';

import type {
    BackendBinaryResponse,
    BackendConnection,
    BackendConnectionStatus,
    BackendMethod,
    BackendRemoteInput,
    BackendRequest,
    BackendResponse,
    BackendSignInInput,
    BackendSignInPending,
    BackendSsh,
    BackendsBridge,
    BackendWorkspaceBinding,
    BackendWorkspaceStatus,
} from '../../shared/backends';
import type { BrowserCarrier, BrowserProxy, DaemonAddress } from '../remote/connection';
import type { RemoteBrowserRoute } from '../remote/service';
import type { CloudSshRelay, CloudSshRelayHandlers } from '../remote/sshRelayCloud';
import type { BackendCall } from './client';

export const BACKEND_METHODS: readonly BackendMethod[] = ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'];
const MAX_PATH = 2048;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_IMPORT_BODY_BYTES = 32 * 1024 * 1024;
const IMPORT_TIMEOUT_MS = 60_000;
const MAX_CA = 64 * 1024;
const REVOCATION_PENDING_DETAIL = 'This computer is disconnected here but still enrolled on the backend';
const SIGNED_OUT_DETAIL = 'Sign in to use this backend';

export class BackendInputError extends Error {}

/** Routes that are not a member's: pairing redeems a code without a credential, and the worker socket is the machines'. */
const REFUSED_PATHS = new Set([
    '/v1/pair',
    '/v1/worker/connect',
    '/v1/client-trust/physical-requests',
    '/v1/client-trust/physical-code',
    '/v1/client-trust/physical-confirm-desktop',
]);

/**
 * The path of a request the page asks main to forward: `/v1/…` with an optional query, on the backend the connection names.
 * It must not climb (`..`), double a slash, carry an escaped slash or dot, or name the routes that are not a member's.
 */
export function checkBackendPath(value: unknown): string {
    if (typeof value !== 'string' || value.length === 0 || value.length > MAX_PATH) {
        throw new BackendInputError('The request path is not valid');
    }

    // Printable ASCII only, and none of the characters that change where a request goes.
    if (!/^\/v1\/[\x21-\x7e]*$/.test(value) || value.includes('#') || value.includes('\\')) {
        throw new BackendInputError('The request path is not valid');
    }

    const [pathname] = value.split('?') as [string];

    if (
        pathname.includes('//') ||
        /%(2e|2f|5c|00)/i.test(pathname) ||
        pathname.split('/').some(segment => segment === '.' || segment === '..')
    ) {
        throw new BackendInputError('The request path is not valid');
    }

    if (REFUSED_PATHS.has(pathname.replace(/\/+$/, '').toLowerCase())) {
        throw new BackendInputError('That route is not a member route');
    }

    return value;
}

const isLoopbackHost = (host: string) => host === 'localhost' || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host);

/** The origin of a backend the person typed: https, or http on this computer only; no credentials, path, query or fragment. */
export function checkBackendUrl(value: unknown): string {
    if (typeof value !== 'string' || value.length > 2048) throw new BackendInputError('Enter the backend address');

    let url: URL;

    try {
        url = new URL(value.trim());
    } catch {
        throw new BackendInputError('Enter the backend address');
    }

    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname))) {
        throw new BackendInputError('Use an https address; http works only for this computer');
    }

    if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
        throw new BackendInputError('Enter only the address, such as https://backend.example:8443');
    }

    return url.origin;
}

/** The PEM of a certificate authority to pin, or null for none. */
function checkCa(value: unknown): string | null {
    if (value === undefined || value === null) return null;

    const pem = typeof value === 'string' ? value.trim() : '';

    if (
        typeof value !== 'string' ||
        pem.length > MAX_CA ||
        (pem !== '' && !pem.includes('-----BEGIN CERTIFICATE-----'))
    ) {
        throw new BackendInputError('The certificate authority is not a PEM certificate');
    }

    return pem || null;
}

function checkName(value: unknown): string {
    const name = typeof value === 'string' ? value.trim() : '';

    if (name.length < 1 || name.length > 80) throw new BackendInputError('Name the backend with 1 to 80 characters');

    return name;
}

const MAX_DEVICE_NAME = 80;

const cleanDeviceName = (name: string | undefined): string | undefined =>
    name
        ?.trim()
        .replace(/\.(local|lan|home)$/i, '')
        .slice(0, MAX_DEVICE_NAME)
        .trim() || undefined;

const devicePlatform = (): BackendMachinePlatform =>
    process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'darwin' : 'linux';

interface Entry {
    status: BackendConnectionStatus;
    detail?: string;
    backendId: string | null;
    user: BackendUser | null;
}

export interface CloudBackendConfig {
    name?: string;
    url: string;
    ca?: string | null;
}

export interface BackendServiceDeps {
    cache?: { read(key: string): Promise<string | null>; write(key: string, value: string | null): Promise<void> };
    tunnels?: BackendTunnels;
    store: ConnectionStore;
    secrets: BackendSecrets;
    /** Optional built-in cloud backend preset (always shown, non-removable). */
    cloud?: CloudBackendConfig;
    /** This computer's daemon API (its worker memberships), or undefined while no daemon runs. Used to leave a backend. */
    daemon?: () => Promise<DaemonCall | undefined>;
    /** This computer's friendly name for Active sessions. The host name is used when it is absent or unknown. */
    deviceName?: () => Promise<string | undefined>;
    /** Every request to a backend; by default the service's own `BackendPool`. */
    call?: (target: BackendTarget, call: BackendCall) => Promise<BackendResponse>;
    /** The kept-alive connections of saved backends; one of its own by default. */
    pool?: BackendPool;
    /** Opens a backend's sign-in page in the system browser. */
    openBrowser?: (url: string) => Promise<void>;
    /** Pauses between sign-in polls; tests make it immediate. */
    wait?: (ms: number, signal: AbortSignal) => Promise<void>;
    /** Delay before rechecking an unreachable non-SSH backend (default 60s). */
    reconnectIntervalMs?: number;
    /** Interval between bounded `/v1/identity` rechecks for an already-connected workspace (default 60s). */
    workspaceIdentityRecheckMs?: number;
    /** Persists discovered remote backend machine IDs for connected SSH hosts. */
    onSshRemoteMachineIds?: (environmentId: string, bindings: Record<string, string>) => Promise<void> | void;
    /** The SSH connection saved for an enrolled machine (`RemoteService.browserRoute`). Without it only eligible Cloud routes can browse. */
    sshBrowserRoute?: (device: { backendId: string; machineId: string }) => RemoteBrowserRoute;
    /** Enables native browsing over the advertised Cloud browser tunnel (defaults to `process.platform === 'darwin'`). */
    cloudBrowserEnabled?: boolean;
    /** Opens the authenticated Cloud browser proxy for one enrolled device (defaults to `openCloudBrowserProxy`). */
    openCloudBrowserProxy?: typeof openCloudBrowserProxy;
    /** Opt-in flag enabling the authenticated Cloud remote Desktop browser controller transport (defaults to `false`). */
    remoteBrowserControlEnabled?: boolean;
    /** Opens the authenticated Cloud browser controller WebSocket for one enrolled device (defaults to `CloudBrowserControlClient.connect`). */
    openCloudBrowserControl?: typeof CloudBrowserControlClient.connect;
    /** Lets this desktop lend its SSH keys to enrolled devices (defaults to `false`). */
    sshRelayEnabled?: boolean;
    /** Opens the SSH key channel to one enrolled device (defaults to `openCloudSshRelay`). */
    openCloudSshRelay?: typeof openCloudSshRelay;
    log?: (message: string) => void;
}

/** One enrolled device, connected on a verified saved account, that offers a channel the desktop opens to it. */
export interface DeviceChannelTarget {
    readonly daemonId: string;
    readonly deviceKey: string;
    readonly connected: AbortSignal;
}

/** An active authenticated Cloud browser controller socket tied to one verified workspace connection generation. */
export interface RemoteBrowserControlHandle {
    readonly client: CloudBrowserControlClient;
    readonly deviceKey: string;
    readonly connected: AbortSignal;
}

export type BrowserRouteState = RemoteBrowserRoute['state'];

/** Why a device has no browser route: `unavailable` may recover, `unsupported` has none for this device and account. */
export class BrowserRouteError extends Error {
    constructor(
        readonly reason: Exclude<BrowserRouteState, 'available'>,
        message: string
    ) {
        super(message);
    }
}

/** A browser proxy on one verified SSH or Cloud route of a device. Main only: it holds the proxy's credentials. */
export interface DeviceBrowserRoute {
    /** Opaque and stable for the account and device, across reconnects and SSH aliases. */
    deviceKey: string;
    /** `signal` aborts with the route. The port stays reserved until `close`, which the caller owes once its views are gone. */
    proxy: BrowserProxy;
}

function browserDeviceKey({ backendId, userId, machineId }: WorkspaceSelection): string {
    return createHash('sha256')
        .update(JSON.stringify([backendId, userId, machineId]))
        .digest('hex');
}

interface BrowserBinding {
    environmentId: string;
    backendId: string;
    machineId: string;
    abort: AbortController;
}

interface SshDaemonEntry {
    environmentId: string;
    name: string;
    address: DaemonAddress;
    daemon: DaemonCall;
    remoteMachineIds: Record<string, string>;
}

/** Longest a credential change waits for a workspace's backend session to close. */
const WORKSPACE_STOP_WAIT_MS = 3000;
const RECONNECT_INTERVAL_MS = 60_000;
const WORKSPACE_IDENTITY_RECHECK_MS = 60_000;
const OTHER_ENROLLMENT = 'The SSH connection leads to a device with another enrollment';
const BROWSER_BINDING_TIMEOUT_MS = 4000;
const BROWSER_BINDING_MAX_BYTES = 128 * 1024;

interface SignInAttempt {
    flow: DesktopSignIn<BackendConnection>;
    /** The connection it signs in again, if any. */
    connectionId?: string;
}

/** Main-only lifecycle handle. It isolates adapters, but grants no additional workspace authority or scope. */
export interface WorkspaceContext {
    open(
        selection: WorkspaceSelection,
        status?: WorkspaceConnectionOptions['status'],
        requiredOperations?: readonly string[]
    ): Promise<WorkspaceConnection>;
    stop(): Promise<void>;
}

/**
 * The cloud and self-hosted backends this app is connected to. It owns every credential;
 * the page names a connection by its id and main adds the bearer (`request`). A status follows what the last request found.
 */
export class BackendService implements BackendsBridge {
    readonly #tunnels?: BackendTunnels;
    readonly #blocked = new Set<string>();
    readonly #workspaces = new Map<string | symbol, WorkspaceConnection>();
    readonly #workspaceOwners = new Map<string | symbol, string>();
    readonly #workspaceVersions = new Map<string | symbol, object>();
    readonly #workspaceEpochs = new Map<string, number>();
    readonly #workspaceStops = new Map<string, Set<Promise<void>>>();
    readonly #contextStops = new Map<string | symbol, Set<Promise<void>>>();
    readonly #workspaceMutations = new Map<string, number>();
    readonly #workspaceStatusListeners = new Set<
        (event: { daemonId: string; status: BackendWorkspaceStatus }) => void
    >();
    readonly #ensuringWorkspaces = new Map<string, Promise<BackendWorkspaceBinding>>();
    readonly #store: ConnectionStore;
    readonly #secrets: BackendSecrets;
    readonly #cloud?: { name: string; url: string; ca: string | null };
    readonly #cache?: BackendServiceDeps['cache'];
    readonly #call: NonNullable<BackendServiceDeps['call']>;
    readonly #pool: BackendPool;
    readonly #daemon: NonNullable<BackendServiceDeps['daemon']>;
    readonly #readDeviceName: NonNullable<BackendServiceDeps['deviceName']>;
    /** What each connection's session was last told about this computer, by credential, so it is sent once. */
    readonly #sessionDevices = new Map<string, string>();
    readonly #log: (message: string) => void;
    readonly #listeners = new Set<(connections: BackendConnection[]) => void>();
    readonly #entries = new Map<string, Entry>();
    readonly #tokens = new Map<string, string>();
    readonly #checks = new Map<string, { seq: number; promise: Promise<void> }>();
    #checkSeq = 0;
    readonly #retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
    readonly #openBrowser: NonNullable<BackendServiceDeps['openBrowser']>;
    readonly #wait: BackendServiceDeps['wait'];
    readonly #reconnectIntervalMs: number;
    readonly #workspaceIdentityRecheckMs: number;
    readonly #onSshRemoteMachineIds?: BackendServiceDeps['onSshRemoteMachineIds'];
    readonly #sshBrowserRoute?: BackendServiceDeps['sshBrowserRoute'];
    readonly #cloudBrowserEnabled: boolean;
    readonly #openCloudBrowserProxy: typeof openCloudBrowserProxy;
    readonly #remoteBrowserControlEnabled: boolean;
    readonly #openCloudBrowserControl: typeof CloudBrowserControlClient.connect;
    readonly #sshRelayEnabled: boolean;
    readonly #openCloudSshRelay: typeof openCloudSshRelay;
    /** Enrolled devices (`connectionId\0backendId\0userId\0machineId`) observed advertising `browser-tunnel` on their saved account. */
    readonly #cloudBrowserAdvertised = new Set<string>();
    /** Browser routes being opened or in use, by the machine binding they rely on. */
    readonly #browserBindings = new Set<BrowserBinding>();
    readonly #sshDaemons = new Map<string, SshDaemonEntry>();
    readonly #sshPairings = new Map<string, Promise<void>>();
    #signIn: SignInAttempt | undefined;
    /** What the page may show of the waiting sign-in: its code, never its poll secret or state. */
    #pending: BackendSignInPending | null = null;
    readonly #signInListeners = new Set<(pending: BackendSignInPending | null) => void>();
    /** Saving a signed-in credential and signing out run one at a time. */
    #closed = false;
    #remoteWorkspaceRevision = 0;
    #remoteWorkspacesPaused = false;
    #revision = 0;
    readonly #abort = new AbortController();
    #credentialQueue: Promise<unknown> = Promise.resolve();
    readonly #shared = new Set<Promise<void>>();
    constructor({
        store,
        tunnels,
        secrets,
        cache,
        cloud,
        daemon = async () => undefined,
        deviceName = async () => undefined,
        pool = new InteractiveBackendPool(),
        call = (target, request) => pool.call(target, request),
        openBrowser = () => Promise.reject(new Error("Couldn't open the browser")),
        wait,
        reconnectIntervalMs = RECONNECT_INTERVAL_MS,
        workspaceIdentityRecheckMs = WORKSPACE_IDENTITY_RECHECK_MS,
        onSshRemoteMachineIds,
        sshBrowserRoute,
        cloudBrowserEnabled = process.platform === 'darwin',
        openCloudBrowserProxy: openCloudProxy = openCloudBrowserProxy,
        remoteBrowserControlEnabled = false,
        openCloudBrowserControl: openCloudControl = CloudBrowserControlClient.connect,
        sshRelayEnabled = false,
        openCloudSshRelay: openSshRelay = openCloudSshRelay,
        log = () => undefined,
    }: BackendServiceDeps) {
        this.#tunnels = tunnels;
        this.#store = store;
        this.#secrets = secrets;
        this.#cloud = cloud
            ? {
                  name: checkName(cloud.name ?? CLOUD_BACKEND_NAME),
                  url: checkBackendUrl(cloud.url),
                  ca: checkCa(cloud.ca),
              }
            : undefined;
        this.#cache = cache;
        this.#pool = pool;
        this.#call = (target, request) => {
            if (this.#closed) return Promise.reject(new BackendInputError('Backend connections are shutting down'));
            return call(
                {
                    ...target,
                    signal: target.signal ? AbortSignal.any([target.signal, this.#abort.signal]) : this.#abort.signal,
                },
                request
            );
        };
        this.#daemon = daemon;
        this.#readDeviceName = deviceName;
        this.#openBrowser = openBrowser;
        this.#wait = wait;
        this.#reconnectIntervalMs = reconnectIntervalMs;
        this.#workspaceIdentityRecheckMs = workspaceIdentityRecheckMs;
        this.#onSshRemoteMachineIds = onSshRemoteMachineIds;
        this.#sshBrowserRoute = sshBrowserRoute;
        this.#cloudBrowserEnabled = cloudBrowserEnabled;
        this.#openCloudBrowserProxy = openCloudProxy;
        this.#remoteBrowserControlEnabled = remoteBrowserControlEnabled === true;
        this.#openCloudBrowserControl = openCloudControl;
        this.#sshRelayEnabled = sshRelayEnabled === true;
        this.#openCloudSshRelay = openSshRelay;
        this.#log = log;
    }

    readCache(key: string): Promise<string | null> {
        if (!this.#cache) throw new BackendInputError('Cache storage is unavailable');
        return this.#cache.read(key);
    }

    writeCache(key: string, value: string | null): Promise<void> {
        if (!this.#cache) throw new BackendInputError('Cache storage is unavailable');
        return this.#cache.write(key, value);
    }

    /** Registers a live SSH tunnel target and enrolls it into the active remote backend when signed in. */
    async enrollSshDaemon(options: {
        environmentId: string;
        name: string;
        address: DaemonAddress;
        daemon?: DaemonCall;
        remoteMachineIds?: Record<string, string>;
    }): Promise<Record<string, string>> {
        if (this.#closed) return { ...options.remoteMachineIds };
        const existing = this.#sshDaemons.get(options.environmentId);
        const daemon =
            options.daemon ??
            daemonCaller({
                port: Number(new URL(options.address.url).port),
                token: options.address.token,
                protocol: PROTOCOL_VERSION,
            });
        const entry: SshDaemonEntry = {
            environmentId: options.environmentId,
            name: options.name,
            address: { ...options.address },
            daemon,
            // A reconnect brings the bindings saved when its connection was made; what was paired since is newer.
            remoteMachineIds: { ...options.remoteMachineIds, ...existing?.remoteMachineIds },
        };
        this.#sshDaemons.set(options.environmentId, entry);
        this.#refreshMatchingWorkspaces(entry);
        const remoteId = this.activeRemoteConnectionId();
        if (remoteId) {
            await this.#pairSshWithRemote(entry, remoteId).catch(error => {
                const detail = error instanceof Error ? error.message : String(error);
                this.#log(`Enrolling SSH machine ${entry.name} into remote backend failed: ${detail}`);
            });
        }
        return { ...entry.remoteMachineIds };
    }

    updateSshDaemonAddress(environmentId: string, address: DaemonAddress): void {
        const entry = this.#sshDaemons.get(environmentId);
        if (!entry) return;
        entry.address = { ...address };
        entry.daemon = daemonCaller({
            port: Number(new URL(address.url).port),
            token: address.token,
            protocol: PROTOCOL_VERSION,
        });
        this.#refreshMatchingWorkspaces(entry);
    }

    unregisterSshDaemon(environmentId: string): void {
        const entry = this.#sshDaemons.get(environmentId);
        if (!entry) return;
        this.#sshDaemons.delete(environmentId);
        this.#refreshMatchingWorkspaces(entry);
    }

    /** Currently connected primary remote backend (custom self-hosted first, else Clowdy Cloud). */
    activeRemoteConnectionId(): string | undefined {
        const custom = this.#store
            .list()
            .filter(stored => stored.id !== CLOUD_BACKEND_CONNECTION_ID && !stored.ssh)
            .find(stored => this.#entry(stored.id).status === 'connected');
        if (custom) return custom.id;
        if (this.#cloudStored() && this.#entry(CLOUD_BACKEND_CONNECTION_ID).status === 'connected') {
            return CLOUD_BACKEND_CONNECTION_ID;
        }
        return undefined;
    }

    #stored(connectionId: string): StoredConnection | undefined {
        return connectionId === CLOUD_BACKEND_CONNECTION_ID ? this.#cloudStored() : this.#store.get(connectionId);
    }

    /** Whether `selection` still names the backend and account saved for its connection. */
    #isSavedAccount({ connectionId, backendId, userId }: Readonly<WorkspaceSelection>): boolean {
        const stored = this.#stored(connectionId);
        return (
            stored !== undefined &&
            !stored.identityRejected &&
            !this.#blocked.has(connectionId) &&
            stored.backendId === backendId &&
            stored.userId === userId
        );
    }

    #directTargetFor(selection: Readonly<WorkspaceSelection>): DaemonAddress | undefined {
        // Direct SSH only resolves for this desktop user's own SSH-enrolled machines (never shared non-owner spaces).
        if (!this.#isSavedAccount(selection)) return undefined;
        for (const entry of this.#sshDaemons.values()) {
            if (entry.remoteMachineIds[selection.backendId] === selection.machineId) return entry.address;
        }
        return undefined;
    }

    #refreshMatchingWorkspaces({ remoteMachineIds }: Pick<SshDaemonEntry, 'remoteMachineIds'>): void {
        for (const [key, workspace] of this.#workspaces) {
            if (typeof key !== 'string' || !parseEnrolledDaemonId(key)) continue;
            const backendId = workspace.selection.backendId;
            const machineId = workspace.selection.machineId;
            if (remoteMachineIds[backendId] === machineId) {
                workspace.refreshDirect();
            }
        }
    }

    #pairSshWithRemote(entry: SshDaemonEntry, remoteId: string): Promise<void> {
        const key = `${entry.environmentId}\0${remoteId}`;
        const previous = this.#sshPairings.get(key) ?? Promise.resolve();
        const current = previous
            .catch(() => undefined)
            .then(() => {
                if (this.#closed || this.#sshDaemons.get(entry.environmentId) !== entry) return;
                return this.#runPairSshWithRemote(entry, remoteId);
            });
        const tracked = current.finally(() => {
            if (this.#sshPairings.get(key) === tracked) this.#sshPairings.delete(key);
        });
        this.#sshPairings.set(key, tracked);
        return tracked;
    }

    async #runPairSshWithRemote(entry: SshDaemonEntry, remoteId: string): Promise<void> {
        const resolved = await this.#target(remoteId);
        if ('failure' in resolved) return;
        const stored = this.#stored(remoteId);
        const backendId = this.#entry(remoteId).backendId ?? stored?.backendId;
        if (!backendId || stored?.ssh) return;

        const state = await entry.daemon('GET', '/v1/backend-worker').catch(() => undefined);
        const memberships = (
            state?.body as { memberships?: { backendId?: string; url?: string; machineId?: string }[] } | null
        )?.memberships;
        if (!state || state.status !== 200 || !Array.isArray(memberships)) return;

        let machineId = memberships.find(
            m => m.backendId === backendId && m.url === resolved.target.url && typeof m.machineId === 'string'
        )?.machineId;
        let newlyPaired = false;

        if (!machineId) {
            const made = await this.#call(resolved.target, {
                method: 'POST',
                path: '/v1/pairings',
                body: {},
                lane: 'control',
            });
            const code = made.ok ? (made.body as { code?: unknown } | null)?.code : undefined;
            if (typeof code !== 'string') return;
            const paired = await entry.daemon('POST', '/v1/backend-worker/pair', {
                url: resolved.target.url,
                code,
                name: entry.name,
                remoteAccess: true,
                ...(resolved.target.ca && { ca: resolved.target.ca }),
            });
            if (paired.status !== 200) return;
            const id = (paired.body as { machine?: { id?: unknown } } | null)?.machine?.id;
            if (typeof id !== 'string') return;
            machineId = id;
            newlyPaired = true;
        }

        if (newlyPaired) {
            const view = await this.#call(resolved.target, {
                method: 'GET',
                path: `/v1/machines/${encodeURIComponent(machineId)}`,
                timeoutMs: 8000,
                lane: 'background',
            }).catch(() => undefined);
            const controllerRequired = view?.ok
                ? (view.body as { controllerRequired?: unknown } | null)?.controllerRequired
                : undefined;
            if (controllerRequired === false) {
                await this.#call(resolved.target, {
                    method: 'PATCH',
                    path: `/v1/machines/${encodeURIComponent(machineId)}`,
                    body: { controllerRequired: true },
                    timeoutMs: 8000,
                    lane: 'control',
                }).catch(() => undefined);
            }
        }

        if (resolved.target.token) {
            await entry
                .daemon('POST', ROUTES.backendWorkerClientTrustConfirmDesktop(backendId), {
                    backendUrl: resolved.target.url,
                    backendCa: resolved.target.ca ?? null,
                    machineId,
                    desktopToken: resolved.target.token,
                })
                .catch(() => undefined);
        }

        if (this.#sshDaemons.get(entry.environmentId) !== entry) return;
        const previous = entry.remoteMachineIds[backendId];
        const changed = previous !== machineId;
        entry.remoteMachineIds[backendId] = machineId;
        if (changed && previous) {
            // The device was enrolled anew while its SSH connection lives on: what relied on the old machine ends now.
            for (const binding of this.#browserBindings) {
                if (
                    binding.environmentId === entry.environmentId &&
                    binding.backendId === backendId &&
                    binding.machineId === previous
                )
                    binding.abort.abort(new BrowserRouteError('unsupported', OTHER_ENROLLMENT));
            }
            this.#refreshMatchingWorkspaces({ remoteMachineIds: { [backendId]: previous } });
        }
        if (changed) await this.#onSshRemoteMachineIds?.(entry.environmentId, { ...entry.remoteMachineIds });
        this.#refreshMatchingWorkspaces(entry);
    }

    async #syncOnConnected(connectionId: string): Promise<void> {
        if (this.#closed) return;
        void this.#syncSessionDevice(connectionId);
        const activeRemoteId = this.activeRemoteConnectionId();
        if (activeRemoteId === connectionId) {
            await Promise.allSettled(
                [...this.#sshDaemons.values()].map(entry => this.#pairSshWithRemote(entry, connectionId))
            );
        }
    }

    async #deviceName(): Promise<string | undefined> {
        const known = await this.#readDeviceName().catch(() => undefined);

        return cleanDeviceName(known) ?? cleanDeviceName(hostname());
    }

    /**
     * Tells the backend which computer this sign-in is on, so that Active sessions names it and removing the machine signs the
     * app out. Best effort: a backend without the route is not asked again, any other failure is with the next check.
     */
    async #syncSessionDevice(id: string): Promise<void> {
        try {
            const stored = this.#stored(id);
            if (!stored) return;

            const [deviceName, membership] = await Promise.all([
                this.#deviceName(),
                this.#membership(stored).catch(() => undefined),
            ]);
            if (this.#closed || this.#entry(id).status !== 'connected') return;

            const token = this.#tokens.get(id);
            if (!token) return;

            const body = {
                ...(deviceName && { deviceName }),
                platform: devicePlatform(),
                ...(membership && { machineId: membership.machineId }),
            };
            const key = JSON.stringify([token, stored.url, body]);
            if (this.#sessionDevices.get(id) === key) return;

            this.#sessionDevices.set(id, key);
            const resolved = await this.#target(id);
            const response =
                'failure' in resolved || resolved.target.token !== token
                    ? undefined
                    : await this.#call(resolved.target, {
                          method: 'PUT',
                          path: '/v1/session/device',
                          body,
                          timeoutMs: 8000,
                      }).catch(() => undefined);
            const settled = response?.ok || response?.status === 404 || response?.status === 405;

            if (!settled && this.#sessionDevices.get(id) === key) this.#sessionDevices.delete(id);
        } catch {
            // The connection changed or went away meanwhile.
        }
    }

    start(): Promise<void> {
        return this.#concurrent(() => this.#start());
    }

    #start(): Promise<void> {
        const remotes = this.#store
            .list()
            .filter(c => c.id !== CLOUD_BACKEND_CONNECTION_ID || this.#cloudStored()?.id === c.id)
            .map(c => this.#check(c.id));

        return Promise.all(remotes).then(() => undefined);
    }

    dispose(): void {
        this.#closed = true;
        this.#cloudBrowserAdvertised.clear();
        for (const timer of this.#retryTimers.values()) clearTimeout(timer);
        this.#retryTimers.clear();
        for (const id of new Set(this.#workspaceOwners.values())) void this.stopWorkspace(id);
        this.#revision++;
        this.#abort.abort();
        void this.#signIn?.flow.cancel();
        this.#tunnels?.dispose();
        this.#pool.dispose();
    }

    async selectWorkspace(connectionId: string, machineId: string, signal?: AbortSignal): Promise<WorkspaceSelection> {
        return (await this.#selectMachine(connectionId, machineId, signal)).selection;
    }

    /** A machine of this account's own, with the name its backend has for it. */
    async #selectMachine(
        connectionId: string,
        machineId: string,
        signal?: AbortSignal
    ): Promise<{ selection: WorkspaceSelection; name?: string }> {
        if (!/^[A-Za-z0-9_-]{1,200}$/.test(connectionId) || !/^[A-Za-z0-9_-]{1,200}$/.test(machineId))
            throw new BackendInputError('Invalid machine selection');
        return this.#concurrent(async () => {
            const resolved = await this.#target(connectionId);
            if ('failure' in resolved) {
                if (resolved.failure.status === 0 || resolved.failure.status >= 500 || resolved.failure.status === 429)
                    throw new BackendCheckError('unreachable', 'The workspace backend is unavailable');
                throw new BackendInputError('Workspace access is unavailable');
            }
            const signals = [resolved.target.signal, signal].filter(value => value !== undefined);
            const target = { ...resolved.target, signal: AbortSignal.any(signals) };
            const identity = await this.#identity(target, 'control');
            const entry = this.#remote(connectionId);
            const userId = entry.userId;
            if (
                identity.backendId !== entry.backendId ||
                identity.principal.kind !== 'client' ||
                identity.principal.userId !== userId
            )
                throw new BackendInputError('Backend or account identity changed');
            const response = await this.#call(target, { method: 'GET', path: `/v1/machines/${machineId}` });
            if (!response.ok && (response.status === 0 || response.status >= 500 || response.status === 429))
                throw new BackendCheckError('unreachable', 'The machine directory is unavailable');
            const machine = response.ok
                ? (response.body as {
                      id?: unknown;
                      backendId?: unknown;
                      ownerUserId?: unknown;
                      name?: unknown;
                      workspace?: { access?: unknown };
                  })
                : undefined;
            if (
                !machine ||
                machine.id !== machineId ||
                (machine.workspace?.access !== 'owner' && machine.workspace?.access !== 'member')
            )
                throw new BackendInputError('Workspace access is unavailable');
            const selected = {
                connectionId,
                machineId,
                backendId: identity.backendId,
                userId: identity.principal.userId,
            };
            this.#assertWorkspace(selected, this.#workspaceEpochs.get(connectionId));
            return { selection: selected, ...(typeof machine.name === 'string' && { name: machine.name }) };
        });
    }

    /** Each main-owned consumer keeps its own handle; no caller-supplied scope or destination is accepted. */
    createWorkspaceContext(): WorkspaceContext {
        this.#assertOpen();
        const key = Symbol('workspace context');
        return Object.freeze({
            open: (selection, status, requiredOperations) =>
                this.#openWorkspace(key, selection, status, requiredOperations),
            stop: () => this.#stopWorkspaceContext(key),
        } satisfies WorkspaceContext);
    }

    /** Returns the active loopback proxy address of an open enrolled daemon, or `undefined` if closed or revoked. */
    workspaceAddress(daemonId: string): { url: string; token: string } | undefined {
        if (!parseEnrolledDaemonId(daemonId)) return undefined;
        const connection = this.#workspaces.get(daemonId);
        if (!connection || connection.status === 'revoked') return undefined;
        return connection.address;
    }

    #cloudBrowserKey(selection: Readonly<WorkspaceSelection>): string {
        return `${selection.connectionId}\0${selection.backendId}\0${selection.userId}\0${selection.machineId}`;
    }

    #clearCloudBrowserForConnection(connectionId: string): void {
        const prefix = `${connectionId}\0`;
        for (const key of this.#cloudBrowserAdvertised) {
            if (key.startsWith(prefix)) this.#cloudBrowserAdvertised.delete(key);
        }
    }

    /**
     * Whether an enrolled device may have a browser route now, from what main already knows. `unsupported` says nothing about
     * other routes: a caller that takes another one is held to that route's own checks. Opening verifies the device.
     */
    browserRouteState(daemonId: string): BrowserRouteState {
        return this.#browserRoute(daemonId).state;
    }

    /** Compares a retired tab's owner to the current selection without reopening a route. */
    browserDeviceKey(daemonId: string): string | undefined {
        const binding = this.#browserSelection(daemonId);
        return binding && browserDeviceKey(binding.selection);
    }

    /**
     * Enrolled workspaces currently connected on a verified saved account whose worker advertises
     * `remote-browser-control`. Always empty while `remoteBrowserControlEnabled` is off.
     */
    remoteBrowserControlTargets(): readonly DeviceChannelTarget[] {
        return this.#remoteBrowserControlEnabled ? this.#channelTargets(REMOTE_BROWSER_CONTROL_OPERATION) : [];
    }

    /**
     * Opens one authenticated Cloud remote Desktop browser controller socket bound to the current verified
     * saved Desktop account and workspace connection generation. Credentials stay in main.
     */
    async openRemoteBrowserControl(
        daemonId: string,
        handlers: CloudBrowserControlHandlers,
        signal: AbortSignal
    ): Promise<RemoteBrowserControlHandle> {
        const { channel, deviceKey, connected } = await this.#openChannel(
            {
                daemonId,
                operation: REMOTE_BROWSER_CONTROL_OPERATION,
                enabled: this.#remoteBrowserControlEnabled,
                connect: (target, lifetime) => this.#openCloudBrowserControl({ ...target, handlers }, lifetime),
            },
            signal
        );
        return { client: channel, deviceKey, connected };
    }

    /** Connected devices whose programs can use SSH keys of a desktop. */
    sshRelayTargets(): readonly DeviceChannelTarget[] {
        return this.#sshRelayEnabled ? this.#channelTargets(SSH_RELAY_OPERATION) : [];
    }

    /** Opens the channel on which one device asks for signatures. It ends with `signal`, the connection to the device, or the account. */
    async openSshRelay(
        daemonId: string,
        handlers: CloudSshRelayHandlers,
        signal: AbortSignal
    ): Promise<{ relay: CloudSshRelay; name?: string }> {
        const { channel, name } = await this.#openChannel(
            {
                daemonId,
                operation: SSH_RELAY_OPERATION,
                enabled: this.#sshRelayEnabled,
                connect: (target, lifetime) => this.#openCloudSshRelay({ ...target, handlers }, lifetime),
            },
            signal
        );
        return { relay: channel, name };
    }

    #channelTargets(operation: BackendWorkspaceOperation): readonly DeviceChannelTarget[] {
        if (this.#closed) return [];
        const targets: DeviceChannelTarget[] = [];
        for (const [key, workspace] of this.#workspaces) {
            if (typeof key !== 'string' || !parseEnrolledDaemonId(key)) continue;
            const binding = this.#browserSelection(key);
            if (!binding || binding.workspace !== workspace) continue;
            const connected = workspace.connectedSignal;
            if (
                workspace.status === 'connected' &&
                connected &&
                !connected.aborted &&
                workspace.capabilities !== undefined &&
                workspace.operations.includes(operation)
            ) {
                targets.push({ daemonId: key, deviceKey: browserDeviceKey(binding.selection), connected });
            }
        }
        return targets;
    }

    /** Opens a socket the desktop answers on, for the account and connection the device has now. `unsupported` means that another try would be refused as well. */
    async #openChannel<T extends { close(reason?: string): void }>(
        {
            daemonId,
            operation,
            enabled,
            connect,
        }: {
            daemonId: string;
            operation: BackendWorkspaceOperation;
            enabled: boolean;
            connect: (
                target: { url: string; token: string; machineId: string; ca?: string | null },
                lifetime: AbortSignal
            ) => Promise<T>;
        },
        signal: AbortSignal
    ): Promise<{ channel: T; deviceKey: string; connected: AbortSignal; name?: string }> {
        signal.throwIfAborted();
        if (!enabled || this.#closed) {
            throw new BrowserRouteError('unsupported', 'The device channel is not enabled');
        }
        const binding = this.#browserSelection(daemonId);
        const workspace = binding?.workspace;
        const connected = workspace?.connectedSignal;
        if (
            !binding ||
            !workspace ||
            workspace.status !== 'connected' ||
            !connected ||
            connected.aborted ||
            !workspace.capabilities ||
            !workspace.operations.includes(operation)
        ) {
            throw new BrowserRouteError('unsupported', 'This device does not offer the channel');
        }
        const { selection } = binding;
        const { backendId, userId, machineId, connectionId } = selection;
        const deviceKey = browserDeviceKey(selection);
        const lifetime = AbortSignal.any([signal, connected]);
        const ended = Promise.withResolvers<never>();
        lifetime.addEventListener('abort', () => ended.reject(lifetime.reason), { once: true });
        try {
            const { selection: selected, name } = await Promise.race([
                ended.promise,
                this.#selectMachine(connectionId, machineId, lifetime),
            ]);
            if (selected.backendId !== backendId || selected.userId !== userId) {
                throw new BrowserRouteError('unsupported', 'The workspace selection changed');
            }
            const resolved = await Promise.race([ended.promise, this.#target(connectionId)]);
            if ('failure' in resolved) {
                const refused = resolved.failure.status === 401 || resolved.failure.status === 403;
                throw refused
                    ? new BrowserRouteError('unsupported', 'This account cannot open the device channel')
                    : new BrowserRouteError('unavailable', 'The workspace backend is unavailable');
            }
            if (!resolved.target.token) {
                throw new BrowserRouteError('unsupported', 'This account cannot open the device channel');
            }
            const currentWorkspace = this.#workspaces.get(daemonId);
            if (
                !this.#isSavedAccount(selection) ||
                currentWorkspace?.connectedSignal !== connected ||
                !currentWorkspace.capabilities ||
                !currentWorkspace.operations.includes(operation)
            ) {
                throw new BrowserRouteError('unavailable', 'The workspace connection changed');
            }
            const { url, token, ca } = resolved.target;
            const channel = await connect({ url, token, machineId, ca }, lifetime);
            if (lifetime.aborted) {
                channel.close('aborted');
                lifetime.throwIfAborted();
            }
            return { channel, deviceKey, connected, name };
        } catch (error) {
            signal.throwIfAborted();
            if (lifetime.aborted) {
                if (lifetime.reason instanceof BrowserRouteError) throw lifetime.reason;
                throw new BrowserRouteError('unavailable', 'The connection to this device was lost');
            }
            if (error instanceof BrowserRouteError) throw error;
            if (error instanceof CloudSocketError) {
                throw [400, 401, 403, 404].includes(error.statusCode ?? 0)
                    ? new BrowserRouteError('unsupported', 'This device refused the channel')
                    : new BrowserRouteError('unavailable', 'The device channel is not ready');
            }
            const refused =
                error instanceof BackendInputError ||
                (error instanceof BackendCheckError && error.status === 'unauthorized');
            throw refused
                ? new BrowserRouteError('unsupported', 'This account cannot open the device channel')
                : new BrowserRouteError('unavailable', 'The device channel could not be verified');
        }
    }

    #browserSelection(daemonId: string) {
        const device = parseEnrolledDaemonId(daemonId);
        if (!device || this.#closed) return undefined;
        const stored = this.#stored(device.connectionId);
        const workspace = this.#workspaces.get(daemonId);
        const account = this.#entry(device.connectionId).status;
        if (
            !stored?.backendId ||
            !stored.userId ||
            account === 'signedOut' ||
            account === 'unauthorized' ||
            workspace?.status === 'revoked' ||
            workspace?.status === 'incompatible'
        )
            return undefined;
        const selection = workspace?.selection ?? { ...device, backendId: stored.backendId, userId: stored.userId };
        return this.#isSavedAccount(selection) ? { selection, workspace } : undefined;
    }

    #browserRoute(daemonId: string):
        | { state: Exclude<BrowserRouteState, 'available'> }
        | (Extract<RemoteBrowserRoute, { state: 'available' }> & {
              transport: 'ssh';
              selection: Readonly<WorkspaceSelection>;
              connected: AbortSignal;
          })
        | {
              state: 'available';
              transport: 'cloud';
              selection: Readonly<WorkspaceSelection>;
              connected: AbortSignal;
          } {
        const binding = this.#browserSelection(daemonId);
        if (!binding) return { state: 'unsupported' };
        const { selection, workspace } = binding;

        const connected = workspace?.connectedSignal;
        const ssh = this.#sshBrowserRoute?.(selection) ?? { state: 'unsupported' };
        if (ssh.state === 'available') {
            return connected ? { ...ssh, transport: 'ssh', selection, connected } : { state: 'unavailable' };
        }

        if (this.#cloudBrowserEnabled) {
            const cloudKey = this.#cloudBrowserKey(selection);
            const advertised = workspace?.capabilities?.operations.includes(BROWSER_TUNNEL_OPERATION) === true;
            if (workspace?.status === 'connected') {
                if (advertised && connected) {
                    this.#cloudBrowserAdvertised.add(cloudKey);
                    return { state: 'available', transport: 'cloud', selection, connected };
                }
                this.#cloudBrowserAdvertised.delete(cloudKey);
            } else if (this.#cloudBrowserAdvertised.has(cloudKey) || workspace?.status === 'connecting') {
                return { state: 'unavailable' };
            }
        }

        return { state: ssh.state === 'unavailable' ? 'unavailable' : 'unsupported' };
    }

    #canOpenCloudRoute(daemonId: string, selection: Readonly<WorkspaceSelection>, connected: AbortSignal): boolean {
        if (!this.#cloudBrowserEnabled || this.#closed || connected.aborted) return false;
        const binding = this.#browserSelection(daemonId);
        if (!binding) return false;
        if (browserDeviceKey(binding.selection) !== browserDeviceKey(selection)) return false;
        const workspace = binding.workspace;
        return (
            workspace?.status === 'connected' &&
            workspace.connectedSignal === connected &&
            workspace.capabilities?.operations.includes(BROWSER_TUNNEL_OPERATION) === true
        );
    }

    async #openCloudRoute(
        daemonId: string,
        selection: Readonly<WorkspaceSelection>,
        connected: AbortSignal,
        signal: AbortSignal
    ): Promise<DeviceBrowserRoute> {
        const { backendId, userId, machineId, connectionId } = selection;
        const deviceKey = browserDeviceKey(selection);
        const cloudKey = this.#cloudBrowserKey(selection);
        const lifetime = AbortSignal.any([signal, connected]);
        const ended = Promise.withResolvers<never>();
        lifetime.addEventListener('abort', () => ended.reject(lifetime.reason), { once: true });
        try {
            const selected = await Promise.race([
                ended.promise,
                this.selectWorkspace(connectionId, machineId, lifetime),
            ]);
            if (selected.backendId !== backendId || selected.userId !== userId)
                throw new BrowserRouteError('unsupported', 'The workspace selection changed');
            const resolved = await Promise.race([ended.promise, this.#target(connectionId)]);
            if ('failure' in resolved) {
                const refused = resolved.failure.status === 401 || resolved.failure.status === 403;
                throw refused
                    ? new BrowserRouteError('unsupported', 'This account cannot browse from this device')
                    : new BrowserRouteError('unavailable', 'The workspace backend is unavailable');
            }
            if (!resolved.target.token)
                throw new BrowserRouteError('unsupported', 'This account cannot browse from this device');
            const currentWorkspace = this.#workspaces.get(daemonId);
            if (
                !this.#isSavedAccount(selection) ||
                currentWorkspace?.connectedSignal !== connected ||
                !currentWorkspace.capabilities?.operations.includes(BROWSER_TUNNEL_OPERATION)
            ) {
                throw new BrowserRouteError('unavailable', 'The browser route to this device changed');
            }
            const proxy = await this.#openCloudBrowserProxy(
                {
                    url: resolved.target.url,
                    token: resolved.target.token,
                    machineId,
                    ca: resolved.target.ca,
                },
                lifetime
            );
            if (lifetime.aborted) {
                await proxy.close();
                lifetime.throwIfAborted();
            }
            return { deviceKey, proxy };
        } catch (error) {
            signal.throwIfAborted();
            if (lifetime.aborted) {
                if (lifetime.reason instanceof BrowserRouteError) throw lifetime.reason;
                const lost = this.browserRouteState(daemonId) === 'unsupported' ? 'unsupported' : 'unavailable';
                throw new BrowserRouteError(lost, 'The connection to this device was lost');
            }
            if (error instanceof BrowserRouteError) throw error;
            if (error instanceof CloudBrowserTunnelError) {
                if (error.statusCode === 400) {
                    this.#cloudBrowserAdvertised.delete(cloudKey);
                    throw new BrowserRouteError('unsupported', 'This device does not support native Cloud browsing');
                }
                if (error.statusCode === 401 || error.statusCode === 403 || error.statusCode === 404) {
                    this.#cloudBrowserAdvertised.delete(cloudKey);
                    throw new BrowserRouteError('unsupported', 'This account cannot browse from this device');
                }
                throw new BrowserRouteError('unavailable', 'The Cloud browser route to this device is not ready');
            }
            const refused =
                error instanceof BackendInputError ||
                (error instanceof BackendCheckError && error.status === 'unauthorized');
            throw refused
                ? new BrowserRouteError('unsupported', 'This account cannot browse from this device')
                : new BrowserRouteError('unavailable', 'The browser route to this device could not be verified');
        }
    }

    /**
     * Opens a browser proxy on a verified route of an enrolled device whose workspace is connected. Direct SSH stays
     * preferred when available; an eligible macOS Cloud-advertised device (relay-only, while SSH is down, or when SSH
     * verification is refused for the same still-current account/device) uses the versioned Cloud browser tunnel.
     * The proxy ends with `signal`, the transport, the workspace or the machine binding; a later connection needs
     * another call, and live tabs are never swapped in the background.
     */
    async openBrowserRoute(daemonId: string, signal: AbortSignal): Promise<DeviceBrowserRoute> {
        signal.throwIfAborted();
        const route = this.#browserRoute(daemonId);
        if (route.state !== 'available') {
            throw route.state === 'unsupported'
                ? new BrowserRouteError('unsupported', 'This device has no native browser route')
                : new BrowserRouteError('unavailable', 'The browser route to this device is not ready');
        }
        const { connected, selection } = route;
        const { backendId, userId, machineId, connectionId } = selection;
        const deviceKey = browserDeviceKey(selection);

        if (route.transport === 'cloud') {
            return this.#openCloudRoute(daemonId, selection, connected, signal);
        }

        const { carrier, environmentId } = route;
        const binding: BrowserBinding = { environmentId, backendId, machineId, abort: new AbortController() };
        const lifetime = AbortSignal.any([signal, connected, carrier.signal, binding.abort.signal]);
        const ended = Promise.withResolvers<never>();
        this.#browserBindings.add(binding);
        lifetime.addEventListener(
            'abort',
            () => {
                this.#browserBindings.delete(binding);
                ended.reject(lifetime.reason);
            },
            { once: true }
        );
        let sshVerificationRefusal: BrowserRouteError | undefined;
        try {
            const [selected] = await Promise.race([
                ended.promise,
                Promise.all([
                    this.selectWorkspace(connectionId, machineId, lifetime),
                    this.#verifyBrowserDevice(carrier, { backendId, machineId }, lifetime).catch(error => {
                        if (error instanceof BrowserRouteError) sshVerificationRefusal = error;
                        throw error;
                    }),
                ]),
            ]);
            if (selected.backendId !== backendId || selected.userId !== userId)
                throw new BrowserRouteError('unsupported', 'The workspace selection changed');
            const proxy = await carrier.openProxy(lifetime);
            if (lifetime.aborted) {
                await proxy.close();
                lifetime.throwIfAborted();
            }
            return { deviceKey, proxy };
        } catch (error) {
            this.#browserBindings.delete(binding);
            signal.throwIfAborted();
            if (
                sshVerificationRefusal &&
                error === sshVerificationRefusal &&
                !lifetime.aborted &&
                this.#canOpenCloudRoute(daemonId, selection, connected)
            ) {
                return this.#openCloudRoute(daemonId, selection, connected, signal);
            }
            if (lifetime.aborted) {
                if (lifetime.reason instanceof BrowserRouteError) throw lifetime.reason;
                const lost = this.browserRouteState(daemonId) === 'unsupported' ? 'unsupported' : 'unavailable';
                throw new BrowserRouteError(lost, 'The connection to this device was lost');
            }
            if (error instanceof BrowserRouteError) throw error;
            const refused =
                error instanceof BackendInputError ||
                (error instanceof BackendCheckError && error.status === 'unauthorized');
            throw refused
                ? new BrowserRouteError('unsupported', 'This account cannot browse from this device')
                : new BrowserRouteError('unavailable', 'The browser route to this device could not be verified');
        }
    }

    /** Unlike the workspace's direct route, a daemon that does not list its memberships is refused. */
    async #verifyBrowserDevice(
        carrier: BrowserCarrier,
        device: { backendId: string; machineId: string },
        signal: AbortSignal
    ): Promise<void> {
        const answer = await carrier.get('/v1/backend-worker', {
            signal,
            timeoutMs: BROWSER_BINDING_TIMEOUT_MS,
            maxBytes: BROWSER_BINDING_MAX_BYTES,
        });
        if (answer.kind !== 'answer' || (answer.status !== 200 && answer.status !== 404))
            throw new BrowserRouteError('unavailable', 'The device did not confirm its enrollment');
        const { memberships } = (answer.status === 200 ? (JSON.parse(answer.body) ?? {}) : {}) as {
            memberships?: unknown;
        };
        const matches =
            Array.isArray(memberships) &&
            memberships.some(item => item?.backendId === device.backendId && item.machineId === device.machineId);
        if (!matches) throw new BrowserRouteError('unsupported', OTHER_ENROLLMENT);
    }

    onWorkspaceStatus(listener: (event: { daemonId: string; status: BackendWorkspaceStatus }) => void): () => void {
        this.#workspaceStatusListeners.add(listener);
        return () => void this.#workspaceStatusListeners.delete(listener);
    }

    #emitWorkspaceStatus(daemonId: string, status: BackendWorkspaceStatus): void {
        for (const listener of this.#workspaceStatusListeners) {
            try {
                listener({ daemonId, status });
            } catch {
                this.#log('A workspace status listener failed');
            }
        }
    }

    /** Idempotently opens or reuses a per-machine loopback proxy (`enrolled:<connectionId>:<machineId>`). */
    async ensureWorkspace(input: { connectionId: string; machineId: string }): Promise<BackendWorkspaceBinding> {
        this.#assertOpen();
        const revision = this.#remoteWorkspaceRevision;
        const assertEnabled = () => {
            if (this.#remoteWorkspacesPaused || revision !== this.#remoteWorkspaceRevision)
                throw new BackendInputError('Remote device connections are paused');
        };
        assertEnabled();
        if (
            typeof input !== 'object' ||
            input === null ||
            typeof input.connectionId !== 'string' ||
            typeof input.machineId !== 'string'
        ) {
            throw new BackendInputError('Select a saved connection and a machine');
        }
        const key = enrolledDaemonId(input.connectionId, input.machineId);
        const existing = this.#workspaces.get(key);
        if (existing?.address && existing.status !== 'revoked') {
            if (existing.status !== 'connected') {
                await existing.reconnect();
                assertEnabled();
            }
            if (existing.address) {
                return {
                    daemonId: key,
                    url: existing.address.url,
                    token: existing.address.token,
                    status: existing.status,
                    workspaceTurnPinning: true,
                    ...(existing.capabilities && { capabilities: existing.capabilities }),
                };
            }
            this.#assertOpen();
        }
        const inflight = this.#ensuringWorkspaces.get(key);
        if (inflight) return inflight;

        const opening = (async (): Promise<BackendWorkspaceBinding> => {
            assertEnabled();
            this.#assertOpen();
            const backendId = this.#remote(input.connectionId).backendId;
            const userId = this.#remote(input.connectionId).userId;
            if (!backendId || !userId) {
                throw new BackendInputError('The workspace backend is not connected');
            }
            const connection = await this.#openWorkspace(
                key,
                {
                    connectionId: input.connectionId,
                    backendId,
                    userId,
                    machineId: input.machineId,
                },
                status => this.#emitWorkspaceStatus(key, status)
            );
            assertEnabled();
            const address = connection.address;
            if (!address) throw new BackendInputError('The workspace proxy stopped before connecting');
            return {
                daemonId: key,
                url: address.url,
                token: address.token,
                status: connection.status,
                workspaceTurnPinning: true,
                ...(connection.capabilities && { capabilities: connection.capabilities }),
            };
        })().finally(() => {
            if (this.#ensuringWorkspaces.get(key) === opening) this.#ensuringWorkspaces.delete(key);
        });
        this.#ensuringWorkspaces.set(key, opening);
        return opening;
    }

    setRemoteWorkspacesPaused(paused: boolean): void {
        if (paused === this.#remoteWorkspacesPaused) return;
        this.#remoteWorkspacesPaused = paused;
        this.#remoteWorkspaceRevision++;
        if (!paused) return;
        this.#ensuringWorkspaces.clear();
        for (const key of this.#workspaceOwners.keys()) {
            if (typeof key === 'string' && parseEnrolledDaemonId(key)) {
                void this.#stopWorkspaceContext(key).catch(() => undefined);
            }
        }
    }

    /** Main-only composition seam; no bridge/IPC exposes this incomplete workspace transport. */
    async openWorkspace(
        selection: WorkspaceSelection,
        status?: WorkspaceConnectionOptions['status'],
        requiredOperations?: readonly string[]
    ): Promise<WorkspaceConnection> {
        return this.#openWorkspace(selection?.connectionId, selection, status, requiredOperations);
    }

    async #openWorkspace(
        key: string | symbol,
        selection: WorkspaceSelection,
        status?: WorkspaceConnectionOptions['status'],
        requiredOperations?: readonly string[]
    ): Promise<WorkspaceConnection> {
        if (
            typeof selection !== 'object' ||
            selection === null ||
            ![selection.connectionId, selection.backendId, selection.userId, selection.machineId].every(
                value => typeof value === 'string' && value !== ''
            )
        )
            throw new BackendInputError('Select a saved connection and a machine');
        const selected = Object.freeze({ ...selection });
        const stopping = this.#stopWorkspaceContext(key);
        const version = {};
        this.#workspaceVersions.set(key, version);
        this.#workspaceOwners.set(key, selected.connectionId);
        const assertCurrent = () => {
            this.#assertWorkspace(selected, epoch);
            if (this.#workspaceVersions.get(key) !== version)
                throw new BackendInputError('The workspace context changed');
        };
        const identityRecheckMs = this.#workspaceIdentityRecheckMs;
        let lastIdentityCheckAt = 0;
        const epoch = this.#workspaceEpochs.get(selected.connectionId);
        await stopping;
        return this.#concurrent(async () => {
            assertCurrent();
            const connection = new WorkspaceConnection({
                selection: selected,
                requiredOperations,
                probeBackend: (target, call) => this.#call(target, { ...call, lane: 'background' }),
                resolveDirect: candidate => this.#directTargetFor(candidate),
                status: next => {
                    if (
                        this.#closed ||
                        this.#workspaceEpochs.get(selected.connectionId) !== epoch ||
                        this.#workspaces.get(key) !== connection
                    )
                        return;
                    if (next === 'connected') {
                        const cloudKey = this.#cloudBrowserKey(selected);
                        if (connection.capabilities?.operations.includes(BROWSER_TUNNEL_OPERATION)) {
                            this.#cloudBrowserAdvertised.add(cloudKey);
                        } else {
                            this.#cloudBrowserAdvertised.delete(cloudKey);
                        }
                    } else if (next === 'revoked' || next === 'incompatible') {
                        this.#cloudBrowserAdvertised.delete(this.#cloudBrowserKey(selected));
                    }
                    try {
                        status?.(next);
                    } catch {
                        this.#log('A workspace status listener failed');
                    }
                },
                resolve: async (_selection, context) => {
                    assertCurrent();
                    const stored = this.#remote(selected.connectionId);
                    const resolved = await this.#target(selected.connectionId);
                    assertCurrent();
                    if ('failure' in resolved) {
                        if (resolved.failure.status === 401 || resolved.failure.status === 403) return undefined;
                        if (
                            !resolved.failure.ok &&
                            (resolved.failure.status === 429 || resolved.failure.error === BACKEND_BUSY)
                        ) {
                            throw new WorkspaceTransientError(resolved.failure.message ?? 'Backend busy');
                        }
                        throw new BackendInputError('The workspace backend is unavailable');
                    }
                    // Initial connect checks /v1/identity; periodic rechecks skip extra rate-limited calls within the bounded window while tunneled health proves reachability.
                    const shouldVerifyIdentity =
                        !context?.recheck || Date.now() - lastIdentityCheckAt >= identityRecheckMs;
                    if (shouldVerifyIdentity) {
                        const lane = context?.recheck ? 'background' : 'control';
                        let identityTransient = false;
                        const identity = await this.#identity(resolved.target, lane).catch(error => {
                            if (error instanceof BackendCheckError && error.status === 'unauthorized') return undefined;
                            if (error instanceof BackendLimitedError || error instanceof BackendBusyError) {
                                if (context?.recheck) {
                                    identityTransient = true;
                                    return undefined;
                                }
                                throw new WorkspaceTransientError(error.message);
                            }
                            throw error;
                        });
                        assertCurrent();
                        if (!identityTransient) {
                            if (!identity) return undefined;
                            if (
                                identity.backendId !== selected.backendId ||
                                identity.principal.kind !== 'client' ||
                                identity.principal.userId !== selected.userId
                            ) {
                                this.#blocked.add(selected.connectionId);
                                this.#disconnect(selected.connectionId);
                                throw new BackendInputError('Backend or account identity changed');
                            }
                            lastIdentityCheckAt = Date.now();
                        }
                    }
                    const current = this.#remote(selected.connectionId);
                    if (
                        !stored ||
                        !this.#sameTarget(current, stored.url, stored.ca, stored.ssh) ||
                        (await this.#secrets.get(selected.connectionId)) !== resolved.target.token
                    ) {
                        throw new BackendInputError('The workspace connection changed');
                    }
                    assertCurrent();
                    return resolved.target;
                },
            });
            this.#workspaces.set(key, connection);
            try {
                await connection.start();
                assertCurrent();
                return connection;
            } catch (error) {
                if (this.#workspaces.get(key) === connection) {
                    await this.#stopWorkspaceContext(key);
                }
                throw error;
            }
        }).catch(error => {
            if (this.#workspaceVersions.get(key) === version) {
                this.#workspaceVersions.delete(key);
                this.#workspaceOwners.delete(key);
            }
            throw error;
        });
    }

    #assertWorkspace(selection: Readonly<WorkspaceSelection>, epoch: number | undefined): void {
        this.#assertOpen();
        if (
            this.#workspaceEpochs.get(selection.connectionId) !== epoch ||
            this.#workspaceMutations.has(selection.connectionId) ||
            this.#blocked.has(selection.connectionId)
        ) {
            throw new BackendInputError('The workspace selection changed');
        }
        const stored = this.#store.get(selection.connectionId);
        if (
            !stored ||
            stored.identityRejected ||
            stored.backendId !== selection.backendId ||
            stored.userId !== selection.userId
        )
            throw new BackendInputError('The workspace selection changed');
    }

    /** Stops immediately, before queued credential mutations; resolves after session/listener cleanup. */
    stopWorkspace(connectionId: string): Promise<void> {
        this.#clearCloudBrowserForConnection(connectionId);
        this.#workspaceEpochs.set(connectionId, (this.#workspaceEpochs.get(connectionId) ?? 0) + 1);
        const keys = [...this.#workspaceOwners].filter(([, owner]) => owner === connectionId).map(([key]) => key);
        return Promise.all(keys.map(key => this.#stopWorkspaceContext(key)))
            .then(() => Promise.all(this.#workspaceStops.get(connectionId) ?? []))
            .then(() => undefined);
    }

    #stopWorkspaceContext(key: string | symbol): Promise<void> {
        const connectionId = this.#workspaceOwners.get(key);
        this.#workspaceOwners.delete(key);
        this.#workspaceVersions.delete(key);
        const connection = this.#workspaces.get(key);
        this.#workspaces.delete(key);
        if (typeof key === 'string' && parseEnrolledDaemonId(key) && connection) {
            this.#emitWorkspaceStatus(key, 'revoked');
        }
        const contextStops = this.#contextStops.get(key) ?? new Set<Promise<void>>();
        if (!connectionId) return Promise.all(contextStops).then(() => undefined);
        const stops = this.#workspaceStops.get(connectionId) ?? new Set<Promise<void>>();
        if (connection) {
            const stopping = connection.stop().finally(() => {
                stops.delete(stopping);
                contextStops.delete(stopping);
                if (contextStops.size === 0) this.#contextStops.delete(key);
                if (stops.size === 0) this.#workspaceStops.delete(connectionId);
            });
            stops.add(stopping);
            contextStops.add(stopping);
            this.#contextStops.set(key, contextStops);
            this.#workspaceStops.set(connectionId, stops);
        }
        return Promise.all(contextStops).then(() => undefined);
    }

    /**
     * Listener and streams close synchronously inside the stop; the wait only covers the backend session close and an
     * in-flight resolution, so a hung backend must not hold up a sign-out, removal or credential replacement.
     */
    async #stopWorkspaceBounded(id: string): Promise<void> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const limit = new Promise<void>(resolve => {
            timer = setTimeout(resolve, WORKSPACE_STOP_WAIT_MS);
        });
        try {
            await Promise.race([this.stopWorkspace(id).catch(() => undefined), limit]);
        } finally {
            clearTimeout(timer);
        }
    }

    #workspaceMutation<T>(id: string | undefined, operation: () => Promise<T>): Promise<T> {
        if (!id) return this.#exclusive(operation);
        this.#workspaceMutations.set(id, (this.#workspaceMutations.get(id) ?? 0) + 1);
        const stopping = this.#stopWorkspaceBounded(id);
        // Reserve the credential queue now so a later request cannot pass a pending edit, removal, or sign-out.
        return this.#exclusive(async () => {
            await stopping;
            return operation();
        }).finally(() => {
            const remaining = this.#workspaceMutations.get(id)! - 1;
            if (remaining) this.#workspaceMutations.set(id, remaining);
            else this.#workspaceMutations.delete(id);
        });
    }

    list(): Promise<BackendConnection[]> {
        return Promise.resolve(this.#connections());
    }

    onChange(listener: (connections: BackendConnection[]) => void): () => void {
        this.#listeners.add(listener);

        return () => void this.#listeners.delete(listener);
    }

    async addRemote(input: BackendRemoteInput): Promise<BackendConnection> {
        return this.#workspaceMutation(input?.id, () => {
            this.#revision++;
            void this.#signIn?.flow.cancel();
            return this.#addRemote(input);
        });
    }

    async #addRemote(input: BackendRemoteInput): Promise<BackendConnection> {
        if (typeof input !== 'object' || input === null) throw new BackendInputError('Enter the backend details');

        const name = checkName(input.name);
        const url = checkBackendUrl(input.url);
        const ca = checkCa(input.ca);
        const ssh = input.ssh === undefined ? undefined : checkBackendSsh(input.ssh);
        const matchesCloud =
            input.id === undefined &&
            this.#cloud !== undefined &&
            url === this.#cloud.url &&
            ca === this.#cloud.ca &&
            ssh === undefined;
        const existing =
            input.id !== undefined ? this.#remote(input.id) : matchesCloud ? this.#cloudStored() : undefined;
        let token = typeof input.token === 'string' ? input.token.trim() : '';

        // An edit that leaves the credential empty keeps the saved one, but only for the same address, certificate authority and
        // SSH target: a credential is never sent to a host or address it was not saved for.
        if (!token && existing) {
            if (!this.#sameTarget(existing, url, ca, ssh)) {
                throw new BackendInputError('Enter the member credential to connect to a changed host or address');
            }

            token = await this.#savedToken(existing.id);
        }

        if (!BACKEND_TOKEN.test(token)) throw new BackendInputError('Enter the member credential');

        const id =
            existing?.id ??
            (matchesCloud
                ? CLOUD_BACKEND_CONNECTION_ID
                : newBackendConnectionId(candidate => this.#store.get(candidate) !== undefined));
        if (ssh && !this.#tunnels) throw new BackendInputError('SSH transport is unavailable');
        if (existing) this.#disconnect(id);
        const endpoint = ssh ? await this.#tunnels!.open(id, ssh, url, input.fingerprint) : url;
        const target: BackendTarget = { url: endpoint, token, ca, ...(ssh && { signal: this.#tunnels!.signal(id) }) };
        try {
            const identity = await this.#identity(target);

            const userId = (identity.principal as { userId: string }).userId;
            if (existing && (identity.backendId !== existing.backendId || userId !== existing.userId)) {
                throw new BackendInputError('Backend or account identity changed');
            }

            if (
                this.#store.list().some(c => c.id !== id && c.backendId === identity.backendId && c.userId === userId)
            ) {
                throw new BackendInputError('This backend is already connected with that member');
            }

            const resolvedUser = await this.#resolveUser(target, identity, userId);
            const stored: StoredConnection = {
                id,
                name: matchesCloud ? this.#cloud!.name : name,
                url,
                ca,
                backendId: identity.backendId,
                userId,
                userName: resolvedUser.name,
                ...(resolvedUser.email !== undefined && { userEmail: resolvedUser.email }),
                ...(resolvedUser.avatar !== undefined && { userAvatar: resolvedUser.avatar }),
                ...(ssh && { ssh }),
            };

            this.#assertOpen();
            const previous = existing ? await this.#secrets.get(id) : undefined;
            await this.#secrets.beginUpdate(id);
            try {
                await this.#secrets.save(id, token);
            } catch (error) {
                await this.#secrets.finishUpdate(id);
                throw error;
            }

            try {
                this.#assertOpen();
                await this.#store.save(stored);
                // The edit matched the stored backend and account again, so the quarantine that an earlier mismatch set ends here.
                this.#blocked.delete(id);
            } catch (error) {
                const restore = previous ? this.#secrets.save(id, previous) : this.#secrets.remove(id);
                await restore
                    .then(() => this.#secrets.finishUpdate(id))
                    .catch(async () => {
                        this.#blocked.add(id);
                        this.#tokens.delete(id);
                        await this.#secrets.remove(id).catch(() => undefined);
                        await this.#store
                            .save({ ...(existing ?? stored), identityRejected: true })
                            .catch(() => undefined);
                    });

                throw error;
            }

            await this.#secrets.finishUpdate(id);
            this.#tokens.set(id, token);
            this.#entries.set(id, {
                status: 'connected',
                backendId: identity.backendId,
                user: resolvedUser,
            });
            this.#emit();

            return matchesCloud ? this.#cloudConnection() : this.#connection(stored);
        } catch (error) {
            this.#disconnect(id);
            throw error;
        }
    }

    /** The edit points at what the connection was saved for, and the connection is not quarantined after an identity mismatch. */
    #sameTarget(stored: StoredConnection, url: string, ca: string | null, ssh: BackendSsh | undefined): boolean {
        const a = stored.ssh;

        return (
            !stored.identityRejected &&
            !this.#blocked.has(stored.id) &&
            stored.url === url &&
            stored.ca === ca &&
            (a === undefined
                ? ssh === undefined
                : ssh !== undefined &&
                  a.host === ssh.host &&
                  a.user === ssh.user &&
                  a.port === ssh.port &&
                  a.identityFile === ssh.identityFile)
        );
    }

    /** The saved credential of a connection, or an empty string when this computer holds none. */
    async #savedToken(id: string): Promise<string> {
        return this.#tokens.get(id) ?? (await this.#secrets.get(id).catch(() => undefined)) ?? '';
    }

    async rename(id: string, name: string): Promise<BackendConnection> {
        return this.#exclusive(() => {
            this.#revision++;
            void this.#signIn?.flow.cancel();
            return this.#rename(id, name);
        });
    }

    async #rename(id: string, name: string): Promise<BackendConnection> {
        if (id === CLOUD_BACKEND_CONNECTION_ID && this.#cloud) {
            throw new BackendInputError(`${this.#cloud.name} cannot be renamed`);
        }

        const stored = this.#remote(id);
        const next = { ...stored, name: checkName(name) };

        await this.#store.save(next);
        this.#emit();

        return this.#connection(next);
    }

    async remove(id: string): Promise<void> {
        return this.#workspaceMutation(id, () => {
            this.#revision++;
            void this.#signIn?.flow.cancel();
            return this.#remove(id);
        });
    }

    async #remove(id: string): Promise<void> {
        if (id === CLOUD_BACKEND_CONNECTION_ID && this.#cloud)
            throw new BackendInputError(`${this.#cloud.name} cannot be removed`);

        this.#remote(id);

        // A sign-in that completes first saves its credential, which the removal below then forgets with the connection.
        if (this.#signIn?.connectionId === id) void this.#signIn.flow.cancel();

        const stored = this.#remote(id);

        // This computer is a machine of that backend, or was and the backend has not confirmed it: revoke before forgetting.
        const enrolled = stored.revocationPending !== undefined || (await this.#membership(stored)) !== undefined;

        if (enrolled) {
            const left = await this.#leave(stored);

            if (left.revocationPending) {
                throw new BackendInputError(
                    'This computer could not be removed from the backend yet; try Remove again once it answers'
                );
            }
        }

        await this.#store.remove(id);
        await this.#secrets.remove(id);
        await this.#secrets.finishUpdate(id);
        this.#tokens.delete(id);
        this.#entries.delete(id);
        this.#disconnect(id);
        this.#emit();
    }

    async leave(id: string): Promise<BackendConnection> {
        return this.#exclusive(() => {
            this.#revision++;
            void this.#signIn?.flow.cancel();
            return this.#leaveById(id);
        });
    }

    async #leaveById(id: string): Promise<BackendConnection> {
        return this.#leave(this.#remote(id));
    }

    async retry(id: string): Promise<BackendConnection> {
        return this.#concurrent(() => this.#retry(id));
    }

    /** Revalidates open workspace tunnels and retries unreachable backends immediately after wake. */
    wake(): void {
        if (this.#closed) return;
        for (const workspace of this.#workspaces.values()) workspace.refreshDirect();
        for (const id of [...this.#retryTimers.keys()]) {
            this.#clearRetryTimer(id);
            const task = this.#concurrent(() => this.#check(id));
            void task.catch(() => undefined);
        }
    }

    async #retry(id: string): Promise<BackendConnection> {
        if (id === CLOUD_BACKEND_CONNECTION_ID && this.#cloud && !this.#cloudStored()) {
            return this.#cloudConnection();
        }

        const stored = this.#remote(id);
        const before = this.#entry(id);

        this.#entries.set(id, { ...before, status: 'starting', detail: undefined });
        this.#emit();
        await this.#check(id);

        // A check that could not run (too busy) settles nothing: show what was known before the retry.
        const after = this.#entries.get(id);

        if (after?.status === 'starting' && before.status !== 'starting') {
            this.#set(id, { status: before.status, ...(before.detail !== undefined && { detail: before.detail }) });
        }

        return this.#connection(this.#store.get(id) ?? stored);
    }

    async request<T = unknown>(request: BackendRequest): Promise<BackendResponse<T>> {
        return this.#concurrent(() => this.#request<T>(request));
    }

    async #request<T = unknown>(request: BackendRequest): Promise<BackendResponse<T>> {
        if (typeof request !== 'object' || request === null) throw new BackendInputError('The request is not valid');

        const { connectionId, method, body, binary } = request;
        const path = checkBackendPath(request.path);
        if (
            typeof connectionId === 'string' &&
            this.#store.get(connectionId)?.ssh &&
            path.split('?')[0]!.replace(/\/+$/, '').toLowerCase() === '/v1/pairings'
        ) {
            throw new BackendInputError('Machine enrollment requires an independently reachable backend address');
        }

        if (!BACKEND_METHODS.includes(method)) throw new BackendInputError('The request method is not valid');

        if (binary !== undefined) {
            if (
                typeof binary !== 'object' ||
                binary === null ||
                !(binary.bytes instanceof ArrayBuffer) ||
                typeof binary.mediaType !== 'string' ||
                binary.bytes.byteLength > MAX_ATTACHMENT_BYTES
            ) {
                throw new BackendInputError('The attachment payload is not valid');
            }
        }

        const isImport = method === 'POST' && /^\/v1\/spaces\/[^/]+\/import(?:\?|$)/.test(path);
        const bodyLimit = isImport ? MAX_IMPORT_BODY_BYTES : MAX_BODY_BYTES;
        if (body !== undefined && JSON.stringify(body)?.length > bodyLimit) {
            throw new BackendInputError('The request body is too large');
        }

        if (typeof connectionId !== 'string') throw new BackendInputError('The connection is not valid');

        const resolved = await this.#target(connectionId);

        if ('failure' in resolved) return resolved.failure as BackendResponse<T>;

        const response = await this.#call(resolved.target, {
            method,
            path,
            body,
            ...(isImport && { timeoutMs: IMPORT_TIMEOUT_MS }),
            ...(binary !== undefined && { binary }),
        });
        await this.#recordOutcome(connectionId, response, this.#checkSeq);

        // The page reads the machines after this computer is enrolled, and again as it polls: by then the daemon can say its machine.
        if (response.ok && method === 'GET' && path === '/v1/machines') void this.#syncSessionDevice(connectionId);

        if (response.ok && method === 'GET' && path === '/v1/client-trust') {
            const status = response.body as Partial<BackendClientTrustStatus> | null;
            if (
                status?.trusted === false &&
                typeof status.bootstrapMachineId === 'string' &&
                (await this.#confirmLocalDesktop(connectionId, resolved.target, status.bootstrapMachineId))
            ) {
                const after = await this.#call(resolved.target, { method, path });
                if (after.ok) return after as BackendResponse<T>;
            }
        }

        return response as BackendResponse<T>;
    }

    async #confirmLocalDesktop(connectionId: string, target: BackendTarget, machineId: string): Promise<boolean> {
        if (!target.token) return false;
        const stored =
            connectionId === CLOUD_BACKEND_CONNECTION_ID ? this.#cloudStored() : this.#store.get(connectionId);
        if (!stored?.backendId || stored.ssh || stored.url !== target.url) return false;

        const body = {
            backendUrl: target.url,
            backendCa: target.ca ?? null,
            machineId,
            desktopToken: target.token,
        };
        const route = ROUTES.backendWorkerClientTrustConfirmDesktop(stored.backendId);
        try {
            const daemon = await this.#daemon();
            const result = await daemon?.('POST', route, body);
            if (result?.status === 200 && (result.body as { confirmed?: unknown } | null)?.confirmed === true) {
                return true;
            }
        } catch {
            // Old daemons and unreachable memberships leave SSH confirmation and the interactive code flow available.
        }
        for (const entry of this.#sshDaemons.values()) {
            if (entry.remoteMachineIds[stored.backendId] !== machineId) continue;
            try {
                const result = await entry.daemon('POST', route, body);
                if (result.status === 200 && (result.body as { confirmed?: unknown } | null)?.confirmed === true) {
                    return true;
                }
            } catch {
                // Unreachable or older SSH daemons leave the interactive code flow available.
            }
        }
        return false;
    }

    async readBinary(request: Omit<BackendRequest, 'body' | 'binary'>): Promise<BackendBinaryResponse> {
        return this.#concurrent(() => this.#readBinary(request));
    }

    async #readBinary(request: Omit<BackendRequest, 'body' | 'binary'>): Promise<BackendBinaryResponse> {
        if (typeof request !== 'object' || request === null) throw new BackendInputError('The request is not valid');
        const { connectionId, method } = request;
        const path = checkBackendPath(request.path);
        if (!BACKEND_METHODS.includes(method)) throw new BackendInputError('The request method is not valid');
        if (typeof connectionId !== 'string') throw new BackendInputError('The connection is not valid');
        const resolved = await this.#target(connectionId);
        if ('failure' in resolved) return resolved.failure as BackendBinaryResponse;
        const response = await this.#pool.callBinary(resolved.target, {
            method,
            path,
        });
        if (!response.ok) {
            await this.#recordOutcome(connectionId, response, this.#checkSeq);
        }
        return response;
    }

    async #recordOutcome(
        connectionId: string,
        response: BackendResponse | BackendBinaryResponse,
        failedSeq: number
    ): Promise<void> {
        const stored =
            connectionId === CLOUD_BACKEND_CONNECTION_ID ? this.#cloudStored() : this.#store.get(connectionId);
        const verifyLive =
            !response.ok &&
            response.status === 0 &&
            response.error !== BACKEND_BUSY &&
            response.error !== 'completed_outcome' &&
            Boolean(stored && !stored.ssh) &&
            this.#entry(connectionId).status === 'connected';

        if (!verifyLive) {
            this.#observe(connectionId, response);
            return;
        }
        // Wait out any pre-failure probe first, then confirm with a fresh probe started after this failure.
        const inflight = this.#checks.get(connectionId);
        if (inflight && inflight.seq <= failedSeq) {
            await inflight.promise;
        }
        if (this.#entry(connectionId).status === 'connected') {
            const current = this.#checks.get(connectionId);
            await (current && current.seq > failedSeq ? current.promise : this.#check(connectionId));
        }
    }

    // ---- browser sign-in

    async signIn(input: BackendSignInInput): Promise<BackendConnection> {
        if (typeof input !== 'object' || input === null) throw new BackendInputError('Enter the backend details');
        if ('ssh' in input) throw new BackendInputError('Browser sign-in is unavailable over SSH');

        let target: {
            url: string;
            ca: string | null;
            name: string;
            existing?: StoredConnection;
            isCloud?: boolean;
        };

        if ('connectionId' in input) {
            if (input.connectionId === CLOUD_BACKEND_CONNECTION_ID && this.#cloud) {
                target = {
                    url: this.#cloud.url,
                    ca: this.#cloud.ca,
                    name: this.#cloud.name,
                    existing: this.#cloudStored(),
                    isCloud: true,
                };
            } else {
                const existing = this.#remote(input.connectionId);
                if (existing.ssh)
                    throw new BackendInputError('Browser sign-in is unavailable over SSH; use a member credential');

                target = { url: existing.url, ca: existing.ca, name: existing.name, existing };
            }
        } else {
            const checkedUrl = checkBackendUrl(input.url);
            const checkedCa = checkCa(input.ca);
            if (this.#cloud && checkedUrl === this.#cloud.url && checkedCa === this.#cloud.ca) {
                target = {
                    url: this.#cloud.url,
                    ca: this.#cloud.ca,
                    name: this.#cloud.name,
                    existing: this.#cloudStored(),
                    isCloud: true,
                };
            } else {
                target = { name: checkName(input.name), url: checkedUrl, ca: checkedCa };
            }
        }

        // One sign-in at a time: a new one (a reload of the page, say) replaces the one waiting.
        // Two starts at once each wait here: the loop keeps a second one from slipping in beside the first.
        const deviceName = await this.#deviceName();
        while (this.#signIn) await this.cancelSignIn();

        this.#assertOpen();
        const revision = this.#revision;
        const { existing } = target;
        const flow = new DesktopSignIn({
            url: target.url,
            ca: target.ca,
            ...(deviceName && { deviceName }),
            platform: devicePlatform(),
            call: this.#call,
            open: this.#openBrowser,
            finish: signed =>
                this.#exclusive(() => {
                    if (revision !== this.#revision)
                        throw new BackendInputError('Backend connections changed while signing in');
                    this.#revision++;
                    return this.#saveSignedIn(signed, target);
                }),
            onPending: ({ verificationCode, expiresAt, loopback }) => {
                if (this.#signIn?.flow !== flow) return;

                this.#setPending({
                    connectionId: existing?.id ?? (target.isCloud ? CLOUD_BACKEND_CONNECTION_ID : null),
                    url: target.url,
                    verificationCode,
                    ...(loopback && { loopback: true }),
                    expiresAt,
                });
            },
            ...(this.#wait && { wait: this.#wait }),
            checkBackend: backendId => {
                if (existing && backendId !== existing.backendId) {
                    throw new BackendInputError('This address now answers as another backend');
                }
            },
        });
        const attempt: SignInAttempt = {
            flow,
            ...(existing && { connectionId: existing.id }),
        };

        this.#signIn = attempt;
        flow.done
            .catch(error => {
                if (!isCancelled(error))
                    this.#log(`Browser sign-in failed: ${error instanceof Error ? error.message : error}`);
            })
            .finally(() => {
                if (this.#signIn !== attempt) return;

                this.#signIn = undefined;
                this.#setPending(null);
            });

        return flow.done;
    }

    async cancelSignIn(): Promise<boolean> {
        const attempt = this.#signIn;

        if (!attempt) return false;

        const cancelled = await attempt.flow.cancel();

        if (this.#signIn === attempt) {
            this.#signIn = undefined;
            this.#setPending(null);
        }

        return cancelled;
    }

    pendingSignIn(): Promise<BackendSignInPending | null> {
        return Promise.resolve(this.#pending && { ...this.#pending });
    }

    onSignInChange(listener: (pending: BackendSignInPending | null) => void): () => void {
        this.#signInListeners.add(listener);

        return () => void this.#signInListeners.delete(listener);
    }

    #setPending(pending: BackendSignInPending | null): void {
        if (pending === null && this.#pending === null) return;

        this.#pending = pending;

        for (const listener of this.#signInListeners) {
            try {
                listener(pending && { ...pending });
            } catch (error) {
                this.#log(`A sign-in listener failed: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
    }

    async signOut(id: string): Promise<BackendConnection> {
        return this.#workspaceMutation(id, async () => {
            const stored = this.#remote(id);
            if (this.#signIn?.connectionId === id) void this.#signIn.flow.cancel();

            this.#revision++;
            let token = this.#tokens.get(id);

            if (!token) {
                try {
                    token = await this.#secrets.get(id);
                } catch {
                    // A credential this computer can no longer unlock cannot be sent to revoke it: only forget it here.
                    this.#log(
                        'Signing out forgets a credential that could not be unlocked; it stays valid until it expires'
                    );
                }
            }

            if (token) {
                const resolved = await this.#target(id);
                if ('failure' in resolved) throw new BackendInputError('Cannot verify the backend for sign-out');
                const outcome = await revokeOwnCredential(this.#call, resolved.target);

                // Offline or refused: keep the credential, so Sign out can be tried again when the backend answers.
                if (outcome === 'failed') {
                    throw new BackendInputError("Couldn't sign out on the backend. Try again when it answers");
                }
            }

            await this.#secrets.remove(id);
            this.#tokens.delete(id);
            this.#sessionDevices.delete(id);
            this.#disconnect(id);
            await this.#dropMembership(stored);
            if (id === CLOUD_BACKEND_CONNECTION_ID && this.#cloud) {
                await this.#store.remove(id);
                this.#entries.delete(id);
                this.#emit();

                return this.#cloudConnection();
            }
            this.#entries.set(id, { ...this.#entry(id), status: 'signedOut', detail: SIGNED_OUT_DETAIL });
            this.#emit();

            return this.#connection(stored);
        });
    }

    /**
     * Signing out revokes this computer's machine on the backend too, so the daemon's membership is of no more use. Best effort: no
     * daemon or no membership does not hold up the sign-out. A membership that another signed-in member of the backend may own stays.
     */
    async #dropMembership(stored: StoredConnection): Promise<void> {
        const isShared = this.#store
            .list()
            .some(({ id, backendId }) => id !== stored.id && backendId === stored.backendId && this.#tokens.has(id));
        if (isShared) return;

        try {
            if (!(await this.#membership(stored))) return;
            const daemon = await this.#daemon();
            const dropped = await daemon?.(
                'DELETE',
                `/v1/backend-worker/memberships/${encodeURIComponent(stored.backendId)}`
            );
            if (dropped?.status !== 200) this.#log('The daemon kept its backend membership after signing out');
        } catch {
            // The daemon does not run, so there is nothing to disconnect now.
        }
    }

    /** Ends a saved connection's transport: its SSH tunnel and its kept-alive sockets. */
    #disconnect(id: string): void {
        void this.stopWorkspace(id);
        this.#tunnels?.close(id);
        this.#pool.close(id);
    }

    #assertOpen(): void {
        if (this.#closed) throw new BackendInputError('Backend connections are shutting down');
    }

    /** Runs alone: after every earlier operation, before every later one. */
    #exclusive<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.#credentialQueue.then(async () => {
            await Promise.all(this.#shared);
            this.#assertOpen();
            return operation();
        });

        this.#credentialQueue = result.catch(() => undefined);

        return result;
    }

    /**
     * Runs beside other shared operations, so a slow or dead backend does not hold up requests to the others, but never
     * across an exclusive one: a request finishes before a later edit or removal starts, and one queued behind them runs after.
     */
    async #concurrent<T>(operation: () => Promise<T>): Promise<T> {
        await this.#credentialQueue;
        this.#assertOpen();

        const running = operation();
        const settled = running.then(
            () => undefined,
            () => undefined
        );

        this.#shared.add(settled);
        void settled.then(() => this.#shared.delete(settled));

        return running;
    }

    /**
     * Saves the credential of a completed sign-in. Signing in again keeps the connection and may switch it to the member who
     * approved; a new sign-in for a backend and member already listed replaces that connection's credential.
     */
    async #saveSignedIn(
        signed: SignedIn,
        target: { url: string; ca: string | null; name: string; existing?: StoredConnection; isCloud?: boolean }
    ): Promise<BackendConnection> {
        const credentialTarget: BackendTarget = { url: target.url, token: signed.token, ca: target.ca };
        // Until the new credential is saved, any failure revokes it on the backend rather than leaving it valid and unknown.
        const refuse = async (error: unknown): Promise<never> => {
            await this.#revokeQuietly(credentialTarget, 'a refused sign-in credential');

            throw error;
        };
        const identity = await this.#identity(credentialTarget).catch(refuse);
        const userId = (identity.principal as { userId: string }).userId;

        if (identity.backendId !== signed.backendId || userId !== signed.userId) {
            return refuse(new BackendInputError('The backend answered with a credential for another sign-in'));
        }

        const current = target.existing && this.#store.get(target.existing.id);

        if (target.existing && !current) {
            return refuse(new BackendInputError('That connection was removed while signing in'));
        }

        if (current && (current.backendId !== signed.backendId || current.userId !== userId)) {
            return refuse(new BackendInputError('Backend or account identity changed'));
        }

        const twin = this.#store.list().find(c => {
            if (c.id === CLOUD_BACKEND_CONNECTION_ID && !this.#cloudStored()) return false;
            return c.backendId === signed.backendId && c.userId === userId && c.id !== current?.id;
        });

        if ((current || target.isCloud) && twin) {
            return refuse(new BackendInputError('Another connection to this backend already uses that member'));
        }

        const base = current ?? twin;
        const resolvedUser = await this.#resolveUser(credentialTarget, identity, userId);
        const stored: StoredConnection = base
            ? withResolvedUser({ ...base, userId }, resolvedUser)
            : {
                  id: target.isCloud
                      ? CLOUD_BACKEND_CONNECTION_ID
                      : newBackendConnectionId(candidate => this.#store.get(candidate) !== undefined),
                  name: target.name,
                  url: target.url,
                  ca: target.ca,
                  backendId: signed.backendId,
                  userId,
                  userName: resolvedUser.name,
                  ...(resolvedUser.email !== undefined && { userEmail: resolvedUser.email }),
                  ...(resolvedUser.avatar !== undefined && { userAvatar: resolvedUser.avatar }),
              };
        // The browser sign-in verifies the direct backend and account. SSH still needs its own identity check.
        if (!stored.ssh) delete stored.identityRejected;
        // The credential this one replaces, revoked only once the new one is saved. One that cannot be unlocked cannot be sent.
        const replaced = base ?? this.#store.get(stored.id);
        const previous = replaced
            ? (this.#tokens.get(stored.id) ?? (await this.#secrets.get(stored.id).catch(() => undefined)))
            : undefined;

        // A locked keychain: the old credential stays as it was and the sign-in can be tried again once it is unlocked.
        this.#assertOpen();
        await this.#secrets.beginUpdate(stored.id);
        await this.#secrets.save(stored.id, signed.token).catch(async error => {
            await this.#secrets.finishUpdate(stored.id);
            return refuse(error);
        });

        try {
            this.#assertOpen();
            await this.#store.save(stored);
        } catch (error) {
            // Put the credential file back as it was: the old credential, or none for a new connection.
            const restored = previous ? this.#secrets.save(stored.id, previous) : this.#secrets.remove(stored.id);

            await restored
                .then(() => this.#secrets.finishUpdate(stored.id))
                .catch(async () => {
                    this.#blocked.add(stored.id);
                    this.#tokens.delete(stored.id);
                    await this.#secrets.remove(stored.id).catch(() => undefined);
                    await this.#store.save({ ...(replaced ?? stored), identityRejected: true }).catch(() => undefined);
                });
            if (!previous) this.#tokens.delete(stored.id);

            return refuse(error);
        }

        await this.#secrets.finishUpdate(stored.id);
        if (!stored.ssh) this.#blocked.delete(stored.id);
        this.#tokens.set(stored.id, signed.token);
        // Sockets opened for the replaced credential end with it.
        await this.#stopWorkspaceBounded(stored.id);
        this.#pool.close(stored.id);
        this.#entries.set(stored.id, {
            status: 'connected',
            backendId: signed.backendId,
            user: resolvedUser,
        });
        this.#emit();
        void this.#syncOnConnected(stored.id);

        // A credential saved for the old Cloud address must never be sent to the new one.
        if (base && previous && previous !== signed.token) {
            await this.#revokeQuietly({ url: stored.url, ca: stored.ca, token: previous }, 'the replaced credential');
        }

        return target.isCloud ? this.#cloudConnection() : this.#connection(stored);
    }

    /** Best effort: the credential revokes itself. Logs when the backend could not confirm; the credential then expires. */
    async #revokeQuietly(target: BackendTarget, what: string): Promise<void> {
        const outcome = await revokeOwnCredential(this.#call, target);

        if (outcome === 'failed')
            this.#log(`The backend did not confirm revoking ${what}; it stays valid until it expires`);
    }

    async openAdministration(id: string, scope?: { organizationId: string; spaceId?: string }): Promise<void> {
        return this.#exclusive(() => {
            return this.#openAdministration(id, scope);
        });
    }

    async #openAdministration(id: string, scope?: { organizationId: string; spaceId?: string }): Promise<void> {
        if (this.#remote(id).ssh) {
            throw new BackendInputError('Browser administration is unavailable over SSH');
        }
        const connection = this.#connections().find(value => value.id === id);
        if (!connection || connection.status !== 'connected' || !connection.backendId)
            throw new BackendInputError('Backend administration unavailable: connect the backend first');
        const resolved = await this.#target(id);
        if ('failure' in resolved) throw new BackendInputError('Backend administration unavailable');
        const identity = await this.#identity(resolved.target);
        if (identity.backendId !== connection.backendId)
            throw new BackendInputError('This address now answers as another backend');
        if (identity.principal.kind !== 'client' || identity.principal.userId !== connection.user?.id)
            throw new BackendInputError('The backend answered as another account');
        if (!(await administrationAvailable(resolved.target)))
            throw new BackendInputError('This backend does not provide web administration');
        const url = new URL(checkBackendUrl(resolved.target.url));
        url.pathname = '/';
        url.search = '';
        url.hash = '';
        if (scope) {
            const response = await this.#call(resolved.target, {
                method: 'GET',
                path: scope.spaceId ? `/v1/spaces/${encodeURIComponent(scope.spaceId)}` : '/v1/teams',
                lane: 'control',
            });
            if (!response.ok) throw new BackendInputError('Administration unavailable for this scope');
            if (scope.spaceId) {
                const space = response.body as { id?: string; teamId?: string } | null;
                if (space?.id !== scope.spaceId || space.teamId !== scope.organizationId)
                    throw new BackendInputError('The Space does not belong to this Organization');
            } else if (
                !Array.isArray(response.body) ||
                !response.body.some(
                    team => team !== null && typeof team === 'object' && team.id === scope.organizationId
                )
            ) {
                throw new BackendInputError('Organization administration unavailable');
            }
            url.searchParams.set('organization', scope.organizationId);
            url.searchParams.set('page', scope.spaceId ? 'space' : 'overview');
            if (scope.spaceId) url.searchParams.set('space', scope.spaceId);
        }
        // A connection removed or signed out during verification must not launch a stale destination.
        const current = this.#connections().find(value => value.id === id);
        if (
            current?.status !== 'connected' ||
            current.backendId !== connection.backendId ||
            current.user?.id !== connection.user?.id
        )
            throw new BackendInputError('Backend connection changed');
        await this.#openBrowser(url.toString());
    }

    // ---- state

    #connections(): BackendConnection[] {
        const remotes = this.#store
            .list()
            .filter(stored => stored.id !== CLOUD_BACKEND_CONNECTION_ID)
            .map(stored => this.#connection(stored));

        return [...(this.#cloud ? [this.#cloudConnection()] : []), ...remotes];
    }

    #cloudStored(): StoredConnection | undefined {
        if (!this.#cloud) return undefined;
        const stored = this.#store.get(CLOUD_BACKEND_CONNECTION_ID);
        if (!stored || stored.url !== this.#cloud.url || stored.ca !== this.#cloud.ca || stored.ssh) return undefined;
        return stored;
    }

    #cloudConnection(): BackendConnection {
        const cloud = this.#cloud!;
        const stored = this.#cloudStored();

        if (!stored) {
            return {
                id: CLOUD_BACKEND_CONNECTION_ID,
                kind: 'remote',
                builtin: true,
                name: cloud.name,
                url: cloud.url,
                backendId: null,
                user: null,
                ca: cloud.ca,
                status: 'signedOut',
            };
        }

        const connection = this.#connection(stored);
        return {
            ...connection,
            builtin: true,
            name: cloud.name,
            url: cloud.url,
            ca: cloud.ca,
        };
    }

    #connection(stored: StoredConnection): BackendConnection {
        const entry = this.#entry(stored.id);
        const detail = stored.revocationPending ? REVOCATION_PENDING_DETAIL : entry.detail;

        return {
            id: stored.id,
            kind: 'remote',
            name: stored.name,
            url: stored.url,
            ...(stored.ssh && { ssh: stored.ssh }),
            backendId: entry.backendId ?? stored.backendId,
            user: entry.user ?? storedUser(stored),
            ca: stored.ca,
            status: entry.status,
            ...(detail && { detail }),
            ...(stored.revocationPending && { revocationPending: { ...stored.revocationPending } }),
        };
    }

    #entry(id: string): Entry {
        return this.#entries.get(id) ?? { status: 'starting', backendId: null, user: null };
    }

    #remote(id: unknown): StoredConnection {
        if (id === CLOUD_BACKEND_CONNECTION_ID && this.#cloud) {
            const stored = this.#cloudStored();

            if (!stored) throw new BackendInputError(`Sign in to ${this.#cloud.name} first`);

            return stored;
        }

        const stored = typeof id === 'string' ? this.#store.get(id) : undefined;

        if (!stored) throw new BackendInputError('That connection does not exist');

        return stored;
    }

    #emit(): void {
        const connections = this.#connections();

        for (const listener of this.#listeners) {
            try {
                listener(connections);
            } catch (error) {
                this.#log(`A change listener failed: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
        this.#syncRetryTimers();
    }

    #clearRetryTimer(id: string): void {
        const timer = this.#retryTimers.get(id);
        if (!timer) return;
        clearTimeout(timer);
        this.#retryTimers.delete(id);
    }

    #syncRetryTimer(id: string): void {
        if (this.#closed || this.#blocked.has(id)) {
            this.#clearRetryTimer(id);
            return;
        }
        const stored = id === CLOUD_BACKEND_CONNECTION_ID ? this.#cloudStored() : this.#store.get(id);
        const entry = this.#entry(id);
        if (!stored || stored.ssh || entry.status !== 'unreachable') {
            this.#clearRetryTimer(id);
            return;
        }
        if (this.#retryTimers.has(id)) return;
        const timer = setTimeout(() => {
            this.#retryTimers.delete(id);
            if (this.#closed) return;
            const stillUnreachable = this.#entry(id).status === 'unreachable';
            if (!stillUnreachable) return;
            const task = this.#concurrent(() => this.#check(id));
            void task.catch(() => undefined);
        }, this.#reconnectIntervalMs);
        timer.unref();
        this.#retryTimers.set(id, timer);
    }

    #syncRetryTimers(): void {
        const ids = new Set<string>([...this.#entries.keys(), ...this.#retryTimers.keys()]);
        for (const id of ids) this.#syncRetryTimer(id);
    }

    #set(id: string, next: { status: BackendConnectionStatus; detail?: string }): void {
        const current = this.#entry(id);

        if (current.status === next.status && current.detail === next.detail) return;

        // The reason goes with the status it was for: one left behind makes every later answer look like a change.
        this.#entries.set(id, { ...current, status: next.status, detail: next.detail });

        this.#emit();
    }

    /** What a response says about the connection: an answer connects, a refusal of the credential does not, silence is unreachable. */
    #observe(id: string, response: BackendResponse | BackendBinaryResponse): void {
        if (response.ok) this.#set(id, { status: 'connected' });
        else if (response.status === 401)
            this.#set(id, { status: 'unauthorized', detail: 'The backend refused the credential' });
        else if (response.status === 0 && response.error !== BACKEND_BUSY && response.error !== 'completed_outcome')
            this.#set(id, { status: 'unreachable', detail: describeSilence(response.message) });
    }

    /** The backend answers and only asks to slow down: a working connection stays one. */
    #observeLimit(id: string, { status, message: detail }: BackendLimitedError): void {
        if (this.#entry(id).status !== 'connected') this.#set(id, { status, detail });
    }

    async #target(id: string): Promise<{ target: BackendTarget } | { failure: BackendResponse }> {
        if (id === CLOUD_BACKEND_CONNECTION_ID && this.#cloud && !this.#cloudStored()) {
            return {
                failure: { ok: false, status: 401, error: 'unauthorized', message: SIGNED_OUT_DETAIL },
            };
        }

        const stored = this.#remote(id);
        let token: string | undefined;

        // Always from the durable store, not the cache: an interrupted credential update must refuse every request.
        try {
            token = await this.#secrets.get(id);
        } catch (error) {
            this.#set(id, {
                status: 'unauthorized',
                detail: error instanceof Error ? error.message : 'The credential cannot be read',
            });

            return {
                failure: {
                    ok: false,
                    status: 401,
                    error: 'unauthorized',
                    message: 'The credential cannot be read',
                },
            };
        }

        if (!token) {
            this.#set(id, { status: 'signedOut', detail: SIGNED_OUT_DETAIL });

            return {
                failure: { ok: false, status: 401, error: 'unauthorized', message: SIGNED_OUT_DETAIL },
            };
        }

        this.#tokens.set(id, token);

        if (stored.identityRejected || this.#blocked.has(id)) {
            this.#set(id, { status: 'unauthorized', detail: 'Backend or account identity changed' });
            return { failure: { ok: false, status: 401, error: 'unauthorized' } };
        }
        try {
            const url = stored.ssh ? await this.#tunnels!.open(id, stored.ssh, stored.url) : stored.url;
            const target: BackendTarget = {
                url,
                token,
                ca: stored.ca,
                scope: id,
                ...(stored.ssh && { signal: this.#tunnels!.signal(id) }),
            };
            if (stored.ssh) {
                const identity = await this.#identity(target, 'control');
                if (
                    identity.backendId !== stored.backendId ||
                    identity.principal.kind !== 'client' ||
                    identity.principal.userId !== stored.userId
                ) {
                    this.#blocked.add(id);
                    await this.#store.save({ ...stored, identityRejected: true });
                    this.#disconnect(id);
                    this.#set(id, { status: 'unauthorized', detail: 'Backend or account identity changed' });
                    return { failure: { ok: false, status: 401, error: 'unauthorized' } };
                }
            }
            return { target };
        } catch (error) {
            // The identity check could not be sent because the lane is full: no request goes out, and the status stays.
            if (error instanceof BackendBusyError) {
                return { failure: { ok: false, status: 0, error: BACKEND_BUSY, message: error.message } };
            }

            if (error instanceof BackendCheckError && error.status === 'unauthorized') {
                this.#set(id, { status: 'unauthorized', detail: error.message });
                return { failure: { ok: false, status: 401, error: 'unauthorized', message: error.message } };
            }

            if (error instanceof BackendLimitedError) {
                this.#observeLimit(id, error);
                return { failure: { ok: false, status: 429, error: 'rate_limited', message: error.message } };
            }

            const message = error instanceof Error ? error.message : 'SSH connection failed';
            this.#set(id, { status: 'unreachable', detail: message });
            return { failure: { ok: false, status: 0, error: 'unreachable', message } };
        }
    }

    // ---- leaving

    /** This computer's membership of the connection's backend in the daemon's worker, if any. Throws when the daemon cannot say. */
    async #membership(stored: StoredConnection): Promise<{ machineId: string } | undefined> {
        const daemon = await this.#daemon();
        const unknown = () =>
            new BackendInputError('Start the daemon first: it tells whether this computer is enrolled on the backend');

        if (!daemon) throw unknown();

        let state: { status: number; body: unknown };

        try {
            state = await daemon('GET', '/v1/backend-worker');
        } catch {
            throw unknown();
        }

        const memberships = (state.body as { memberships?: { backendId?: unknown; machineId?: unknown }[] } | null)
            ?.memberships;

        if (state.status !== 200 || !Array.isArray(memberships)) throw unknown();

        const found = memberships.find(m => m.backendId === stored.backendId);

        return typeof found?.machineId === 'string' ? { machineId: found.machineId } : undefined;
    }

    /** `DELETE /v1/machines/:id` with the member credential: true once the backend no longer has the machine (2xx or 404). */
    async #revoke(id: string, machineId: string, lane: BackendLane = 'control'): Promise<boolean> {
        const resolved = await this.#target(id);

        if ('failure' in resolved) return false;

        const response = await this.#call(resolved.target, {
            method: 'DELETE',
            path: `/v1/machines/${encodeURIComponent(machineId)}`,
            lane,
        });

        this.#observe(id, response);

        return response.ok || response.status === 404;
    }

    /**
     * Revokes this computer on the backend, then drops its membership in the daemon. A backend that cannot confirm does not
     * keep this computer connected: the membership goes anyway and the revocation stays pending, so nothing claims it done.
     */
    async #leave(stored: StoredConnection): Promise<BackendConnection> {
        const membership = await this.#membership(stored);
        const machineId = stored.revocationPending?.machineId ?? membership?.machineId;

        if (machineId === undefined) return this.#connection(stored);

        const revoked = await this.#revoke(stored.id, machineId);
        const { revocationPending: _previous, ...rest } = stored;
        const next: StoredConnection = revoked ? rest : { ...rest, revocationPending: { machineId } };

        await this.#store.save(next);

        this.#emit();

        if (membership) {
            const daemon = await this.#daemon();
            const dropped = await daemon?.(
                'DELETE',
                `/v1/backend-worker/memberships/${encodeURIComponent(stored.backendId)}`
            )
                .then(result => result.status === 200)
                .catch(() => false);

            if (!dropped) {
                throw new BackendInputError('This computer could not be disconnected from the backend; try again');
            }
        }

        return this.#connection(next);
    }

    /** A saved revocation is tried again once the backend answers. */
    async #retryRevocation(stored: StoredConnection): Promise<void> {
        if (!stored.revocationPending) return;

        // Pairing again keeps the machine's id: a computer that is a member again was enrolled on purpose, and revoking now
        // would cut that new pairing. The daemon that cannot say waits for the next check.
        const membership = await this.#membership(stored).catch(() => null);

        if (membership === null) return;

        if (membership === undefined && !(await this.#revoke(stored.id, stored.revocationPending.machineId))) return;

        const { revocationPending: _done, ...rest } = stored;

        await this.#store.save(rest);
        this.#emit();
    }

    // ---- checks

    #check(id: string): Promise<void> {
        let running = this.#checks.get(id);

        if (!running) {
            const seq = ++this.#checkSeq;
            const promise = this.#checkNow(id).finally(() => {
                if (this.#checks.get(id)?.seq === seq) this.#checks.delete(id);
                this.#syncRetryTimer(id);
            });
            running = { seq, promise };
            this.#checks.set(id, running);
        }

        return running.promise;
    }

    async #checkNow(id: string): Promise<void> {
        const resolved = await this.#target(id);

        if ('failure' in resolved) return;

        try {
            const identity = await this.#identity(resolved.target, 'background');
            const stored = id === CLOUD_BACKEND_CONNECTION_ID ? this.#cloudStored() : this.#store.get(id);

            if (!stored) return;

            if (stored.ssh) {
                // A tunnel must keep reaching the same backend and member: a mismatch is a quarantine only a removal or edit ends.
                if (
                    identity.backendId !== stored.backendId ||
                    (identity.principal as { userId: string }).userId !== stored.userId
                ) {
                    this.#blocked.add(id);
                    await this.#store.save({ ...stored, identityRejected: true });
                    this.#disconnect(id);
                    this.#set(id, { status: 'unauthorized', detail: 'Backend or account identity changed' });

                    return;
                }
            } else if (identity.backendId !== stored.backendId) {
                this.#set(id, { status: 'unauthorized', detail: 'This address now answers as another backend' });

                return;
            }

            const userId = (identity.principal as { userId: string }).userId;
            const refreshed = identityUserProfile(identity, userId);
            const nextUser = refreshed ?? storedUser(stored);

            if (
                refreshed &&
                (refreshed.name !== stored.userName ||
                    refreshed.email !== stored.userEmail ||
                    !sameAvatar(refreshed.avatar, stored.userAvatar))
            ) {
                await this.#store.save(withResolvedUser(stored, refreshed));
            }

            this.#entries.set(id, {
                ...this.#entry(id),
                backendId: identity.backendId,
                user: nextUser,
            });
            this.#set(id, { status: 'connected' });
            this.#emit();
            void this.#syncOnConnected(id);
            await this.#retryRevocation(stored).catch(error =>
                this.#log(`A pending revocation failed: ${error instanceof Error ? error.message : String(error)}`)
            );
        } catch (error) {
            // Too busy to check now says nothing about the backend: the status stays as it was.
            if (error instanceof BackendBusyError) return;

            if (error instanceof BackendLimitedError) {
                this.#observeLimit(id, error);

                return;
            }

            const { status, detail } = failureOf(error);

            this.#set(id, { status, detail });
        }
    }

    /** `GET /v1/identity`: the credential must be a member's. Throws a `BackendCheckError` that says what to show. */
    async #identity(target: BackendTarget, lane: BackendLane = 'control'): Promise<BackendIdentity> {
        const response = await this.#call(target, { method: 'GET', path: '/v1/identity', timeoutMs: 8000, lane });

        if (!response.ok) {
            if (response.status === 0 && response.error === BACKEND_BUSY) throw new BackendBusyError(response.message);
            if (response.status === 0) throw new BackendCheckError('unreachable', describeSilence(response.message));

            if (response.status === 401 || response.status === 403) {
                throw new BackendCheckError('unauthorized', 'The backend refused the credential');
            }

            if (response.status === 429) throw new BackendLimitedError(response.message);

            // A refused protocol header, or a backend too old for the interactive session the credential's calls go over.
            if (response.error === 'protocol_mismatch') {
                throw new BackendCheckError('unreachable', 'This backend runs another version of Clowdy');
            }

            throw new BackendCheckError('unreachable', 'The address does not answer as a Clowdy backend');
        }

        const identity = response.body as Partial<BackendIdentity> | null;

        if (
            !identity ||
            typeof identity.backendId !== 'string' ||
            identity.protocol !== BACKEND_PROTOCOL_VERSION ||
            typeof identity.principal !== 'object' ||
            identity.principal === null
        ) {
            throw new BackendCheckError('unreachable', 'The address does not answer as a Clowdy backend');
        }

        if (identity.principal.kind !== 'client' || typeof identity.principal.userId !== 'string') {
            throw new BackendCheckError('unauthorized', 'This is not a member credential');
        }

        return identity as BackendIdentity;
    }

    async #resolveUser(target: BackendTarget, identity: BackendIdentity, userId: string): Promise<BackendUser> {
        return identityUserProfile(identity, userId) ?? { id: userId, name: await this.#userName(target, userId) };
    }

    async #userName(target: BackendTarget, userId: string): Promise<string> {
        const response = await this.#call(target, { method: 'GET', path: '/v1/users', timeoutMs: 8000 });

        if (response.ok && Array.isArray(response.body)) {
            const found = (response.body as Partial<BackendUser>[]).find(user => user.id === userId);

            if (typeof found?.name === 'string' && found.name) return found.name;
        }

        return userId;
    }
}

function identityUserProfile(identity: BackendIdentity, userId: string): BackendUser | undefined {
    const user = identity.user;
    if (!user || user.id !== userId || typeof user.name !== 'string' || !user.name) return undefined;
    return {
        id: userId,
        name: user.name,
        ...(user.email !== undefined && { email: user.email }),
        ...(user.avatar !== undefined && { avatar: user.avatar }),
    };
}

function storedUser(stored: StoredConnection): BackendUser {
    return {
        id: stored.userId,
        name: stored.userName ?? stored.userId,
        ...(stored.userEmail !== undefined && { email: stored.userEmail }),
        ...(stored.userAvatar !== undefined && { avatar: stored.userAvatar }),
    };
}

function withResolvedUser(stored: StoredConnection, user: BackendUser): StoredConnection {
    const { userEmail: _e, userAvatar: _a, ...rest } = stored;
    return {
        ...rest,
        userName: user.name,
        ...(user.email !== undefined && { userEmail: user.email }),
        ...(user.avatar !== undefined && { userAvatar: user.avatar }),
    };
}

function sameAvatar(a: BackendUser['avatar'], b: BackendUser['avatar']): boolean {
    return JSON.stringify(a) === JSON.stringify(b);
}

class BackendCheckError extends Error {
    constructor(
        readonly status: BackendConnectionStatus,
        message: string
    ) {
        super(message);
    }
}

/** The account used up its requests for this minute. */
class BackendLimitedError extends BackendCheckError {
    constructor(message = 'Too many requests. Try again in a minute.') {
        super('unreachable', message);
    }
}

/** The check was refused before it was sent: its lane's queue is full. Not a verdict on the backend. */
class BackendBusyError extends Error {}

/** Rate-limit or queue saturation during a workspace target resolution: keep an already-connected target alive. */
class WorkspaceTransientError extends Error {
    readonly transient = true;
}

function failureOf(error: unknown): { status: BackendConnectionStatus; detail: string } {
    return error instanceof BackendCheckError
        ? { status: error.status, detail: error.message }
        : { status: 'unreachable', detail: 'The backend could not be checked' };
}

function describeSilence(message: string | undefined): string {
    return message ? `No answer from the backend (${message})` : 'No answer from the backend';
}
