import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
    createServer,
    request as httpRequest,
    type IncomingMessage,
    type Server,
    type ServerResponse,
} from 'node:http';
import { request as httpsRequest } from 'node:https';
import { type Duplex, Transform } from 'node:stream';
import {
    BACKEND_PROTOCOL_VERSION,
    BACKEND_WORKSPACE_LIVE_OPERATIONS,
    type BackendWorkspaceRoute,
    backendWorkspaceBody,
    backendWorkspaceDeadlineMs,
    backendWorkspaceMaxBodyBytes,
    classifyBackendWorkspaceHttpRoute,
    classifyBackendWorkspaceRoute,
    daemonFailureEnvelope,
    type ErrorCode,
    FS_VERSION_HEADER,
    INTERACTIVE_HIGH_WATER_BYTES,
    INTERACTIVE_SUBPROTOCOL,
    isBackendWorkspaceSpaceFolderOperation,
    isTerminalSize,
    MAX_FS_FILE_BYTES,
    MAX_INTERACTIVE_BUFFERED_BYTES,
    MAX_TERMINAL_INPUT_BYTES,
    PROTOCOL_HEADER,
    PROTOCOL_VERSION,
    REMOTE_BROWSER_CONTROL_OPERATION,
    REMOTE_BROWSER_TURN_HEADER,
    REMOTE_BROWSER_TURN_OPERATION,
    REMOTE_BROWSER_TURN_PATH,
    type RemoteBrowserTurn,
    remoteBrowserTurnOf,
    remoteBrowserTurnReplySchema,
    SSH_RELAY_OPERATION,
    supportsWorkspace,
    TERMINAL_SUBPROTOCOL,
    tokenFromTerminalProtocols,
    WORKSPACE_INCOMPATIBLE_ERROR,
    type WorkspaceCapabilities,
    workspaceCapabilitiesOf,
} from '@clowdy/protocol';
import {
    HOSTED_BROWSER_STREAM_MAX_MESSAGE_BYTES,
    HOSTED_BROWSER_STREAM_SUBPROTOCOL,
} from '@clowdy/protocol/hostedBrowserStream';
import { WebSocket, WebSocketServer } from 'ws';

import { probeLoopbackJson } from '../localProcess';
import { type BackendCall, type BackendTarget, callBackend } from './client';

import type { BackendResponse, BackendWorkspaceStatus } from '../../shared/backends';
import type { DaemonAddress } from '../remote/connection';

export interface WorkspaceSelection {
    connectionId: string;
    backendId: string;
    userId: string;
    machineId: string;
}

export type WorkspaceConnectionStatus = BackendWorkspaceStatus;

export interface WorkspaceResolveContext {
    recheck?: boolean;
}

/** Main-only dependency: resolves the selected saved account and its current credential, never renderer input. */
export interface WorkspaceConnectionOptions {
    selection: WorkspaceSelection;
    requiredOperations?: readonly string[];
    resolve: (
        selection: Readonly<WorkspaceSelection>,
        context?: WorkspaceResolveContext
    ) => Promise<BackendTarget | undefined>;
    /** Optional pooled backend caller (e.g. BackendPool background lane); defaults to standalone `callBackend`. */
    probeBackend?: (target: BackendTarget, call: BackendCall) => Promise<BackendResponse>;
    /** Optional live direct loopback SSH tunnel to the same machine's daemon (preferred over backend relay). */
    resolveDirect?: (selection: Readonly<WorkspaceSelection>) => DaemonAddress | undefined;
    /** Optional reservation deadline for Cloud browser turn admission (defaults to 5 s). */
    remoteBrowserTurnTimeoutMs?: number;
    /** Optional retention window for pinned turn retries (defaults to 30 s). */
    pinnedTurnTtlMs?: number;
    /** Optional deadline for buffering a local command body (defaults to 10 s). */
    commandBodyReadTimeoutMs?: number;
    /** Optional cap on concurrent pending command body reads (defaults to 64). */
    maxPendingCommandReads?: number;
    /** Delay before confirming a single failed health probe on a connected target (defaults to 400 ms). */
    confirmDelayMs?: number;
    /** Interval between periodic steady-state health rechecks (defaults to 10 s). */
    recheckIntervalMs?: number;
    /** Interval between upstream WebSocket ping heartbeats on relayed sockets (defaults to 25 s). */
    upstreamPingIntervalMs?: number;
    status?: (status: WorkspaceConnectionStatus) => void;
}

type UpstreamRoute = 'direct' | 'target';

interface ActiveStream {
    controller: AbortController;
    route: UpstreamRoute;
    persistent: boolean;
}

type TargetProbeOutcome =
    | {
          kind: 'ok';
          target: BackendTarget;
          capabilities?: WorkspaceCapabilities;
          operations: readonly string[];
          changed: boolean;
      }
    | {
          kind: 'inconclusive';
          target: BackendTarget;
      }
    | {
          kind: 'unavailable';
          reason: 'offline' | 'revoked' | 'incompatible';
          capabilities?: WorkspaceCapabilities;
      };

type PinnedTurnRoute =
    | {
          readonly route: 'direct';
          readonly direct: Readonly<DaemonAddress>;
          readonly generation: number;
          readonly admission: Promise<string | undefined>;
      }
    | {
          readonly route: 'target';
      };

interface PinnedTurn {
    readonly turn: Readonly<RemoteBrowserTurn>;
    readonly route: PinnedTurnRoute;
    inFlight: number;
    expiresAt: number;
    timer?: ReturnType<typeof setTimeout>;
}

const ID = /^[A-Za-z0-9_-]{1,200}$/;
const FS_WATCH_SUBPROTOCOL = 'clowdy.fs-watch.v1';
const RECHECK_MS = 10_000;
const CONFIRM_DELAY_MS = 400;
const UPSTREAM_PING_INTERVAL_MS = 25_000;
const OFFLINE_RETRY_BASE_MS = 1_000;
const OFFLINE_RETRY_MAX_MS = 30_000;
const MAX_TARGET_PERSISTENT_STREAMS = 16;
const DIRECT_PROBE_TIMEOUT_MS = 4_000;
const DIRECT_PROBE_MAX_BYTES = 16 * 1024;
const DIRECT_AUTH_PROBE_MAX_BYTES = 128 * 1024;
const REMOTE_BROWSER_TURN_TIMEOUT_MS = 5_000;
const PINNED_TURN_TTL_MS = 30_000;
const MAX_PINNED_TURNS = 64;
const COMMAND_BODY_READ_TIMEOUT_MS = 10_000;
const MAX_PENDING_COMMAND_READS = 64;
const MAX_PENDING_COMMAND_BYTES = 16 * 1024 * 1024;
/** Internal desktop-proxy retry counter from HttpTransport, consumed exclusively in main. */
const TURN_ATTEMPT_HEADER = 'x-clowdy-turn-attempt';
const POSITIVE_ATTEMPT = /^[1-9]\d{0,2}$/;

const isLoopbackHost = (host: string) => host === 'localhost' || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host);
const sameDirect = (a: DaemonAddress | undefined, b: DaemonAddress | undefined): boolean =>
    a?.url === b?.url && a?.token === b?.token;
const isTransientResolveError = (error: unknown): boolean =>
    typeof error === 'object' && error !== null && (error as { transient?: unknown }).transient === true;

function sameTurn(a: RemoteBrowserTurn, b: RemoteBrowserTurn): boolean {
    if (a.type !== b.type || a.requestId !== b.requestId || a.chatId !== b.chatId) return false;
    return ('itemId' in a ? a.itemId : undefined) === ('itemId' in b ? b.itemId : undefined);
}

