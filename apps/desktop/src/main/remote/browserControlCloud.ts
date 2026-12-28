import {
    BROWSER_ACTION_TYPES,
    BROWSER_CONTRACT_VERSION,
    type BrowserContext,
    type BrowserHello,
    type BrowserLeaseState,
    type BrowserResult,
    type BrowserResultMessage,
    MAX_REMOTE_BROWSER_ENDED_LEASES,
    MAX_REMOTE_BROWSER_IN_FLIGHT_ACTIONS,
    MAX_REMOTE_BROWSER_LEASES_PER_CONTROLLER,
    REMOTE_BROWSER_CONTROL_MAX_MESSAGE_BYTES,
    REMOTE_BROWSER_CONTROL_MAX_REQUEST_BYTES,
    REMOTE_BROWSER_CONTROL_REST,
    REMOTE_BROWSER_CONTROL_SUBPROTOCOL,
    type RemoteBrowserActionRequest,
    remoteBrowserControlRequestSchema,
    remoteBrowserPlaceKey,
} from '@clowdy/protocol';
import { WebSocket } from 'ws';

import {
    DEFAULT_HEARTBEAT_INTERVAL_MS,
    DEFAULT_HEARTBEAT_TIMEOUT_MS,
    openCloudSocket,
    startCloudHeartbeat,
} from './cloudSocket';

const WS_BUFFERED_LIMIT = REMOTE_BROWSER_CONTROL_MAX_MESSAGE_BYTES + 64 * 1024;

export interface CloudBrowserControlHandlers {
    /** Executes one strictly browser-scoped action against the caller's live routed tab adapter for its bound place. */
    execute(request: RemoteBrowserActionRequest, valid: () => boolean): Promise<BrowserResult | BrowserContext>;
    /** Called when the worker ends a lease so pending work can stop and release control of the tab. */
    endLease?(leaseId: string): void;
    /** Called when the worker updates or clears a lease's call title without reading the page. */
    activity?(leaseId: string, callTitle?: string): void;
    /** Called once when this controller socket closes, is revoked, or aborts. */
    onDisconnect?(reason: string): void;
}

export interface CloudBrowserControlOptions {
    /** Saved backend base URL (`https://...`, or loopback `http://...`). */
    url: string;
    /** Server-issued, approved Desktop client bearer token from main's credential store. */
    token: string;
    /** Target enrolled machine ID on this backend. */
    machineId: string;
    /** Optional pinned PEM CA certificate for a self-signed backend. */
    ca?: string | null;
    /** Browser-scoped handlers invoked for incoming `action`, `end`, and `activity` messages. */
    handlers: CloudBrowserControlHandlers;
    /** Advertised browser action names in `hello` (defaults to `BROWSER_ACTION_TYPES`). */
    actions?: readonly string[];
    /** Advertised browser contract version in `hello` (defaults to `BROWSER_CONTRACT_VERSION`). */
    version?: number;
    /** Optional timeout for the initial WebSocket handshake (defaults to 12s). */
    handshakeTimeoutMs?: number;
    /** Optional heartbeat ping interval for dead-socket detection (defaults to 25s). */
    heartbeatIntervalMs?: number;
    /** Optional heartbeat pong timeout before terminating a silent socket (defaults to 10s). */
    heartbeatTimeoutMs?: number;
}

/**
 * Main-process scoped Desktop browser controller transport over the authenticated Cloud workspace relay.
 *
 * Carries strictly browser-scoped control messages (`hello`, `action`, `result`, `state`, `end`, `activity`)
 * for one enrolled worker peer and one approved Desktop client credential. Never carries host computer-use,
 * never replaces the local `BrowserControl` socket, and never reconnects silently.
 */
export class CloudBrowserControlClient {
    readonly #ws: WebSocket;
    readonly #abort = new AbortController();
    readonly #handlers: CloudBrowserControlHandlers;
    readonly #ended = new Set<string>();
    readonly #activeLeases = new Map<string, { placeKey: string; ended: boolean }>();
    readonly #stopHeartbeat: () => void;
    #inFlightActions = 0;
    #closed = false;

