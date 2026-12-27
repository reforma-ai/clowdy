import { Duplex } from 'node:stream';
import {
    BACKEND_PROTOCOL_VERSION,
    BROWSER_TUNNEL_CONNECT_TIMEOUT_MS,
    BROWSER_TUNNEL_CREDIT_BATCH,
    BROWSER_TUNNEL_FLOW_WINDOW,
    BROWSER_TUNNEL_MAX_DATA_BYTES,
    BROWSER_TUNNEL_MAX_FLOWS,
    BROWSER_TUNNEL_REST,
    BROWSER_TUNNEL_SESSION_UPLOAD_LIMIT,
    BROWSER_TUNNEL_SUBPROTOCOL,
    BrowserTunnelErrorCode,
    type BrowserTunnelErrorCodeValue,
    type BrowserTunnelFrame,
    decodeBrowserTunnelFrame,
    encodeBrowserTunnelFrame,
    isValidBrowserTunnelHost,
    isValidBrowserTunnelPort,
} from '@clowdy/protocol';
import { WebSocket } from 'ws';

import { type BrowserStreamConnector, openBrowserProxy, type ProxyAuthInfo } from './browserProxy';

const MACHINE_ID = /^[A-Za-z0-9_-]{1,200}$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const WS_BUFFERED_LIMIT = 256 * 1024;
const DEFAULT_OPEN_TIMEOUT_MS = BROWSER_TUNNEL_CONNECT_TIMEOUT_MS + 2000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 10_000;

export class CloudBrowserTunnelError extends Error {
    constructor(
        message: string,
        readonly statusCode?: number,
        readonly body?: string,
        readonly tunnelCode?: BrowserTunnelErrorCodeValue
    ) {
        super(message);
        this.name = 'CloudBrowserTunnelError';
    }
}

export interface CloudBrowserTunnelOptions {
    /** Saved backend base URL (`https://...`, or loopback `http://...`). */
    url: string;
    /** Server-issued, approved Desktop client bearer token from main's credential store. */
    token: string;
    /** Target enrolled machine ID on this backend. */
    machineId: string;
    /** Optional pinned PEM CA certificate for a self-signed backend. */
    ca?: string | null;
    /** Optional timeout for the initial WebSocket handshake (defaults to `connectTimeoutMs`). */
    handshakeTimeoutMs?: number;
    /** Optional connect timeout for individual TCP flow opens. */
    connectTimeoutMs?: number;
    /** Optional heartbeat ping interval for dead-socket detection (defaults to 25s). */
    heartbeatIntervalMs?: number;
    /** Optional heartbeat pong timeout before terminating a silent socket (defaults to 10s). */
    heartbeatTimeoutMs?: number;
}

interface PendingOpen {
    state: 'opening';
    flowId: number;
    timer: ReturnType<typeof setTimeout>;
    cleanupSignal: () => void;
    resolve: (flow: ActiveFlow) => void;
    reject: (error: Error) => void;
}

interface ActiveFlow {
    state: 'open';
    flowId: number;
    duplex: Duplex;
    peerWindow: number;
    sendCredit: number;
    uploadInFlight: number;
    recvAllowed: number;
    recvConsumed: number;
    readQueue: Uint8Array[];
    reading: boolean;
    remoteEnded: boolean;
    remotePushedEof: boolean;
    localEnded: boolean;
    destroyed: boolean;
    earlyError?: Error;
    writeWaiters: Set<() => void>;
    cleanupSignal: () => void;
}

type ClientFlow = PendingOpen | ActiveFlow;

function validateTunnelEndpoint(url: string, machineId: string, token: string): string {
    if (!MACHINE_ID.test(machineId)) throw new CloudBrowserTunnelError('Invalid machine identity');
    if (typeof token !== 'string' || !token.trim() || /[\r\n]/.test(token)) {
        throw new CloudBrowserTunnelError('A valid desktop bearer token is required');
    }
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        throw new CloudBrowserTunnelError('Invalid backend URL');
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
        throw new CloudBrowserTunnelError('Backend URL must not contain credentials, query parameters, or fragments');
    }
    const isHttps = parsed.protocol === 'https:';
    const isLoopbackHttp = parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
    if (!isHttps && !isLoopbackHttp) {
        throw new CloudBrowserTunnelError('A backend URL must use https, or http on loopback only');
    }
    const wsProtocol = isHttps ? 'wss:' : 'ws:';
    const basePath = parsed.pathname.replace(/\/+$/, '');
    return `${wsProtocol}//${parsed.host}${basePath}/v1/machines/${encodeURIComponent(machineId)}/daemon/v1/${BROWSER_TUNNEL_REST}`;
}