function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'));
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(signal.reason ?? new Error('Aborted'));
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(
            value => {
                signal.removeEventListener('abort', onAbort);
                resolve(value);
            },
            error => {
                signal.removeEventListener('abort', onAbort);
                reject(error);
            }
        );
    });
}

function parseValidBackendUrl(rawUrl: string): URL | undefined {
    try {
        const url = new URL(rawUrl);
        if (
            url.username ||
            url.password ||
            url.pathname !== '/' ||
            url.search ||
            url.hash ||
            (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname)))
        ) {
            return undefined;
        }
        return url;
    } catch {
        return undefined;
    }
}

function sendFailure(res: ServerResponse, status: number, code: ErrorCode, message: string, details?: unknown): void {
    res.writeHead(status, { 'content-type': 'application/json' }).end(
        JSON.stringify(daemonFailureEnvelope(code, message, undefined, details))
    );
}

/**
 * Passes one frame on. Past the high water `from` is not read until `to` has taken what waits: one answer may be over it by itself, so frames right
 * behind a long chat history are no sign of a reader that is stuck. Throws when `to` is closed or far behind.
 */
function relayFrame(from: WebSocket, to: WebSocket, bytes: Buffer, binary: boolean, close: () => void): void {
    if (to.readyState !== WebSocket.OPEN || to.bufferedAmount > MAX_INTERACTIVE_BUFFERED_BYTES)
        throw new Error('The socket does not take frames');
    to.send(bytes, { binary }, error => {
        if (error) close();
        else if (from.isPaused && to.bufferedAmount <= INTERACTIVE_HIGH_WATER_BYTES) from.resume();
    });
    if (to.bufferedAmount > INTERACTIVE_HIGH_WATER_BYTES) from.pause();
}

const RESPONSE_HEADERS = new Set([
    'content-type',
    'content-disposition',
    'cache-control',
    'x-clowdy-version',
    'x-content-type-options',
    'content-security-policy',
    'x-accel-buffering',
]);

