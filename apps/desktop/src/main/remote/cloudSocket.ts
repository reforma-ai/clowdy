import { BACKEND_PROTOCOL_VERSION } from '@clowdy/protocol';
import { WebSocket } from 'ws';

const MACHINE_ID = /^[A-Za-z0-9_-]{1,200}$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 12_000;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000;
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 10_000;
const MAX_ERROR_BODY_BYTES = 16 * 1024;

export class CloudSocketError extends Error {
    constructor(
        message: string,
        readonly statusCode?: number,
        readonly body?: string
    ) {
        super(message);
        this.name = 'CloudSocketError';
    }
}

export interface CloudSocketOptions {
    /** Saved backend base URL (`https://...`, or loopback `http://...`). */
    url: string;
    /** Server-issued, approved Desktop client bearer token from main's credential store. */
    token: string;
    /** Target enrolled machine ID on this backend. */
    machineId: string;
    /** Optional pinned PEM CA certificate for a self-signed backend. */
    ca?: string | null;
    /** The device's route, after `/v1/`. */
    rest: string;
    subprotocol: string;
    maxPayload: number;
    handshakeTimeoutMs?: number;
}

function socketUrl({ url, machineId, token, rest }: CloudSocketOptions): string {
    if (!MACHINE_ID.test(machineId)) throw new CloudSocketError('Invalid machine identity');
    if (typeof token !== 'string' || !token.trim() || /[\r\n]/.test(token)) {
        throw new CloudSocketError('A valid desktop bearer token is required');
    }
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        throw new CloudSocketError('Invalid backend URL');
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
        throw new CloudSocketError('Backend URL must not contain credentials, query parameters, or fragments');
    }
    const isHttps = parsed.protocol === 'https:';
    if (!isHttps && !(parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()))) {
        throw new CloudSocketError('A backend URL must use https, or http on loopback only');
    }
    const basePath = parsed.pathname.replace(/\/+$/, '');
    return `${isHttps ? 'wss:' : 'ws:'}//${parsed.host}${basePath}/v1/machines/${encodeURIComponent(machineId)}/daemon/v1/${rest}`;
}

/** Opens an authenticated socket to one enrolled device through its backend. `attach` takes it over as it opens, before the first message can arrive. */
export async function openCloudSocket<T>(
    options: CloudSocketOptions,
    lifetime: AbortSignal,
    attach: (ws: WebSocket) => T
): Promise<T> {
    lifetime.throwIfAborted();
    const url = socketUrl(options);
    const handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
        let settled = false;
        const ws = new WebSocket(url, [options.subprotocol], {
            headers: {
                authorization: `Bearer ${options.token}`,
                'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
            },
            handshakeTimeout: handshakeTimeoutMs,
            maxPayload: options.maxPayload,
            perMessageDeflate: false,
            rejectUnauthorized: true,
            ...(options.ca ? { ca: options.ca } : {}),
        });
        const finish = (error?: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            lifetime.removeEventListener('abort', onAbort);
            if (error) {
                ws.terminate();
                reject(error);
            } else resolve(attach(ws));
        };
        const timer = setTimeout(
            () => finish(new CloudSocketError('The device channel handshake timed out')),
            handshakeTimeoutMs
        );
        const onAbort = () => finish(new CloudSocketError('The device channel was aborted'));
        lifetime.addEventListener('abort', onAbort, { once: true });

        ws.once('unexpected-response', (_req, res) => {
            const chunks: Buffer[] = [];
            let total = 0;
            const refuse = (body?: string) =>
                finish(
                    new CloudSocketError(
                        `The backend refused the device channel (${res.statusCode})`,
                        res.statusCode,
                        body
                    )
                );
            res.on('data', (chunk: Buffer) => {
                if (total >= MAX_ERROR_BODY_BYTES) return;
                const take = chunk.subarray(0, MAX_ERROR_BODY_BYTES - total);
                chunks.push(take);
                total += take.byteLength;
            });
            res.on('end', () => refuse(Buffer.concat(chunks).toString('utf8')));
            res.on('error', () => refuse());
        });
        ws.once('error', error => finish(new CloudSocketError(error.message)));
        ws.once('open', () =>
            finish(
                ws.protocol === options.subprotocol
                    ? undefined
                    : new CloudSocketError('The backend did not agree on the device channel')
            )
        );
    });
}

/** Pings a quiet socket and ends one that does not answer. A gap in the ticks is a computer that slept, which gets one more ping. */
export function startCloudHeartbeat(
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