/**
 * Sends periodic WebSocket pings (matching the daemon's worker heartbeat pattern) so a half-open
 * connection after sleep or a dropped link terminates promptly instead of stalling until OS TCP timeout.
 */
function startWsHeartbeat(
    ws: WebSocket,
    intervalMs: number,
    timeoutMs: number
): { activity: () => void; stop: () => void } {
    const tickMs = Math.max(1, Math.min(intervalMs, Math.floor(timeoutMs / 2)));
    const sleepGapMs = Math.max(timeoutMs * 2, tickMs * 4);
    let stopped = false;
    let lastActivityAt = Date.now();
    let lastTickAt = lastActivityAt;
    let awaitingPongAt: number | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;

    const activity = () => {
        awaitingPongAt = undefined;
        lastActivityAt = Date.now();
    };

    const fail = () => {
        stop();
        try {
            ws.terminate();
        } catch {
            // Closed already.
        }
    };

    const sendPing = (timestamp: number) => {
        try {
            ws.ping();
            awaitingPongAt = timestamp;
        } catch {
            fail();
        }
    };

    const tick = () => {
        if (stopped || ws.readyState !== WebSocket.OPEN) return;
        const current = Date.now();
        const gap = current - lastTickAt;
        lastTickAt = current;

        if (gap >= sleepGapMs) {
            sendPing(current);
            return;
        }
        if (awaitingPongAt !== undefined) {
            if (current - awaitingPongAt >= timeoutMs) fail();
            return;
        }
        if (current - lastActivityAt >= intervalMs) {
            sendPing(current);
        }
    };

    const stop = () => {
        if (stopped) return;
        stopped = true;
        if (timer !== undefined) clearInterval(timer);
        timer = undefined;
        ws.off('pong', activity);
    };

    ws.on('pong', activity);
    timer = setInterval(tick, tickMs);
    timer.unref?.();
    return { activity, stop };
}

/**
 * One authenticated multiplexed browser-tunnel WebSocket bound to a single backend, account, and worker generation.
 * Never reconnects silently: any WebSocket loss aborts `signal` and destroys all pending and active TCP flows.
 */
export class CloudBrowserTunnelClient {
    readonly #ws: WebSocket;
    readonly #abort = new AbortController();
    readonly #flows = new Map<number, ClientFlow>();
    readonly #sessionUploadWaiters = new Set<() => void>();
    readonly #connectTimeoutMs: number;
    readonly #stopHeartbeat: () => void;
    #nextFlowId = 1;
    #sessionUploadInFlight = 0;
    #closed = false;