export class WorkspaceConnection {
    readonly #selection: Readonly<WorkspaceSelection>;
    readonly #secret = randomBytes(32).toString('hex');
    readonly #wsServer = new WebSocketServer({
        noServer: true,
        clientTracking: false,
        maxPayload: 4 * 1024 * 1024 + 32 * 1024,
        perMessageDeflate: false,
        handleProtocols: protocols => {
            if (protocols.has(INTERACTIVE_SUBPROTOCOL)) return INTERACTIVE_SUBPROTOCOL;
            if (protocols.has(TERMINAL_SUBPROTOCOL)) return TERMINAL_SUBPROTOCOL;
            if (protocols.has(FS_WATCH_SUBPROTOCOL)) return FS_WATCH_SUBPROTOCOL;
            if (protocols.has(HOSTED_BROWSER_STREAM_SUBPROTOCOL)) return HOSTED_BROWSER_STREAM_SUBPROTOCOL;
            return false;
        },
    });
    readonly #streams = new Set<ActiveStream>();
    readonly #pinnedTurns = new Map<string, PinnedTurn>();
    readonly #abort = new AbortController();
    #connected?: AbortController;
    #maintenance?: Promise<void>;
    #operations = new Set<string>();
    #capabilities?: WorkspaceCapabilities;
    #server?: Server;
    #address?: DaemonAddress;
    #target?: BackendTarget;
    #targetIncompatible = false;
    #direct?: DaemonAddress;
    #lastDirect?: DaemonAddress;
    #directGeneration = 0;
    #pendingCommandReads = 0;
    #pendingCommandBytes = 0;
    #timer?: ReturnType<typeof setTimeout>;
    #offlineAttempts = 0;
    #targetOfflineFailures = 0;
    #stopped = false;
    #directRefreshQueued = false;
    #opening?: Promise<void>;
    #starting?: Promise<void>;
    #status: WorkspaceConnectionStatus = 'idle';

    constructor(private readonly options: WorkspaceConnectionOptions) {
        this.#selection = Object.freeze({ ...options.selection });
        if (!Object.values(this.#selection).every(value => ID.test(value)))
            throw new Error('Invalid workspace identity');
    }

    get operations(): readonly string[] {
        return [...this.#operations];
    }

    get selection(): Readonly<WorkspaceSelection> {
        return this.#selection;
    }

    get address(): DaemonAddress | undefined {
        return this.#stopped ? undefined : this.#address;
    }

    get status(): WorkspaceConnectionStatus {
        return this.#status;
    }

    get capabilities(): WorkspaceCapabilities | undefined {
        return this.#capabilities;
    }

    /** Lasts while access stays verified: aborts on revocation, loss of every route and stop. */
    get connectedSignal(): AbortSignal | undefined {
        return this.#connected?.signal;
    }

    get #hasRoute(): boolean {
        return Boolean(this.#direct || this.#target);
    }

    #set(status: WorkspaceConnectionStatus): void {
        this.#status = status;
        if (status === 'connected') this.#connected ??= new AbortController();
        else this.#endConnected();
        this.options.status?.(status);
    }

    #endConnected(): void {
        this.#connected?.abort();
        this.#connected = undefined;
    }

    #targetPersistentCount(): number {
        let count = 0;
        for (const stream of this.#streams) {
            if (stream.route === 'target' && stream.persistent) count++;
        }
        return count;
    }

    #abortStreams(route?: UpstreamRoute): void {
        for (const stream of [...this.#streams]) {
            if (route === undefined || stream.route === route) stream.controller.abort();
        }
    }

    start(): Promise<void> {
        this.#starting ??= this.#start();
        return this.#starting;
    }

    async #start(): Promise<void> {
        if (this.#stopped) throw new Error('Workspace connection disposed');
        if (this.#server) return;
        this.#server = createServer((req, res) => {
            void this.#serve(req, res).catch(() => {
                if (res.headersSent) res.destroy();
                else sendFailure(res, 502, 'unavailable', 'The workspace upstream could not be reached');
            });
        });
        this.#server.on('upgrade', (req, socket, head) => {
            this.#upgrade(req, socket, head);
        });
        await new Promise<void>((resolve, reject) => {
            this.#server!.once('error', reject);
            this.#server!.listen(0, '127.0.0.1', resolve);
        });
        if (this.#stopped) {
            await new Promise<void>(resolve => this.#server!.close(() => resolve()));
            return;
        }
        const bound = this.#server.address();
        if (!bound || typeof bound === 'string') throw new Error('Workspace listener unavailable');
        this.#address = { url: `http://127.0.0.1:${bound.port}`, token: this.#secret };
        await this.reconnect();
    }

    reconnect(): Promise<void> {
        if (this.#stopped || this.#status === 'revoked' || this.#hasRoute) return Promise.resolve();
        this.#offlineAttempts = 0;
        clearTimeout(this.#timer);
        return this.#openOnce();
    }

    /** Re-evaluates direct SSH tunnel preference when a tunnel opens, changes port, or closes. */
    refreshDirect(): void {
        if (this.#stopped || this.#status === 'revoked') return;
        if (this.#opening || this.#maintenance) {
            this.#directRefreshQueued = true;
            return;
        }
        if (this.#hasRoute) void this.#revalidate();
        else void this.reconnect();
    }

    #clearDirect(direct: DaemonAddress | undefined): void {
        if (sameDirect(this.#direct, direct)) this.#direct = undefined;
    }

    async #probeDirect(direct: DaemonAddress | undefined): Promise<DaemonAddress | undefined> {
        if (!direct?.token || this.#stopped) return undefined;
        const url = parseValidBackendUrl(direct.url);
        if (!url || url.protocol !== 'http:' || !isLoopbackHost(url.hostname)) return undefined;
        const port = Number(url.port || 80);
        if (!Number.isInteger(port) || port <= 0 || port > 65535) return undefined;
        const host = url.hostname.replace(/^\[|\]$/g, '');
        const headers = {
            authorization: `Bearer ${direct.token}`,
            [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
        };
        // Both reads must pass before using the route; neither response is needed to issue the other.
        const [health, auth] = await Promise.all([
            probeLoopbackJson({
                host,
                port,
                path: '/v1/health',
                headers,
                timeoutMs: DIRECT_PROBE_TIMEOUT_MS,
                signal: this.#abort.signal,
                maxBytes: DIRECT_PROBE_MAX_BYTES,
                acceptStatus: status => status >= 200 && status < 300,
            }),
            // Health is public: the bearer and worker membership still need their own authenticated read.
            probeLoopbackJson({
                host,
                port,
                path: '/v1/backend-worker',
                headers,
                timeoutMs: DIRECT_PROBE_TIMEOUT_MS,
                signal: this.#abort.signal,
                maxBytes: DIRECT_AUTH_PROBE_MAX_BYTES,
                acceptStatus: status => status >= 200 && status < 300,
            }),
        ]);
        if (!health || health.ok !== true) return undefined;
        if (health.protocol !== undefined && health.protocol !== PROTOCOL_VERSION) return undefined;
        if (typeof health.machineId === 'string' && health.machineId !== this.#selection.machineId) return undefined;
        if (typeof health.backendId === 'string' && health.backendId !== this.#selection.backendId) return undefined;
        if (!auth) return undefined;
        if (Array.isArray(auth.memberships)) {
            const matched = auth.memberships.some(
                (item: unknown) =>
                    typeof item === 'object' &&
                    item !== null &&
                    (item as { backendId?: unknown }).backendId === this.#selection.backendId &&
                    (item as { machineId?: unknown }).machineId === this.#selection.machineId
            );
            if (!matched) return undefined;
        }
        return { url: direct.url, token: direct.token };
    }

    #openOnce(): Promise<void> {
        this.#opening ??= this.#open().finally(() => {
            this.#opening = undefined;
        });
        return this.#opening;
    }

    #tunnelPath(rest: string): string {
        return `/v1/machines/${this.#selection.machineId}/daemon/v1/${rest}`;
    }

    async #probeTarget(existingTarget?: BackendTarget): Promise<TargetProbeOutcome> {
        let current: BackendTarget | undefined;
        try {
            current = await this.options.resolve(this.#selection, existingTarget ? { recheck: true } : undefined);
        } catch (error) {
            if (existingTarget && isTransientResolveError(error)) {
                return { kind: 'inconclusive', target: existingTarget };
            }
            return { kind: 'unavailable', reason: 'offline' };
        }
        if (this.#stopped) return { kind: 'unavailable', reason: 'offline' };
        if (!current?.token || !parseValidBackendUrl(current.url)) {
            return { kind: 'unavailable', reason: 'revoked' };
        }

        let active: BackendTarget = { ...current };
        if (existingTarget) {
            if (current.token !== existingTarget.token || current.ca !== existingTarget.ca) {
                return { kind: 'unavailable', reason: 'revoked' };
            }
            if (current.url !== existingTarget.url) {
                const prevUrl = parseValidBackendUrl(existingTarget.url);
                const nextUrl = parseValidBackendUrl(current.url);
                const loopbackPortChange =
                    prevUrl !== undefined &&
                    nextUrl !== undefined &&
                    prevUrl.protocol === 'http:' &&
                    nextUrl.protocol === 'http:' &&
                    isLoopbackHost(prevUrl.hostname) &&
                    isLoopbackHost(nextUrl.hostname);
                if (!loopbackPortChange) {
                    return { kind: 'unavailable', reason: 'revoked' };
                }
                active = { ...current };
            } else {
                active = existingTarget;
            }
        }

        const probe = this.options.probeBackend ?? callBackend;
        let result: BackendResponse;
        try {
            result = await probe(
                { ...active, signal: this.#abort.signal },
                { method: 'GET', path: this.#tunnelPath('health'), lane: 'background' }
            );
        } catch {
            return { kind: 'unavailable', reason: 'offline' };
        }
        if (!result.ok) {
            if (existingTarget && (result.status === 429 || (result.status === 0 && result.error === 'busy'))) {
                return { kind: 'inconclusive', target: existingTarget };
            }
            return {
                kind: 'unavailable',
                reason: [401, 403, 404].includes(result.status)
                    ? 'revoked'
                    : result.error === WORKSPACE_INCOMPATIBLE_ERROR
                      ? 'incompatible'
                      : 'offline',
            };
        }
        const capabilities = workspaceCapabilitiesOf(result.body);
        if (!supportsWorkspace(result.body, this.options.requiredOperations, capabilities)) {
            return { kind: 'unavailable', reason: 'incompatible', capabilities };
        }
        const operations = capabilities?.operations ?? BACKEND_WORKSPACE_LIVE_OPERATIONS;
        const revisionChanged = this.#capabilities?.revision !== capabilities?.revision;
        const operationsChanged =
            this.#operations.size !== operations.length || operations.some(op => !this.#operations.has(op));
        return {
            kind: 'ok',
            target: active,
            capabilities,
            operations,
            changed: revisionChanged || operationsChanged,
        };
    }

    #applyProbeOutcomes(
        prevTarget: BackendTarget | undefined,
        prevDirect: DaemonAddress | undefined,
        targetOutcome: TargetProbeOutcome,
        nextDirect: DaemonAddress | undefined
    ): void {
        if (this.#stopped) return;
        this.#targetIncompatible = targetOutcome.kind === 'unavailable' && targetOutcome.reason === 'incompatible';

        // Access revocation or machine removal on the backend fails closed across all routes.
        if (targetOutcome.kind === 'unavailable' && targetOutcome.reason === 'revoked') {
            this.#targetOfflineFailures = 0;
            this.#lose('revoked');
            return;
        }

        // Only two consecutive offline probes drop an active Cloud route; an inconclusive probe clears the streak and backs off to the normal recheck interval.
        let effectiveTargetOutcome = targetOutcome;
        let confirmPending = false;
        if (
            prevTarget !== undefined &&
            targetOutcome.kind === 'unavailable' &&
            targetOutcome.reason === 'offline' &&
            this.#targetOfflineFailures === 0
        ) {
            this.#targetOfflineFailures = 1;
            effectiveTargetOutcome = { kind: 'inconclusive', target: prevTarget };
            confirmPending = true;
        } else {
            this.#targetOfflineFailures = 0;
        }

        const directHealthy = nextDirect !== undefined;

        if (effectiveTargetOutcome.kind === 'unavailable' && !directHealthy) {
            if (effectiveTargetOutcome.reason === 'incompatible') {
                this.#capabilities = effectiveTargetOutcome.capabilities;
            }
            this.#lose(effectiveTargetOutcome.reason);
            return;
        }

        // Only abort streams whose own upstream route became unavailable or changed address.
        if (effectiveTargetOutcome.kind === 'unavailable') {
            if (prevTarget) this.#abortStreams('target');
        } else if (prevTarget && prevTarget.url !== effectiveTargetOutcome.target.url) {
            this.#abortStreams('target');
        }

        if (prevDirect && !sameDirect(prevDirect, nextDirect)) {
            this.#abortStreams('direct');
        }

        // Channels the desktop opens itself, so it has to hear when the device begins or stops to offer one.
        const offered = () =>
            ([REMOTE_BROWSER_CONTROL_OPERATION, SSH_RELAY_OPERATION] as const)
                .filter(operation => this.#target && this.#capabilities?.operations.includes(operation))
                .join();
        const before = offered();
        if (effectiveTargetOutcome.kind === 'ok') {
            this.#target = effectiveTargetOutcome.target;
            this.#capabilities = effectiveTargetOutcome.capabilities;
            this.#operations = new Set(effectiveTargetOutcome.operations);
        } else if (effectiveTargetOutcome.kind === 'inconclusive') {
            this.#target = effectiveTargetOutcome.target;
        } else {
            this.#target = undefined;
            this.#capabilities =
                effectiveTargetOutcome.reason === 'incompatible' ? effectiveTargetOutcome.capabilities : undefined;
            this.#operations = new Set();
        }
        if (nextDirect && !sameDirect(this.#lastDirect, nextDirect)) {
            this.#directGeneration++;
            this.#lastDirect = { url: nextDirect.url, token: nextDirect.token };
        }
        this.#direct = sameDirect(this.#direct, nextDirect) ? this.#direct : nextDirect;
        this.#offlineAttempts = 0;
        if (this.#status !== 'connected' || before !== offered()) {
            this.#set('connected');
        }
        this.#schedule(confirmPending ? (this.options.confirmDelayMs ?? CONFIRM_DELAY_MS) : undefined);
    }

    async #open(): Promise<void> {
        if (this.#status !== 'incompatible') this.#set('connecting');
        do {
            this.#directRefreshQueued = false;
            const prevTarget = this.#target;
            const prevDirect = this.#direct;
            try {
                const [targetOutcome, nextDirect] = await Promise.all([
                    this.#probeTarget(prevTarget),
                    this.#probeDirect(this.options.resolveDirect?.(this.#selection)),
                ]);
                if (this.#stopped) return;
                this.#applyProbeOutcomes(prevTarget, prevDirect, targetOutcome, nextDirect);
            } catch {
                if (!this.#stopped) this.#lose('offline');
            }
        } while (!this.#stopped && this.#status !== 'revoked' && this.#directRefreshQueued);
    }

    #revalidate(): Promise<void> {
        this.#maintenance ??= this.#maintain().finally(() => {
            this.#maintenance = undefined;
        });
        return this.#maintenance;
    }

    #schedule(overrideDelayMs?: number): void {
        clearTimeout(this.#timer);
        if (this.#stopped || this.#status === 'revoked') return;
        const connected = this.#hasRoute;
        const delay =
            overrideDelayMs !== undefined
                ? overrideDelayMs
                : connected
                  ? (this.options.recheckIntervalMs ?? RECHECK_MS)
                  : Math.min(OFFLINE_RETRY_MAX_MS, OFFLINE_RETRY_BASE_MS * 2 ** Math.min(this.#offlineAttempts, 5));
        if (!connected) this.#offlineAttempts++;
        this.#timer = setTimeout(() => {
            void this.#revalidate();
        }, delay);
        this.#timer.unref();
    }

    async #maintain(): Promise<void> {
        do {
            this.#directRefreshQueued = false;
            if (!this.#hasRoute) {
                await this.#openOnce();
                continue;
            }
            const prevTarget = this.#target;
            const prevDirect = this.#direct;
            try {
                const [targetOutcome, nextDirect] = await Promise.all([
                    this.#probeTarget(prevTarget),
                    this.#probeDirect(this.options.resolveDirect?.(this.#selection)),
                ]);
                if (this.#stopped) return;
                this.#applyProbeOutcomes(prevTarget, prevDirect, targetOutcome, nextDirect);
            } catch {
                if (!this.#stopped) this.#lose('offline');
            }
        } while (!this.#stopped && this.#status !== 'revoked' && this.#directRefreshQueued);
    }

    #lose(status: 'offline' | 'revoked' | 'incompatible'): void {
        this.#target = undefined;
        this.#targetOfflineFailures = 0;
        this.#targetIncompatible = status === 'incompatible';
        this.#direct = undefined;
        this.#operations = new Set();
        if (status === 'revoked') {
            this.#clearPinnedTurns();
            this.#lastDirect = undefined;
            this.#directGeneration++;
        }
        if (status !== 'incompatible') this.#capabilities = undefined;
        this.#abortStreams();
        this.#set(status);
        this.#schedule();
    }

    #clearPinnedTurns(): void {
        for (const entry of this.#pinnedTurns.values()) {
            if (entry.timer !== undefined) clearTimeout(entry.timer);
        }
        this.#pinnedTurns.clear();
    }

    #deletePinnedTurn(requestId: string, entry: PinnedTurn): void {
        if (entry.timer !== undefined) {
            clearTimeout(entry.timer);
            entry.timer = undefined;
        }
        if (this.#pinnedTurns.get(requestId) === entry) this.#pinnedTurns.delete(requestId);
    }

    #schedulePinnedExpiry(requestId: string, entry: PinnedTurn): void {
        if (entry.timer !== undefined) clearTimeout(entry.timer);
        const ttl = this.options.pinnedTurnTtlMs ?? PINNED_TURN_TTL_MS;
        entry.expiresAt = Date.now() + ttl;
        entry.timer = setTimeout(() => {
            entry.timer = undefined;
            if (entry.inFlight === 0) this.#deletePinnedTurn(requestId, entry);
        }, ttl);
        entry.timer.unref();
    }

    #pruneExpiredPinnedTurns(): void {
        const now = Date.now();
        for (const [id, entry] of this.#pinnedTurns) {
            if (entry.inFlight === 0 && entry.expiresAt <= now) this.#deletePinnedTurn(id, entry);
        }
    }

    async #reserveRemoteBrowserTurn(turn: RemoteBrowserTurn, target: BackendTarget): Promise<string | undefined> {
        const timeoutMs = this.options.remoteBrowserTurnTimeoutMs ?? REMOTE_BROWSER_TURN_TIMEOUT_MS;
        let response: BackendResponse;
        try {
            response = await callBackend(
                { ...target, signal: this.#abort.signal },
                {
                    method: 'POST',
                    path: this.#tunnelPath(REMOTE_BROWSER_TURN_PATH.slice(4)),
                    body: turn,
                    timeoutMs,
                }
            );
        } catch {
            return undefined;
        }
        if (!response.ok) {
            if (response.status === 401 || response.status === 403) void this.#revalidate();
            return undefined;
        }
        const parsed = remoteBrowserTurnReplySchema.safeParse(response.body);
        return parsed.success ? parsed.data.admissionId : undefined;
    }

    #readCommandBody(
        req: IncomingMessage,
        res: ServerResponse,
        maxBodyBytes: number,
        signal: AbortSignal,
        onBytes: (delta: number) => boolean
    ): Promise<Buffer | undefined> {
        if (req.destroyed || res.destroyed || signal.aborted) return Promise.resolve(undefined);
        const timeoutMs = this.options.commandBodyReadTimeoutMs ?? COMMAND_BODY_READ_TIMEOUT_MS;
        return new Promise<Buffer | undefined>(resolve => {
            const chunks: Buffer[] = [];
            let bytes = 0;
            let settled = false;
            const timer = setTimeout(() => {
                if (!res.headersSent) {
                    sendFailure(res, 408, 'invalid', 'Command request body timed out');
                } else {
                    res.destroy();
                }
                req.destroy();
                finish(undefined);
            }, timeoutMs);
            timer.unref();
            const finish = (value: Buffer | undefined) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                req.off('data', onData);
                req.off('end', onEnd);
                req.off('error', onAbort);
                req.off('aborted', onAbort);
                signal.removeEventListener('abort', onAbort);
                resolve(value);
            };
            const onAbort = () => finish(undefined);
            const onEnd = () => finish(Buffer.concat(chunks, bytes));
            const onData = (chunk: Buffer | string) => {
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                bytes += buf.length;
                if (bytes > maxBodyBytes) {
                    if (!res.headersSent) {
                        sendFailure(res, 413, 'invalid', 'Request body exceeds the maximum allowed size', {
                            reason: 'too_large',
                        });
                    } else {
                        res.destroy();
                    }
                    req.resume();
                    finish(undefined);
                    return;
                }
                if (!onBytes(buf.length)) {
                    if (!res.headersSent) {
                        sendFailure(res, 429, 'unavailable', 'Too many pending command uploads', { reason: 'busy' });
                    } else {
                        res.destroy();
                    }
                    req.destroy();
                    finish(undefined);
                    return;
                }
                chunks.push(buf);
            };
            req.on('data', onData);
            req.once('end', onEnd);
            req.once('error', onAbort);
            req.once('aborted', onAbort);
            signal.addEventListener('abort', onAbort, { once: true });
        });
    }

    #maxBodyBytesFor(operation: BackendWorkspaceRoute['operation'], viaDirect: boolean): number {
        if (viaDirect && operation === 'fs-write') return MAX_FS_FILE_BYTES;
        return backendWorkspaceMaxBodyBytes(operation);
    }

    async #serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
        const supplied = Buffer.from(req.headers.authorization ?? '');
        const expected = Buffer.from(`Bearer ${this.#secret}`);
        const origin = req.headers.origin;
        const host = new URL(this.#address!.url).host;
        if (req.method === 'OPTIONS') {
            const method = req.headers['access-control-request-method'];
            const path = req.url ?? '';
            const route =
                classifyBackendWorkspaceHttpRoute(method, path) ??
                classifyBackendWorkspaceRoute(method, path, 'websocket');
            const requested = String(req.headers['access-control-request-headers'] ?? '')
                .toLowerCase()
                .split(',')
                .map(v => v.trim())
                .filter(Boolean);
            const allowedPreflightHeaders =
                route?.operation === 'workspace-command'
                    ? [
                          'authorization',
                          'content-type',
                          'if-match',
                          'if-none-match',
                          'last-event-id',
                          PROTOCOL_HEADER,
                          TURN_ATTEMPT_HEADER,
                      ]
                    : ['authorization', 'content-type', 'if-match', 'if-none-match', 'last-event-id', PROTOCOL_HEADER];
            if (
                req.headers.host !== host ||
                origin !== 'app://clowdy' ||
                !route ||
                route.operation === REMOTE_BROWSER_TURN_OPERATION ||
                !requested.every(name => allowedPreflightHeaders.includes(name))
            ) {
                res.writeHead(403).end();
                return;
            }
            res.writeHead(204, {
                'access-control-allow-origin': origin,
                'access-control-allow-methods': route.method,
                'access-control-allow-headers': requested.join(', '),
                'access-control-expose-headers': FS_VERSION_HEADER,
                vary: 'Origin',
            }).end();
            return;
        }
        if (
            req.headers.host !== host ||
            (origin !== undefined && origin !== 'app://clowdy') ||
            supplied.length !== expected.length ||
            !timingSafeEqual(supplied, expected)
        ) {
            res.writeHead(403).end();
            return;
        }
        if (origin) {
            res.setHeader('access-control-allow-origin', origin);
            res.setHeader('access-control-expose-headers', FS_VERSION_HEADER);
            res.setHeader('vary', 'Origin');
        }
        if (req.headers[REMOTE_BROWSER_TURN_HEADER] !== undefined) {
            sendFailure(res, 400, 'invalid', 'Admission header is managed by the workspace connection');
            return;
        }
        const raw = req.url ?? '';
        const basePath = raw.split('?')[0] ?? '';
        // `HttpTransport` probes `GET /v1/interactive` (without WS upgrade) to classify `403` revoked vs `503` offline.
        if (basePath === '/v1/interactive' && req.method === 'GET') {
            if (this.#status === 'revoked') {
                res.writeHead(403).end();
            } else if (!this.#hasRoute) {
                sendFailure(res, 503, 'unavailable', 'The workspace is currently unavailable');
            } else {
                res.writeHead(426).end();
            }
            return;
        }
        const route = classifyBackendWorkspaceHttpRoute(req.method, raw);
        if (
            !route ||
            route.operation === REMOTE_BROWSER_TURN_OPERATION ||
            !(BACKEND_WORKSPACE_LIVE_OPERATIONS as readonly string[]).includes(route.operation)
        ) {
            sendFailure(res, 400, 'invalid', 'Unsupported workspace route');
            return;
        }
        const spaceFolderSetup = isBackendWorkspaceSpaceFolderOperation(route.operation);
        // These operations need the backend's current Space authorization as well as the machine owner credential.
        if (
            spaceFolderSetup &&
            this.#status !== 'revoked' &&
            (!this.#target || !this.#capabilities || !this.#operations.has(route.operation))
        ) {
            await (this.#maintenance ?? this.#opening ?? this.#revalidate());
            if (res.destroyed || this.#stopped) return;
        }
        if (spaceFolderSetup && this.#status === 'revoked') {
            sendFailure(res, 403, 'unauthorized', 'Access to this device was revoked');
            return;
        }
        // The streamed viewer must open, control, and close the tab in the same worker scope as its stream.
        const streamedBrowser =
            route.operation === 'hosted-browser' && new URLSearchParams(route.target.split('?')[1]).has('stream');
        let direct =
            spaceFolderSetup || streamedBrowser || route.operation === 'hosted-browser-target'
                ? undefined
                : this.#direct;
        let target = this.#target;
        let viaDirect = direct !== undefined;
        const bodyKind = backendWorkspaceBody(route.operation);
        const maxBodyBytes = this.#maxBodyBytesFor(route.operation, viaDirect);
        if (Number(req.headers['content-length'] ?? 0) > maxBodyBytes) {
            sendFailure(res, 413, 'invalid', 'Request body exceeds the maximum allowed size', { reason: 'too_large' });
            return;
        }

        const persistent = route.transport === 'sse';
        if (!viaDirect && persistent && this.#targetPersistentCount() >= MAX_TARGET_PERSISTENT_STREAMS) {
            sendFailure(res, 429, 'unavailable', 'Too many active workspace streams', { reason: 'busy' });
            return;
        }
        const deadlineMs = backendWorkspaceDeadlineMs(route.operation) + 10_000;
        const controller = new AbortController();
        const streamEntry: ActiveStream = { controller, route: viaDirect ? 'direct' : 'target', persistent };
        this.#streams.add(streamEntry);
        const abort = () => controller.abort();
        res.once('close', abort);

        let deadline: ReturnType<typeof setTimeout> | undefined;
        const clearDeadline = () => {
            if (deadline !== undefined) {
                clearTimeout(deadline);
                deadline = undefined;
            }
        };
        res.once('close', () => {
            clearDeadline();
            this.#streams.delete(streamEntry);
        });

        let bufferedBody: Buffer | undefined;
        let admissionId: string | undefined;
        let releasePinned: (() => void) | undefined;
        let releaseCommandRead: (() => void) | undefined;

        if (route.operation === 'workspace-command') {
            const maxPendingReads = this.options.maxPendingCommandReads ?? MAX_PENDING_COMMAND_READS;
            if (this.#pendingCommandReads >= maxPendingReads) {
                sendFailure(res, 429, 'unavailable', 'Too many pending command uploads', { reason: 'busy' });
                return;
            }
            this.#pendingCommandReads++;
            let accountedBytes = 0;
            let readReleased = false;
            releaseCommandRead = () => {
                if (readReleased) return;
                readReleased = true;
                this.#pendingCommandReads = Math.max(0, this.#pendingCommandReads - 1);
                this.#pendingCommandBytes = Math.max(0, this.#pendingCommandBytes - accountedBytes);
            };
            res.once('close', releaseCommandRead);
            bufferedBody = await this.#readCommandBody(req, res, maxBodyBytes, controller.signal, delta => {
                if (this.#pendingCommandBytes + delta > MAX_PENDING_COMMAND_BYTES) return false;
                this.#pendingCommandBytes += delta;
                accountedBytes += delta;
                return true;
            });
            if (!bufferedBody) {
                releaseCommandRead();
                if (!res.destroyed && !res.headersSent) {
                    sendFailure(res, 503, 'unavailable', 'The workspace is currently unavailable');
                }
                return;
            }
            let turn: RemoteBrowserTurn | undefined;
            try {
                turn = remoteBrowserTurnOf(JSON.parse(bufferedBody.toString('utf8')));
            } catch {
                turn = undefined;
            }
            if (turn) {
                const rawAttempt = req.headers[TURN_ATTEMPT_HEADER];
                let attempt = 1;
                if (rawAttempt !== undefined) {
                    if (typeof rawAttempt !== 'string' || !POSITIVE_ATTEMPT.test(rawAttempt)) {
                        releaseCommandRead();
                        sendFailure(res, 400, 'invalid', 'Invalid turn attempt header');
                        return;
                    }
                    attempt = Number(rawAttempt);
                }

                this.#pruneExpiredPinnedTurns();
                let pinned = this.#pinnedTurns.get(turn.requestId);
                if (pinned) {
                    if (!sameTurn(pinned.turn, turn)) {
                        releaseCommandRead();
                        sendFailure(res, 409, 'conflict', 'Conflicting command for the same request ID');
                        return;
                    }
                } else {
                    // A delayed automatic retry after pin expiry must fail closed rather than switching transports or re-reserving.
                    if (attempt > 1) {
                        releaseCommandRead();
                        sendFailure(
                            res,
                            503,
                            'unavailable',
                            'The workspace connection for this turn is no longer available'
                        );
                        return;
                    }
                    const initialDirect = this.#direct;
                    const initialTarget = this.#target;
                    if (!initialDirect && !initialTarget) {
                        releaseCommandRead();
                        sendFailure(res, 503, 'unavailable', 'The workspace is currently unavailable');
                        return;
                    }
                    if (!initialDirect && initialTarget && !this.#operations.has(route.operation)) {
                        releaseCommandRead();
                        sendFailure(res, 501, 'unavailable', 'This workspace does not support this operation', {
                            reason: 'unsupported',
                        });
                        return;
                    }
                    if (this.#pinnedTurns.size >= MAX_PINNED_TURNS) {
                        releaseCommandRead();
                        sendFailure(res, 429, 'unavailable', 'Too many pending turn commands', { reason: 'busy' });
                        return;
                    }
                    if (initialDirect) {
                        const directSnapshot = Object.freeze({ url: initialDirect.url, token: initialDirect.token });
                        const canReserve =
                            initialTarget !== undefined &&
                            this.#capabilities?.operations.includes(REMOTE_BROWSER_TURN_OPERATION) === true;
                        pinned = {
                            turn: Object.freeze({ ...turn }),
                            route: {
                                route: 'direct',
                                direct: directSnapshot,
                                generation: this.#directGeneration,
                                admission: canReserve
                                    ? this.#reserveRemoteBrowserTurn(turn, initialTarget)
                                    : Promise.resolve(undefined),
                            },
                            inFlight: 0,
                            expiresAt: 0,
                        };
                    } else {
                        pinned = {
                            turn: Object.freeze({ ...turn }),
                            route: { route: 'target' },
                            inFlight: 0,
                            expiresAt: 0,
                        };
                    }
                    this.#pinnedTurns.set(turn.requestId, pinned);
                }

                if (pinned.timer !== undefined) {
                    clearTimeout(pinned.timer);
                    pinned.timer = undefined;
                }
                pinned.inFlight++;
                const activePinned = pinned;
                const pinnedId = turn.requestId;
                let released = false;
                releasePinned = () => {
                    if (released) return;
                    released = true;
                    activePinned.inFlight = Math.max(0, activePinned.inFlight - 1);
                    if (activePinned.inFlight === 0 && this.#pinnedTurns.get(pinnedId) === activePinned) {
                        this.#schedulePinnedExpiry(pinnedId, activePinned);
                    }
                };
                res.once('close', releasePinned);

                if (activePinned.route.route === 'direct') {
                    streamEntry.route = 'direct';
                    try {
                        admissionId = await awaitWithSignal(activePinned.route.admission, controller.signal);
                    } catch {
                        releasePinned();
                        if (!res.destroyed) {
                            if (res.headersSent) res.destroy();
                            else sendFailure(res, 503, 'unavailable', 'The direct workspace connection changed');
                        }
                        return;
                    }
                    if (this.#stopped || res.destroyed || controller.signal.aborted) {
                        releasePinned();
                        return;
                    }
                    if (
                        (!sameDirect(this.#direct, activePinned.route.direct) ||
                            this.#directGeneration !== activePinned.route.generation) &&
                        this.#status !== 'revoked' &&
                        this.#directGeneration === activePinned.route.generation &&
                        sameDirect(this.options.resolveDirect?.(this.#selection), activePinned.route.direct)
                    ) {
                        try {
                            await awaitWithSignal(
                                this.#maintenance ?? this.#opening ?? this.#revalidate(),
                                controller.signal
                            );
                        } catch {
                            releasePinned();
                            if (!res.destroyed) {
                                if (res.headersSent) res.destroy();
                                else sendFailure(res, 503, 'unavailable', 'The direct workspace connection changed');
                            }
                            return;
                        }
                        if (this.#stopped || res.destroyed || controller.signal.aborted) {
                            releasePinned();
                            return;
                        }
                    }
                    if (
                        !sameDirect(this.#direct, activePinned.route.direct) ||
                        this.#directGeneration !== activePinned.route.generation
                    ) {
                        releasePinned();
                        sendFailure(res, 503, 'unavailable', 'The direct workspace connection changed');
                        return;
                    }
                    direct = activePinned.route.direct;
                    target = undefined;
                    viaDirect = true;
                } else {
                    streamEntry.route = 'target';
                    direct = undefined;
                    target = this.#target;
                    viaDirect = false;
                    admissionId = undefined;
                    if (!target) {
                        releasePinned();
                        sendFailure(res, 503, 'unavailable', 'The workspace is currently unavailable');
                        return;
                    }
                    if (!this.#operations.has(route.operation)) {
                        releasePinned();
                        sendFailure(res, 501, 'unavailable', 'This workspace does not support this operation', {
                            reason: 'unsupported',
                        });
                        return;
                    }
                }
            } else {
                direct = this.#direct;
                target = this.#target;
                viaDirect = direct !== undefined;
                streamEntry.route = viaDirect ? 'direct' : 'target';
            }
        }

        if (!releasePinned) {
            const unsupportedSpaceFolderSetup =
                spaceFolderSetup && (this.#targetIncompatible || (target && !this.#capabilities));
            const unsupportedHostedStream =
                streamedBrowser && target && !this.#capabilities?.operations.includes('hosted-browser-stream');
            const unsupportedHostedTarget =
                route.operation === 'hosted-browser-target' &&
                target &&
                !this.#capabilities?.operations.includes('hosted-browser-target');
            if (
                unsupportedSpaceFolderSetup ||
                unsupportedHostedStream ||
                unsupportedHostedTarget ||
                (!viaDirect && target && !this.#operations.has(route.operation))
            ) {
                sendFailure(
                    res,
                    501,
                    'unavailable',
                    spaceFolderSetup
                        ? 'This device does not support folder setup'
                        : 'This workspace does not support this operation',
                    {
                        reason: 'unsupported',
                    }
                );
                return;
            }
            if (!direct && !target) {
                sendFailure(
                    res,
                    503,
                    'unavailable',
                    spaceFolderSetup
                        ? 'The Cloud connection for folder setup is unavailable'
                        : 'The workspace is currently unavailable',
                    spaceFolderSetup ? { reason: 'device_unavailable' } : undefined
                );
                return;
            }
        }

        const buildHeaders = (
            useDirect: boolean,
            activeDirect: DaemonAddress | undefined,
            activeTarget: BackendTarget | undefined,
            turnAdmission: string | undefined,
            bodyLength: number | undefined
        ): Record<string, string> => {
            const headers: Record<string, string> = {
                authorization: `Bearer ${useDirect ? activeDirect!.token : activeTarget!.token}`,
                ...(useDirect
                    ? { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) }
                    : { 'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION) }),
                ...(useDirect && turnAdmission ? { [REMOTE_BROWSER_TURN_HEADER]: turnAdmission } : {}),
            };
            for (const name of ['if-match', 'if-none-match', 'last-event-id', 'content-type']) {
                const value = req.headers[name];
                if (typeof value === 'string') headers[name] = value;
            }
            if (bodyKind === 'json') headers['content-type'] = 'application/json';
            else if (bodyKind === 'bytes' && !headers['content-type'])
                headers['content-type'] = 'application/octet-stream';
            if (bodyLength !== undefined) headers['content-length'] = String(bodyLength);
            return headers;
        };

        const dispatch = (
            useDirect: boolean,
            activeDirect: DaemonAddress | undefined,
            activeTarget: BackendTarget | undefined,
            pipeBody: boolean,
            bodyBuffer: Buffer | undefined,
            turnAdmission: string | undefined
        ) => {
            streamEntry.route = useDirect ? 'direct' : 'target';
            const url = new URL(useDirect ? activeDirect!.url : activeTarget!.url);
            const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
            const upstream = send(
                url,
                {
                    method: route.method,
                    path: useDirect ? route.target : this.#tunnelPath(route.target.slice(4)),
                    headers: buildHeaders(useDirect, activeDirect, activeTarget, turnAdmission, bodyBuffer?.length),
                    ca: useDirect ? undefined : (activeTarget!.ca ?? undefined),
                    signal: controller.signal,
                },
                answer => {
                    clearDeadline();
                    res.statusCode = answer.statusCode ?? 502;
                    for (const [name, value] of Object.entries(answer.headers)) {
                        if (RESPONSE_HEADERS.has(name) && value !== undefined) res.setHeader(name, value);
                    }
                    if (
                        answer.statusCode === 401 ||
                        answer.statusCode === 403 ||
                        (route.operation === 'health' && answer.statusCode === 404)
                    ) {
                        if (
                            useDirect &&
                            (answer.statusCode === 401 || (route.operation === 'health' && answer.statusCode === 404))
                        ) {
                            this.#clearDirect(activeDirect);
                        }
                        void this.#revalidate();
                    }
                    if (route.transport === 'http')
                        res.setTimeout(Math.max(60_000, deadlineMs + 5000), () => res.destroy());
                    answer.on('error', () => res.destroy());
                    answer.pipe(res);
                }
            );
            clearDeadline();
            deadline = setTimeout(abort, deadlineMs);
            deadline.unref();
            upstream.on('error', (error: NodeJS.ErrnoException) => {
                const abortedByLocal = controller.signal.aborted || error?.name === 'AbortError';
                if (!this.#stopped && !abortedByLocal) {
                    if (useDirect) {
                        this.#clearDirect(activeDirect);
                        void this.#revalidate();
                        const fallback = this.#target;
                        const canFallback =
                            !res.headersSent &&
                            bodyKind === 'none' &&
                            fallback !== undefined &&
                            this.#operations.has(route.operation) &&
                            (!persistent || this.#targetPersistentCount() < MAX_TARGET_PERSISTENT_STREAMS);
                        if (canFallback) {
                            dispatch(false, undefined, fallback, false, undefined, undefined);
                            return;
                        }
                    } else if (this.#target === activeTarget && error?.code === 'ECONNREFUSED') {
                        void this.#revalidate();
                    }
                }
                clearDeadline();
                if (res.headersSent) res.destroy();
                else sendFailure(res, 502, 'unavailable', 'The workspace upstream could not be reached');
            });

            if (bodyBuffer !== undefined) {
                releaseCommandRead?.();
                upstream.end(bodyBuffer);
            } else if (pipeBody) {
                let bytes = 0;
                const capped = new Transform({
                    transform(chunk: Buffer, _encoding, callback) {
                        bytes += chunk.length;
                        if (bytes > maxBodyBytes) {
                            if (!res.headersSent) {
                                sendFailure(res, 413, 'invalid', 'Request body exceeds the maximum allowed size', {
                                    reason: 'too_large',
                                });
                            } else {
                                res.destroy();
                            }
                            controller.abort();
                            callback(new Error('Tunnel body exceeds its limit'));
                            return;
                        }
                        callback(null, chunk);
                    },
                });
                capped.on('error', abort);
                req.on('error', abort);
                req.on('aborted', abort);
                controller.signal.addEventListener('abort', () => capped.destroy(), { once: true });
                req.pipe(capped).pipe(upstream);
            } else {
                upstream.end();
            }
        };

        dispatch(
            viaDirect,
            direct,
            target,
            bodyKind !== 'none' && bufferedBody === undefined,
            bufferedBody,
            admissionId
        );
    }

    #upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
        const token = req.headers.authorization?.startsWith('Bearer ')
            ? req.headers.authorization.slice(7)
            : tokenFromTerminalProtocols(req.headers['sec-websocket-protocol'] ?? null);
        const supplied = Buffer.from(token ?? '');
        const expected = Buffer.from(this.#secret);
        const route = classifyBackendWorkspaceRoute(req.method, req.url ?? '', 'websocket');
        const initialDirect = this.#direct;
        const initialTarget = this.#target;
        const hostedStream = route?.operation === 'hosted-browser-stream';
        const canDirect = initialDirect !== undefined && !hostedStream;
        const canTarget =
            initialTarget !== undefined &&
            route !== null &&
            this.#operations.has(route.operation) &&
            (!hostedStream || this.#capabilities?.operations.includes('hosted-browser-stream') === true) &&
            this.#targetPersistentCount() < MAX_TARGET_PERSISTENT_STREAMS;
        if (
            this.#stopped ||
            !this.#address ||
            req.headers.host !== new URL(this.#address.url).host ||
            (req.headers.origin !== undefined && req.headers.origin !== 'app://clowdy') ||
            supplied.length !== expected.length ||
            !timingSafeEqual(supplied, expected) ||
            !route ||
            (!canDirect && !canTarget)
        ) {
            socket.destroy();
            return;
        }
        const protocols = hostedStream
            ? [HOSTED_BROWSER_STREAM_SUBPROTOCOL]
            : route.operation === 'interactive'
              ? [INTERACTIVE_SUBPROTOCOL]
              : route.operation === 'fs-watch-socket'
                ? [FS_WATCH_SUBPROTOCOL]
                : TERMINAL_SUBPROTOCOL;
        const abort = new AbortController();
        const streamEntry: ActiveStream = {
            controller: abort,
            route: canDirect ? 'direct' : 'target',
            persistent: true,
        };
        this.#streams.add(streamEntry);

        let activeUpstream: WebSocket | undefined;
        let local: WebSocket | undefined;
        let ended = false;
        const close = () => {
            if (ended) return;
            ended = true;
            this.#streams.delete(streamEntry);
            abort.signal.removeEventListener('abort', close);
            activeUpstream?.terminate();
            local?.terminate();
            socket.destroy();
        };
        abort.signal.addEventListener('abort', close, { once: true });
        socket.on('error', close);
        socket.once('close', close);

        const connectUpstream = (
            useDirect: boolean,
            direct: DaemonAddress | undefined,
            target: BackendTarget | undefined
        ) => {
            streamEntry.route = useDirect ? 'direct' : 'target';
            const upstream = new WebSocket(
                new URL(
                    useDirect ? route.target : this.#tunnelPath(route.target.slice(4)),
                    useDirect ? direct!.url : target!.url
                )
                    .toString()
                    .replace(/^http/, 'ws'),
                protocols,
                {
                    headers: {
                        authorization: `Bearer ${useDirect ? direct!.token : target!.token}`,
                        ...(useDirect
                            ? { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) }
                            : { 'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION) }),
                    },
                    ca: useDirect ? undefined : (target!.ca ?? undefined),
                    maxPayload: 4 * 1024 * 1024 + 32 * 1024,
                    perMessageDeflate: false,
                    handshakeTimeout: 15_000,
                }
            );
            activeUpstream = upstream;
            let opened = false;
            let fallenBack = false;
            let heartbeat: ReturnType<typeof setInterval> | undefined;
            const stopHeartbeat = () => {
                if (heartbeat !== undefined) {
                    clearInterval(heartbeat);
                    heartbeat = undefined;
                }
            };

            const tryFallbackFromDirect = (): boolean => {
                if (!useDirect || opened || fallenBack || ended || socket.destroyed) return false;
                this.#clearDirect(direct);
                void this.#revalidate();
                const fallback = this.#target;
                if (
                    !fallback ||
                    !this.#operations.has(route.operation) ||
                    this.#targetPersistentCount() >= MAX_TARGET_PERSISTENT_STREAMS
                ) {
                    return false;
                }
                fallenBack = true;
                stopHeartbeat();
                upstream.terminate();
                connectUpstream(false, undefined, fallback);
                return true;
            };

            upstream.on('error', (error: NodeJS.ErrnoException) => {
                stopHeartbeat();
                if (fallenBack) return;
                const abortedByLocal = ended || abort.signal.aborted || socket.destroyed;
                if (!this.#stopped && !abortedByLocal) {
                    if (useDirect) {
                        if (tryFallbackFromDirect()) return;
                        this.#clearDirect(direct);
                        void this.#revalidate();
                    } else if (this.#target === target && error?.code === 'ECONNREFUSED') {
                        void this.#revalidate();
                    }
                }
                close();
            });
            upstream.on('close', () => {
                stopHeartbeat();
                if (!fallenBack) close();
            });
            upstream.on('unexpected-response', (_request, response) => {
                stopHeartbeat();
                response.destroy();
                if (fallenBack) return;
                const abortedByLocal = ended || abort.signal.aborted || socket.destroyed;
                if (!this.#stopped && !abortedByLocal) {
                    if (useDirect && tryFallbackFromDirect()) return;
                    if (useDirect) this.#clearDirect(direct);
                    void this.#revalidate();
                }
                close();
            });
            upstream.once('open', () => {
                if (fallenBack) {
                    upstream.terminate();
                    return;
                }
                opened = true;
                const stillValid = useDirect
                    ? sameDirect(this.#direct, direct)
                    : this.#target === target && this.#operations.has(route.operation);
                if (ended || !stillValid) {
                    close();
                    return;
                }
                if (!useDirect) {
                    heartbeat = setInterval(() => {
                        if (!ended && upstream.readyState === WebSocket.OPEN) {
                            try {
                                upstream.ping();
                            } catch {
                                stopHeartbeat();
                                close();
                            }
                        }
                    }, this.options.upstreamPingIntervalMs ?? UPSTREAM_PING_INTERVAL_MS);
                    heartbeat.unref();
                }
                try {
                    this.#wsServer.handleUpgrade(req, socket, head, client => {
                        local = client;
                        client.on('error', close);
                        client.on('close', close);
                        client.on('message', (data, binary) => {
                            try {
                                const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
                                if (route.operation === 'terminal-stream') {
                                    if (!binary) {
                                        if (bytes.length > 1024) throw new Error();
                                        const msg = JSON.parse(bytes.toString('utf8'));
                                        if (
                                            msg.type !== 'resize' ||
                                            Object.keys(msg).length !== 3 ||
                                            !isTerminalSize(msg.cols, msg.rows)
                                        )
                                            throw new Error();
                                    }
                                    if (bytes.length > MAX_TERMINAL_INPUT_BYTES) throw new Error();
                                } else if (route.operation === 'fs-watch-socket') {
                                    throw new Error();
                                } else if (
                                    hostedStream &&
                                    (binary || bytes.length > HOSTED_BROWSER_STREAM_MAX_MESSAGE_BYTES)
                                ) {
                                    throw new Error();
                                }
                                relayFrame(client, upstream, bytes, binary, close);
                            } catch {
                                close();
                            }
                        });
                        upstream.on('message', (data, binary) => {
                            try {
                                const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
                                if (route.operation === 'terminal-stream' && !binary) {
                                    const msg = JSON.parse(bytes.toString('utf8'));
                                    if (
                                        !(
                                            msg.type === 'screen' &&
                                            typeof msg.screen === 'string' &&
                                            isTerminalSize(msg.cols, msg.rows) &&
                                            ['running', 'exited'].includes(msg.state)
                                        ) &&
                                        !(msg.type === 'busy' && typeof msg.busy === 'boolean') &&
                                        !(msg.type === 'exit' && Number.isInteger(msg.exitCode))
                                    )
                                        throw new Error();
                                }
                                relayFrame(upstream, client, bytes, binary, close);
                            } catch {
                                close();
                            }
                        });
                    });
                } catch {
                    close();
                }
            });
        };

        connectUpstream(canDirect, initialDirect, initialTarget);
    }

    async stop(): Promise<void> {
        if (this.#stopped) return;
        this.#stopped = true;
        this.#directRefreshQueued = false;
        this.#abort.abort();
        this.#endConnected();
        clearTimeout(this.#timer);
        this.#clearPinnedTurns();
        this.#abortStreams();
        this.#target = undefined;
        this.#direct = undefined;
        this.#lastDirect = undefined;
        this.#directGeneration++;
        this.#operations = new Set();
        this.#capabilities = undefined;
        this.#address = undefined;
        this.#server?.closeAllConnections();
        await Promise.all([
            new Promise<void>(resolve => (this.#server ? this.#server.close(() => resolve()) : resolve())),
            this.#opening,
            this.#starting,
            this.#maintenance,
        ]);
        this.#set('idle');
    }
}