    private constructor(
        ws: WebSocket,
        handlers: CloudBrowserControlHandlers,
        hello: BrowserHello,
        heartbeatIntervalMs: number,
        heartbeatTimeoutMs: number,
        lifetime: AbortSignal
    ) {
        this.#ws = ws;
        this.#handlers = handlers;
        const heartbeat = startCloudHeartbeat(ws, heartbeatIntervalMs, heartbeatTimeoutMs);
        this.#stopHeartbeat = heartbeat.stop;

        const onLifetimeAbort = () => this.close('aborted');
        if (lifetime.aborted) {
            this.close('aborted');
            return;
        }
        lifetime.addEventListener('abort', onLifetimeAbort, { once: true });

        ws.on('message', (data, isBinary) => {
            heartbeat.activity();
            if (this.#closed) return;
            if (isBinary) {
                this.#fail(1003, 'Expected text remote browser control frame');
                return;
            }
            const raw = Buffer.isBuffer(data)
                ? data
                : Array.isArray(data)
                  ? Buffer.concat(data)
                  : Buffer.from(data as ArrayBuffer);
            if (raw.byteLength > REMOTE_BROWSER_CONTROL_MAX_REQUEST_BYTES) {
                this.#fail(1009, 'Remote browser control frame too large');
                return;
            }
            let value: unknown;
            try {
                value = JSON.parse(raw.toString('utf8'));
            } catch {
                this.#fail(1002, 'Malformed remote browser control JSON');
                return;
            }
            const parsed = remoteBrowserControlRequestSchema.safeParse(value);
            if (!parsed.success) {
                this.#fail(1008, 'Disallowed or invalid remote browser control request');
                return;
            }
            const request = parsed.data;
            if (request.type === 'end') {
                const active = this.#activeLeases.get(request.leaseId);
                if (active) {
                    active.ended = true;
                    this.#activeLeases.delete(request.leaseId);
                }
                if (!this.#markEnded(request.leaseId)) return;
                try {
                    this.#handlers.endLease?.(request.leaseId);
                } catch {
                    // Isolate handler failure.
                }
                return;
            }
            if (request.type === 'activity') {
                if (!this.#ended.has(request.leaseId)) {
                    try {
                        this.#handlers.activity?.(request.leaseId, request.callTitle);
                    } catch {
                        // Isolate handler failure.
                    }
                }
                return;
            }
            const { leaseId, actionId } = request;
            if (this.#closed || this.#ws.readyState !== WebSocket.OPEN || this.#ended.has(leaseId)) return;
            const placeKey = remoteBrowserPlaceKey(request.spaceId, request.place);
            let lease = this.#activeLeases.get(leaseId);
            if (lease !== undefined) {
                if (lease.ended) return;
                if (lease.placeKey !== placeKey) {
                    this.#sendResult({ leaseId, actionId, error: 'Browser space changed' });
                    return;
                }
            } else {
                if (this.#activeLeases.size >= MAX_REMOTE_BROWSER_LEASES_PER_CONTROLLER) {
                    this.#fail(1008, 'Too many active remote browser leases');
                    return;
                }
                lease = { placeKey, ended: false };
                this.#activeLeases.set(leaseId, lease);
            }
            if (this.#inFlightActions >= MAX_REMOTE_BROWSER_IN_FLIGHT_ACTIONS) {
                this.#fail(1008, 'Too many concurrent remote browser actions');
                return;
            }
            const boundLease = lease;
            const valid = () =>
                !this.#closed &&
                this.#ws.readyState === WebSocket.OPEN &&
                !boundLease.ended &&
                !this.#ended.has(leaseId);
            this.#inFlightActions++;
            void Promise.resolve()
                .then(() => this.#handlers.execute(request, valid))
                .then(
                    result => {
                        if (!valid()) return;
                        this.#sendResult({ leaseId, actionId, result });
                        if (request.action.type === 'handoff') this.state(leaseId, 'handed_off');
                    },
                    error => {
                        if (!valid()) return;
                        this.#sendResult({
                            leaseId,
                            actionId,
                            error: error instanceof Error ? error.message.slice(0, 2048) : 'Browser action failed',
                        });
                    }
                )
                .catch(() => {
                    this.#fail(1011, 'Remote browser control handler failed');
                })
                .finally(() => {
                    this.#inFlightActions = Math.max(0, this.#inFlightActions - 1);
                });
        });

        ws.once('close', () => {
            lifetime.removeEventListener('abort', onLifetimeAbort);
            this.#teardown('closed');
        });

        ws.on('error', error => {
            lifetime.removeEventListener('abort', onLifetimeAbort);
            this.#teardown(error.message || 'socket_error');
        });

        this.#sendJson(hello);
    }

    static async connect(
        options: CloudBrowserControlOptions,
        lifetime: AbortSignal
    ): Promise<CloudBrowserControlClient> {
        return openCloudSocket(
            {
                url: options.url,
                token: options.token,
                machineId: options.machineId,
                ca: options.ca,
                rest: REMOTE_BROWSER_CONTROL_REST,
                subprotocol: REMOTE_BROWSER_CONTROL_SUBPROTOCOL,
                maxPayload: REMOTE_BROWSER_CONTROL_MAX_REQUEST_BYTES,
                handshakeTimeoutMs: options.handshakeTimeoutMs,
            },
            lifetime,
            ws =>
                new CloudBrowserControlClient(
                    ws,
                    options.handlers,
                    {
                        type: 'hello',
                        version: options.version ?? BROWSER_CONTRACT_VERSION,
                        actions: [...(options.actions ?? BROWSER_ACTION_TYPES)],
                    },
                    options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS,
                    options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS,
                    lifetime
                )
        );
    }

    get signal(): AbortSignal {
        return this.#abort.signal;
    }

    get closed(): boolean {
        return this.#closed;
    }

    state(leaseId: string, state: BrowserLeaseState): boolean {
        if (state === 'ended') {
            const active = this.#activeLeases.get(leaseId);
            if (active) {
                active.ended = true;
                this.#activeLeases.delete(leaseId);
            }
            if (!this.#markEnded(leaseId)) return false;
        }
        return this.#sendJson({ type: 'state', leaseId, state });
    }

    /** Records an ended lease tombstone without eviction; fails closed once the cap is exceeded. */
    #markEnded(leaseId: string): boolean {
        if (this.#ended.has(leaseId)) return true;
        if (this.#ended.size >= MAX_REMOTE_BROWSER_ENDED_LEASES) {
            this.#fail(1008, 'Too many ended remote browser leases');
            return false;
        }
        this.#ended.add(leaseId);
        return true;
    }

    close(reason = 'closed'): void {
        if (this.#closed) return;
        if (this.#ws.readyState === WebSocket.OPEN || this.#ws.readyState === WebSocket.CONNECTING) {
            this.#ws.close(1000, 'Remote browser controller closed');
        }
        this.#teardown(reason);
    }

    #fail(code: number, reason: string): void {
        if (this.#ws.readyState === WebSocket.OPEN || this.#ws.readyState === WebSocket.CONNECTING) {
            this.#ws.close(code, reason);
        }
        this.#teardown(reason);
    }

    #sendResult(message: Omit<BrowserResultMessage, 'type'>): boolean {
        return this.#sendJson({ type: 'result', ...message });
    }

    #sendJson(payload: unknown): boolean {
        if (this.#closed || this.#ws.readyState !== WebSocket.OPEN) return false;
        let json: string;
        try {
            json = JSON.stringify(payload);
        } catch {
            this.#fail(1011, 'Failed to serialize remote browser control message');
            return false;
        }
        if (Buffer.byteLength(json) > REMOTE_BROWSER_CONTROL_MAX_MESSAGE_BYTES) {
            this.#fail(1009, 'Remote browser control message exceeds limit');
            return false;
        }
        if (this.#ws.bufferedAmount > WS_BUFFERED_LIMIT) {
            this.#fail(1013, 'Remote browser control socket backpressured');
            return false;
        }
        try {
            this.#ws.send(json, err => {
                if (err) this.#teardown(err.message || 'send_error');
            });
        } catch (error) {
            this.#teardown(error instanceof Error ? error.message : 'send_error');
            return false;
        }
        return true;
    }

    #teardown(reason: string): void {
        if (this.#closed) return;
        this.#closed = true;
        this.#stopHeartbeat();
        for (const lease of this.#activeLeases.values()) lease.ended = true;
        this.#activeLeases.clear();
        this.#ended.clear();
        if (!this.#abort.signal.aborted) this.#abort.abort(reason);
        try {
            this.#handlers.onDisconnect?.(reason);
        } catch {
            // Isolate teardown callback failure.
        }
    }
}