    private constructor(
        ws: WebSocket,
        connectTimeoutMs: number,
        heartbeatIntervalMs: number,
        heartbeatTimeoutMs: number,
        lifetime: AbortSignal
    ) {
        this.#ws = ws;
        this.#connectTimeoutMs = connectTimeoutMs;
        const heartbeat = startWsHeartbeat(ws, heartbeatIntervalMs, heartbeatTimeoutMs);
        this.#stopHeartbeat = heartbeat.stop;

        const onLifetimeAbort = () => this.close();
        if (lifetime.aborted) {
            this.close();
            return;
        }
        lifetime.addEventListener('abort', onLifetimeAbort, { once: true });

        ws.on('message', (data, isBinary) => {
            heartbeat.activity();
            if (this.#closed) return;
            if (!isBinary) {
                this.failSession(1003, 'Expected binary browser tunnel frame');
                return;
            }
            const raw = Buffer.isBuffer(data)
                ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
                : Array.isArray(data)
                  ? new Uint8Array(Buffer.concat(data))
                  : new Uint8Array(data as ArrayBuffer);
            const frame = decodeBrowserTunnelFrame(raw);
            if (!frame) {
                this.failSession(1002, 'Malformed browser tunnel frame');
                return;
            }
            this.#handleFrame(frame);
        });

        ws.once('close', () => {
            lifetime.removeEventListener('abort', onLifetimeAbort);
            this.#teardown(new CloudBrowserTunnelError('Cloud browser tunnel closed'));
        });

        ws.on('error', error => {
            lifetime.removeEventListener('abort', onLifetimeAbort);
            this.#teardown(new CloudBrowserTunnelError(error.message));
        });
    }

    static async connect(options: CloudBrowserTunnelOptions, lifetime: AbortSignal): Promise<CloudBrowserTunnelClient> {
        lifetime.throwIfAborted();
        const wsUrl = validateTunnelEndpoint(options.url, options.machineId, options.token);
        const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS;
        const handshakeTimeoutMs = options.handshakeTimeoutMs ?? connectTimeoutMs;
        const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
        const heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;

        return new Promise<CloudBrowserTunnelClient>((resolve, reject) => {
            let settled = false;
            const ws = new WebSocket(wsUrl, [BROWSER_TUNNEL_SUBPROTOCOL], {
                headers: {
                    authorization: `Bearer ${options.token}`,
                    'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
                },
                handshakeTimeout: handshakeTimeoutMs,
                rejectUnauthorized: true,
                ...(options.ca ? { ca: options.ca } : {}),
            });

            const handshakeTimer = setTimeout(() => {
                finish(new CloudBrowserTunnelError('Cloud browser tunnel handshake timed out'));
            }, handshakeTimeoutMs);

            const finish = (err?: Error) => {
                if (settled) return;
                settled = true;
                clearTimeout(handshakeTimer);
                lifetime.removeEventListener('abort', onAbort);
                if (err) {
                    ws.terminate();
                    reject(err);
                } else {
                    resolve(
                        new CloudBrowserTunnelClient(
                            ws,
                            connectTimeoutMs,
                            heartbeatIntervalMs,
                            heartbeatTimeoutMs,
                            lifetime
                        )
                    );
                }
            };

            const onAbort = () => finish(new CloudBrowserTunnelError('Cloud browser tunnel connection aborted'));
            lifetime.addEventListener('abort', onAbort, { once: true });

            ws.once('unexpected-response', (_req, res) => {
                const chunks: Buffer[] = [];
                res.on('data', (chunk: Buffer) => chunks.push(chunk));
                res.on('end', () => {
                    const body = Buffer.concat(chunks).toString('utf8');
                    finish(
                        new CloudBrowserTunnelError(
                            `Cloud relay rejected browser tunnel (${res.statusCode})`,
                            res.statusCode,
                            body
                        )
                    );
                });
                res.on('error', () => {
                    finish(
                        new CloudBrowserTunnelError(
                            `Cloud relay rejected browser tunnel (${res.statusCode})`,
                            res.statusCode
                        )
                    );
                });
            });

            ws.once('error', error => {
                finish(new CloudBrowserTunnelError(error.message));
            });

            ws.once('open', () => {
                if (ws.protocol !== BROWSER_TUNNEL_SUBPROTOCOL) {
                    finish(new CloudBrowserTunnelError('Relay did not negotiate the browser tunnel subprotocol'));
                    return;
                }
                finish();
            });
        });
    }

    get signal(): AbortSignal {
        return this.#abort.signal;
    }

    get closed(): boolean {
        return this.#closed;
    }

    get activeFlowCount(): number {
        return this.#flows.size;
    }

    get sessionUploadInFlight(): number {
        return this.#sessionUploadInFlight;
    }

    /** `BrowserStreamConnector` implementation returning a standard cancellable `Duplex` for one TCP flow. */
    readonly connectStream: BrowserStreamConnector = async (host, port, requestSignal) => {
        if (this.#closed || this.#abort.signal.aborted) {
            throw new CloudBrowserTunnelError('Cloud browser tunnel is closed');
        }
        if (requestSignal.aborted) {
            throw new CloudBrowserTunnelError('Browser stream request aborted');
        }
        if (!isValidBrowserTunnelHost(host) || !isValidBrowserTunnelPort(port)) {
            throw new CloudBrowserTunnelError(
                'Invalid destination host or port',
                undefined,
                undefined,
                BrowserTunnelErrorCode.Denied
            );
        }
        if (this.#flows.size >= BROWSER_TUNNEL_MAX_FLOWS) {
            throw new CloudBrowserTunnelError(
                'Too many concurrent browser tunnel flows',
                undefined,
                undefined,
                BrowserTunnelErrorCode.LimitExceeded
            );
        }

        const flowId = this.#allocateFlowId();
        const active = await new Promise<ActiveFlow>((resolve, reject) => {
            const onAbort = () => {
                const current = this.#flows.get(flowId);
                if (!current || current.state !== 'opening') return;
                clearTimeout(current.timer);
                this.#flows.delete(flowId);
                this.#sendFrame({ type: 'rst', flowId, code: BrowserTunnelErrorCode.Cancelled });
                reject(
                    new CloudBrowserTunnelError(
                        'Browser stream open aborted',
                        undefined,
                        undefined,
                        BrowserTunnelErrorCode.Cancelled
                    )
                );
            };
            requestSignal.addEventListener('abort', onAbort, { once: true });

            const timer = setTimeout(() => {
                const current = this.#flows.get(flowId);
                if (!current || current.state !== 'opening') return;
                current.cleanupSignal();
                this.#flows.delete(flowId);
                this.#sendFrame({ type: 'rst', flowId, code: BrowserTunnelErrorCode.Timeout });
                reject(
                    new CloudBrowserTunnelError(
                        'Browser stream open timed out',
                        undefined,
                        undefined,
                        BrowserTunnelErrorCode.Timeout
                    )
                );
            }, this.#connectTimeoutMs);

            const pending: PendingOpen = {
                state: 'opening',
                flowId,
                timer,
                cleanupSignal: () => requestSignal.removeEventListener('abort', onAbort),
                resolve: flow => {
                    const onPostOpenAbort = () => flow.duplex.destroy(new Error('Browser stream aborted'));
                    if (requestSignal.aborted || flow.destroyed || flow.duplex.destroyed) {
                        flow.duplex.destroy();
                        reject(
                            flow.earlyError ?? new CloudBrowserTunnelError('Cloud browser stream closed before ready')
                        );
                        return;
                    }
                    requestSignal.addEventListener('abort', onPostOpenAbort, { once: true });
                    flow.cleanupSignal = () => requestSignal.removeEventListener('abort', onPostOpenAbort);
                    resolve(flow);
                },
                reject,
            };
            this.#flows.set(flowId, pending);

            if (!this.#sendFrame({ type: 'open', flowId, host, port })) {
                clearTimeout(timer);
                pending.cleanupSignal();
                this.#flows.delete(flowId);
                reject(new CloudBrowserTunnelError('Cloud browser tunnel socket is not open'));
            }
        });

        // If the flow died during the microtask between `OPEN_OK` and `await` resumption, fail connect cleanly
        // instead of handing out an already-destroyed Duplex.
        if (this.#closed || requestSignal.aborted || active.destroyed || active.duplex.destroyed) {
            active.duplex.destroy();
            throw active.earlyError ?? new CloudBrowserTunnelError('Cloud browser stream closed before ready');
        }
        return active.duplex;
    };

    close(): void {
        if (this.#closed) return;
        if (this.#ws.readyState === WebSocket.OPEN || this.#ws.readyState === WebSocket.CONNECTING) {
            this.#ws.close(1000, 'Browser route closed');
        }
        this.#teardown(new CloudBrowserTunnelError('Cloud browser tunnel closed'));
    }

    private failSession(code: number, reason: string): void {
        if (this.#ws.readyState === WebSocket.OPEN || this.#ws.readyState === WebSocket.CONNECTING) {
            this.#ws.close(code, reason);
        }
        this.#teardown(new CloudBrowserTunnelError(reason));
    }

    #allocateFlowId(): number {
        for (let attempts = 0; attempts < BROWSER_TUNNEL_MAX_FLOWS + 16; attempts++) {
            const id = this.#nextFlowId;
            this.#nextFlowId = id >= 0xffffffff ? 1 : id + 1;
            if (!this.#flows.has(id)) return id;
        }
        throw new CloudBrowserTunnelError('No available flow IDs');
    }

    #sendFrame(frame: BrowserTunnelFrame, onSent?: (err?: Error) => void): boolean {
        if (this.#closed || this.#ws.readyState !== WebSocket.OPEN) return false;
        const wire = encodeBrowserTunnelFrame(frame);
        this.#ws.send(wire, { binary: true }, err => {
            onSent?.(err ?? undefined);
            this.#wakeSessionUploadWaiters();
        });
        return true;
    }

    #wakeSessionUploadWaiters(): void {
        if (this.#sessionUploadWaiters.size === 0) return;
        for (const wake of [...this.#sessionUploadWaiters]) wake();
    }

    #wakeFlowWriteWaiters(flow: ActiveFlow): void {
        for (const wake of [...flow.writeWaiters]) wake();
    }

    #drainFlowRead(flow: ActiveFlow): void {
        while (flow.reading && !flow.destroyed && flow.readQueue.length > 0) {
            const chunk = flow.readQueue.shift()!;
            const wantMore = flow.duplex.push(chunk);
            flow.recvConsumed += chunk.byteLength;
            if (!wantMore) flow.reading = false;
        }
        if (!flow.destroyed && flow.recvConsumed > 0) {
            if (
                flow.recvConsumed >= BROWSER_TUNNEL_CREDIT_BATCH ||
                flow.recvAllowed <= BROWSER_TUNNEL_FLOW_WINDOW / 2
            ) {
                const grant = Math.min(flow.recvConsumed, BROWSER_TUNNEL_FLOW_WINDOW - flow.recvAllowed);
                if (grant > 0) {
                    flow.recvConsumed -= grant;
                    flow.recvAllowed += grant;
                    this.#sendFrame({ type: 'credit', flowId: flow.flowId, bytes: grant });
                }
            }
        }
        if (!flow.destroyed && flow.remoteEnded && !flow.remotePushedEof && flow.readQueue.length === 0) {
            flow.remotePushedEof = true;
            flow.duplex.push(null);
            this.#maybeCleanupFlow(flow);
        }
    }

    #maybeCleanupFlow(flow: ActiveFlow): void {
        if (flow.localEnded && flow.remotePushedEof && this.#flows.get(flow.flowId) === flow) {
            flow.cleanupSignal();
            if (flow.uploadInFlight > 0) {
                this.#sessionUploadInFlight = Math.max(0, this.#sessionUploadInFlight - flow.uploadInFlight);
                flow.uploadInFlight = 0;
                this.#wakeSessionUploadWaiters();
            }
            this.#flows.delete(flow.flowId);
        }
    }

