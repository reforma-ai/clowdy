import {
    BACKEND_PROTOCOL_VERSION,
    BROWSER_TUNNEL_REST,
    BROWSER_TUNNEL_SESSION_UPLOAD_LIMIT,
    BROWSER_TUNNEL_SUBPROTOCOL,
} from '@clowdy/protocol';
import { BrowserTunnelMux } from '@clowdy/protocol/browserTunnelMux';
import { WebSocket } from 'ws';

import { openBrowserProxy, type ProxyAuthInfo } from './browserProxy';

import type { Duplex } from 'node:stream';

const MACHINE_ID = /^[A-Za-z0-9_-]{1,200}$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const WS_BUFFERED_LIMIT = 256 * 1024;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 12_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 10_000;

export class CloudBrowserTunnelError extends Error {
    constructor(
        message: string,
        readonly statusCode?: number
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
    /** Optional timeout for the initial WebSocket handshake. */
    handshakeTimeoutMs?: number;
    /** Optional heartbeat ping interval for dead-socket detection (defaults to 25s). */
    heartbeatIntervalMs?: number;
    /** Optional heartbeat pong timeout before terminating a silent socket (defaults to 10s). */
    heartbeatTimeoutMs?: number;
}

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

/** One authenticated tunnel. It never reconnects: a lost WebSocket ends its flows and aborts `signal`. */
export interface CloudBrowserTunnel {
    signal: AbortSignal;
    open: (host: string, port: number) => Duplex;
    close: () => void;
}

export async function connectCloudBrowserTunnel(
    options: CloudBrowserTunnelOptions,
    lifetime: AbortSignal
): Promise<CloudBrowserTunnel> {
    lifetime.throwIfAborted();
    const ws = new WebSocket(
        validateTunnelEndpoint(options.url, options.machineId, options.token),
        [BROWSER_TUNNEL_SUBPROTOCOL],
        {
            headers: {
                authorization: `Bearer ${options.token}`,
                'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
            },
            rejectUnauthorized: true,
            ...(options.ca ? { ca: options.ca } : {}),
        }
    );
    await handshake(ws, options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS, lifetime);

    const lost = new AbortController();
    const heartbeat = startWsHeartbeat(
        ws,
        options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS,
        options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS
    );
    const close = (code = 1000, reason = 'Browser route closed') => {
        if (lost.signal.aborted) return;
        heartbeat.stop();
        lifetime.removeEventListener('abort', leave);
        ws.close(code, reason);
        mux.close();
        lost.abort();
    };
    const leave = () => close();
    const mux = new BrowserTunnelMux(
        {
            send: frame => {
                if (ws.readyState === WebSocket.OPEN) ws.send(frame, { binary: true }, () => mux.drain());
            },
            ready: () => ws.bufferedAmount <= WS_BUFFERED_LIMIT,
        },
        { violation: reason => close(1002, reason), sendLimit: BROWSER_TUNNEL_SESSION_UPLOAD_LIMIT }
    );
    ws.on('message', (data, isBinary) => {
        heartbeat.activity();
        if (isBinary && Buffer.isBuffer(data)) mux.receive(data);
        else close(1003, 'Expected binary browser tunnel frame');
    });
    ws.on('close', leave);
    ws.on('error', leave);
    lifetime.addEventListener('abort', leave, { once: true });
    return { signal: lost.signal, open: (host, port) => mux.open(host, port), close: leave };
}

/** Settles when the relay accepts the socket. A refusal keeps its status, which tells a stale route from a lost one. */
function handshake(ws: WebSocket, timeoutMs: number, lifetime: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        const finish = (error?: CloudBrowserTunnelError) => {
            clearTimeout(timer);
            lifetime.removeEventListener('abort', aborted);
            if (!error) return resolve();
            reject(error);
            ws.terminate();
        };
        const aborted = () => finish(new CloudBrowserTunnelError('Cloud browser tunnel connection aborted'));
        const timer = setTimeout(
            () => finish(new CloudBrowserTunnelError('Cloud browser tunnel handshake timed out')),
            timeoutMs
        );
        lifetime.addEventListener('abort', aborted, { once: true });
        ws.once('unexpected-response', (_request, response) => {
            response.resume();
            finish(
                new CloudBrowserTunnelError(
                    `Cloud relay rejected browser tunnel (${response.statusCode})`,
                    response.statusCode
                )
            );
        });
        // Stays attached: a socket that is terminated before it opened reports that as an error.
        ws.on('error', error => finish(new CloudBrowserTunnelError(error.message)));
        ws.once('open', () =>
            finish(
                ws.protocol === BROWSER_TUNNEL_SUBPROTOCOL
                    ? undefined
                    : new CloudBrowserTunnelError('Relay did not negotiate the browser tunnel subprotocol')
            )
        );
    });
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

    const tunnel = await connectCloudBrowserTunnel(options, routeLifetime);
    const signal = AbortSignal.any([routeLifetime, tunnel.signal]);
    if (signal.aborted) {
        tunnel.close();
        signal.throwIfAborted();
    }

    let proxy: Awaited<ReturnType<typeof openBrowserProxy>>;
    try {
        proxy = await openBrowserProxy(async (host, port) => tunnel.open(host, port));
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