    #createFlowDuplex(flowId: number, peerWindow: number): ActiveFlow {
        let flow!: ActiveFlow;

        const duplex = new Duplex({
            allowHalfOpen: true,
            readableHighWaterMark: Math.min(BROWSER_TUNNEL_FLOW_WINDOW, 64 * 1024),
            writableHighWaterMark: Math.min(peerWindow, 64 * 1024),
            read: () => {
                flow.reading = true;
                this.#drainFlowRead(flow);
            },
            write: (chunk: Buffer | string, _encoding, callback) => {
                const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
                const data = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
                let offset = 0;

                const step = () => {
                    if (this.#closed || flow.destroyed) {
                        callback(new Error('Cloud browser flow closed'));
                        return;
                    }
                    while (offset < data.byteLength) {
                        const partLen = Math.min(BROWSER_TUNNEL_MAX_DATA_BYTES, data.byteLength - offset);
                        const canSend =
                            flow.sendCredit >= partLen &&
                            this.#sessionUploadInFlight + partLen <= BROWSER_TUNNEL_SESSION_UPLOAD_LIMIT &&
                            this.#ws.bufferedAmount <= WS_BUFFERED_LIMIT;
                        if (!canSend) {
                            const wake = () => {
                                flow.writeWaiters.delete(wake);
                                this.#sessionUploadWaiters.delete(wake);
                                step();
                            };
                            flow.writeWaiters.add(wake);
                            this.#sessionUploadWaiters.add(wake);
                            return;
                        }
                        const part = data.subarray(offset, offset + partLen);
                        offset += partLen;
                        flow.sendCredit -= partLen;
                        flow.uploadInFlight += partLen;
                        this.#sessionUploadInFlight += partLen;
                        if (
                            !this.#sendFrame({ type: 'data', flowId, data: part }, err => {
                                if (err && !flow.destroyed) duplex.destroy(err);
                            })
                        ) {
                            callback(new Error('Cloud browser tunnel closed during write'));
                            return;
                        }
                    }
                    callback();
                };

                step();
            },
            final: callback => {
                if (this.#closed || flow.destroyed) {
                    callback();
                    return;
                }
                flow.localEnded = true;
                this.#sendFrame({ type: 'eof', flowId });
                this.#maybeCleanupFlow(flow);
                callback();
            },
            destroy: (error, callback) => {
                flow.destroyed = true;
                if (error && !flow.earlyError) flow.earlyError = error;
                flow.cleanupSignal();
                const wasActive = this.#flows.get(flowId) === flow;
                if (wasActive) this.#flows.delete(flowId);
                if (flow.uploadInFlight > 0) {
                    this.#sessionUploadInFlight = Math.max(0, this.#sessionUploadInFlight - flow.uploadInFlight);
                    flow.uploadInFlight = 0;
                    this.#wakeSessionUploadWaiters();
                }
                flow.readQueue.length = 0;
                this.#wakeFlowWriteWaiters(flow);
                if (wasActive && !(flow.localEnded && flow.remotePushedEof) && !this.#closed) {
                    this.#sendFrame({ type: 'rst', flowId, code: BrowserTunnelErrorCode.Cancelled });
                }
                callback(error);
            },
        });

        // Keep a lightweight error guard attached for the stream's full lifetime so errors emitted between
        // `OPEN_OK` and caller attachment, across listener handoffs, or during teardown never trigger an
        // uncaught exception in Electron main, while still delivering every `error` event to caller listeners.
        duplex.on('error', (err: Error) => {
            flow.earlyError ??= err;
        });

        flow = {
            state: 'open',
            flowId,
            duplex,
            peerWindow,
            sendCredit: peerWindow,
            uploadInFlight: 0,
            recvAllowed: BROWSER_TUNNEL_FLOW_WINDOW,
            recvConsumed: 0,
            readQueue: [],
            reading: false,
            remoteEnded: false,
            remotePushedEof: false,
            localEnded: false,
            destroyed: false,
            writeWaiters: new Set(),
            cleanupSignal: () => {},
        };
        return flow;
    }

    #handleFrame(frame: BrowserTunnelFrame): void {
        switch (frame.type) {
            case 'open-ok': {
                const entry = this.#flows.get(frame.flowId);
                if (!entry || entry.state !== 'opening') return;
                clearTimeout(entry.timer);
                entry.cleanupSignal();
                const active = this.#createFlowDuplex(frame.flowId, frame.window);
                this.#flows.set(frame.flowId, active);
                entry.resolve(active);
                return;
            }
            case 'open-err': {
                const entry = this.#flows.get(frame.flowId);
                if (!entry || entry.state !== 'opening') return;
                clearTimeout(entry.timer);
                entry.cleanupSignal();
                this.#flows.delete(frame.flowId);
                entry.reject(
                    new CloudBrowserTunnelError(
                        frame.message || 'Worker refused browser flow',
                        undefined,
                        undefined,
                        frame.code
                    )
                );
                return;
            }
            case 'data': {
                const entry = this.#flows.get(frame.flowId);
                if (!entry || entry.state !== 'open' || entry.destroyed) return;
                if (entry.remoteEnded || frame.data.byteLength > entry.recvAllowed) {
                    this.failSession(1002, 'Browser tunnel flow window violation');
                    return;
                }
                entry.recvAllowed -= frame.data.byteLength;
                entry.readQueue.push(frame.data);
                this.#drainFlowRead(entry);
                return;
            }
            case 'credit': {
                const entry = this.#flows.get(frame.flowId);
                if (!entry || entry.state !== 'open' || entry.destroyed) return;
                if (entry.sendCredit + frame.bytes > entry.peerWindow) {
                    this.failSession(1002, 'Browser tunnel credit overflow');
                    return;
                }
                entry.sendCredit += frame.bytes;
                const released = Math.min(entry.uploadInFlight, frame.bytes);
                entry.uploadInFlight -= released;
                this.#sessionUploadInFlight = Math.max(0, this.#sessionUploadInFlight - released);
                this.#wakeFlowWriteWaiters(entry);
                this.#wakeSessionUploadWaiters();
                return;
            }
            case 'eof': {
                const entry = this.#flows.get(frame.flowId);
                if (!entry || entry.state !== 'open' || entry.destroyed) return;
                entry.remoteEnded = true;
                this.#drainFlowRead(entry);
                return;
            }
            case 'rst': {
                const entry = this.#flows.get(frame.flowId);
                if (!entry) return;
                if (entry.state === 'opening') {
                    clearTimeout(entry.timer);
                    entry.cleanupSignal();
                    this.#flows.delete(frame.flowId);
                    entry.reject(
                        new CloudBrowserTunnelError('Browser flow reset by worker', undefined, undefined, frame.code)
                    );
                } else if (!entry.destroyed) {
                    this.#flows.delete(frame.flowId);
                    const err = new CloudBrowserTunnelError(
                        'Browser flow reset by worker',
                        undefined,
                        undefined,
                        frame.code
                    );
                    entry.earlyError ??= err;
                    entry.duplex.destroy(err);
                }
                return;
            }
            default: {
                // Worker must never send client-only `open` frames.
                this.failSession(1002, 'Unexpected frame type from worker');
            }
        }
    }

    #teardown(error: Error): void {
        if (this.#closed) return;
        this.#closed = true;
        this.#stopHeartbeat();
        this.#abort.abort();
        const entries = [...this.#flows.values()];
        this.#flows.clear();
        this.#sessionUploadInFlight = 0;
        for (const entry of entries) {
            if (entry.state === 'opening') {
                clearTimeout(entry.timer);
                entry.cleanupSignal();
                entry.reject(error);
            } else if (!entry.destroyed) {
                entry.earlyError ??= error;
                entry.duplex.destroy(error);
            }
        }
        this.#wakeSessionUploadWaiters();
    }
}

/**
 * Opens the authenticated Desktop loopback HTTP proxy backed by one versioned Cloud browser-tunnel WebSocket.
 * Mirrors `openSshBrowserProxy`: aborts `signal` and retains the loopback port returning `503` on route loss
 * until `close()` is called after every browser tab in the partition has been fenced.
 */
export async function openCloudBrowserProxy(
    options: CloudBrowserTunnelOptions,
    lifetime: AbortSignal
): Promise<{
    port: number;
    signal: AbortSignal;
    authenticate: (challenge: ProxyAuthInfo) => { username: string; password: string } | undefined;
    close: () => Promise<void>;
}> {
    const closed = new AbortController();
    const routeLifetime = AbortSignal.any([lifetime, closed.signal]);
    routeLifetime.throwIfAborted();

    const tunnel = await CloudBrowserTunnelClient.connect(options, routeLifetime);
    const signal = AbortSignal.any([routeLifetime, tunnel.signal]);
    if (signal.aborted) {
        tunnel.close();
        signal.throwIfAborted();
    }

    let proxy: Awaited<ReturnType<typeof openBrowserProxy>>;
    try {
        proxy = await openBrowserProxy((host, port, requestSignal) =>
            tunnel.connectStream(host, port, AbortSignal.any([signal, requestSignal]))
        );
    } catch (error) {
        tunnel.close();
        throw error;
    }

    if (signal.aborted) {
        tunnel.close();
        await proxy.close();
        signal.throwIfAborted();
    }

    signal.addEventListener('abort', proxy.disable, { once: true });
    return {
        port: proxy.port,
        signal,
        authenticate: proxy.authenticate,
        close: () => {
            closed.abort();
            tunnel.close();
            return proxy.close();
        },
    };
}
