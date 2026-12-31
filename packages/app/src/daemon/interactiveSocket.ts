import {
    INTERACTIVE_CLOSE,
    INTERACTIVE_LIMITS,
    INTERACTIVE_SOCKET_PATH,
    INTERACTIVE_SUBPROTOCOL,
    INTERACTIVE_VERSION,
    isSlowRead,
    PROTOCOL_VERSION,
    terminalTokenProtocol,
} from '@clowdy/protocol';

import { type FeedStatusListener, TransportError, type TransportFailure } from './transport';

import type {
    ClowdyEvent,
    InteractiveErrorCode,
    InteractiveLane,
    InteractiveLimits,
    InteractiveMethod,
    InteractiveServerFrame,
} from '@clowdy/protocol';

/** The part of a browser `WebSocket` the session uses; tests hand in their own. */
export interface SocketLike {
    readonly readyState: number;
    /** Bytes handed to `send` and not yet written to the network; a browser `WebSocket` keeps it, a double may leave it out. */
    readonly bufferedAmount?: number;
    onopen: ((event: unknown) => void) | null;
    onmessage: ((event: { data: unknown }) => void) | null;
    onclose: ((event: { code: number; reason: string }) => void) | null;
    onerror: ((event: unknown) => void) | null;
    send(data: string): void;
    close(code?: number, reason?: string): void;
}

export type OpenSocket = (url: string, protocols: string[]) => SocketLike;

export const openBrowserSocket: OpenSocket = (url, protocols) => new WebSocket(url, protocols) as unknown as SocketLike;

export interface InteractiveAddress {
    /** The daemon's HTTP base, `http://127.0.0.1:4310`. */
    url: string;
    token: string;
}

export interface InteractiveRequestInit {
    lane: InteractiveLane;
    method: InteractiveMethod;
    /** Path and query, `/v1/...`. */
    path: string;
    body?: unknown;
    timeoutMs?: number;
    signal?: AbortSignal;
    onState?: (state: 'sent' | 'queued' | 'started') => void;
}

export interface InteractiveAnswer {
    status: number;
    body: unknown;
}

export interface InteractiveSocketOptions {
    address: () => InteractiveAddress;
    /** Lanes this session sends; other sockets of the target may carry these or other lanes. */
    lanes: readonly InteractiveLane[];
    /** A short name in ids and logs: `fg`, `bg`, `git`. */
    name: string;
    open?: OpenSocket;
    /**
     * After an open that failed before `ready`: the HTTP status of `GET /v1/interactive` with the bearer, which tells a wrong bearer (401) and
     * an origin the daemon refuses (403), which stop the session, from anything else, which is tried again with backoff.
     */
    diagnose?: () => Promise<number | undefined>;
    /**
     * Optional single-flight token refresh called when `diagnose()` returns 401 (e.g. an expired short-lived Web API token).
     * Returning `true` updates `address()` and retries instead of stopping the session.
     */
    refreshToken?: () => Promise<boolean>;
    /** For tests. */
    now?: () => number;
}

export const SOCKET_RECONNECT_MIN_MS = 500;
/** Retries at the first delay before it doubles: a daemon or a backend that restarts is back within a few seconds. */
export const SOCKET_QUICK_RETRIES = 4;
export const SOCKET_RECONNECT_MAX_MS = 10_000;
/**
 * Silence on a socket with open work for this long sends a probe; the daemon sends no heartbeat of its own. Kept long: a slow tunnel or a busy
 * window must not drop a live socket (each drop costs a resync), and a wake probes at once anyway.
 */
export const SOCKET_IDLE_MS = 30_000;
/** A probe without any frame back for this long means the link or the daemon hangs: the socket is dropped and opened again. */
export const SOCKET_PROBE_TIMEOUT_MS = 10_000;
/** A socket that has not sent `ready` this long after it began opening is given up on, as an open that failed. */
export const SOCKET_OPEN_TIMEOUT_MS = 10_000;
/** A single liveness tick spanning at least this long means the event loop slept across wall-clock time. */
export const SLEEP_GAP_MS = SOCKET_PROBE_TIMEOUT_MS * 2;
const LIVENESS_TICK_MS = 5_000;
/** Requests the client keeps waiting for a free slot of the session's `maxPending`; one more is refused at once. */
export const MAX_QUEUED_REQUESTS = 256;
/** Serialized bytes of the requests waiting here, all together; a request that would pass it is refused at once. */
export const MAX_QUEUED_BYTES = 8 * 1024 * 1024;
/** No request frame is handed to the socket while this many bytes still wait in its send buffer; sending goes on as it drains. */
export const SEND_HIGH_WATER_BYTES = 1024 * 1024;
/** A browser `WebSocket` tells nothing when its buffer drains, so the session looks again this often while it holds requests back. */
export const DRAIN_POLL_MS = 25;
/**
 * The daemon ends every request by its time limit, so a sent request without any answer this long past it means the session is broken, however
 * much other traffic it still carries. The socket is retired: the overdue request and everything else it carried fail `unknown`, nothing is sent
 * again, and what waited goes out on a new socket. Only this socket goes; the target's other sockets are untouched.
 */
export const SENT_GRACE_MS = 10_000;
const OPEN = 1;
const encoder = new TextEncoder();

const LANE_ORDER: Record<InteractiveLane, number> = { control: 0, interactive: 1, background: 2 };

/** The status an `error` frame stands for, so callers that branch on a status keep doing so. */
const ERROR_STATUS: Record<InteractiveErrorCode, number> = {
    invalid_frame: 400,
    duplicate_id: 409,
    unsupported_route: 501,
    unsupported_lane: 501,
    overloaded: 503,
    timeout: 504,
    canceled: 499,
    response_too_large: 502,
    unsupported_response: 502,
    revoked: 401,
    closing: 503,
    internal: 500,
};

interface Pending {
    onState?: InteractiveRequestInit['onState'];
    id: string;
    lane: InteractiveLane;
    /** A slow read on the `background` lane: only so many go out at once (`slowSlots`). */
    slow: boolean;
    /** A `GET`: it changes nothing, so its failure does not wonder whether it ran. */
    read: boolean;
    text: string;
    /** UTF-8 bytes of `text`, counted against `MAX_QUEUED_BYTES` while it waits. */
    bytes: number;
    timeoutMs: number;
    /** While it waits: its time limit, after which it fails `not_started`. Once sent: the grace past it, after which it fails `unknown`. */
    deadline?: ReturnType<typeof setTimeout>;
    resolve: (answer: InteractiveAnswer) => void;
    reject: (error: unknown) => void;
    /** Handed to the socket: an answer, an error or the socket's close ends it. */
    sent: boolean;
    /** The caller has its outcome (an answer, an error, its own abort); a sent request still holds a slot until the daemon ends it. */
    settled: boolean;
    detach?: () => void;
}

interface Subscription {
    id: string;
    /** The last cursor applied: where the feed resumes after a reconnect. */
    cursor: number;
    onEvent: (event: ClowdyEvent) => void;
    onStatus: FeedStatusListener;
    live: boolean;
    /** True while the daemon is replaying missed events up to `subscribed.head` before sending `caught-up`. */
    catchingUp?: boolean;
    /** When the `subscribe` went out on the current socket; a subscription unconfirmed past `SOCKET_PROBE_TIMEOUT_MS` drops the socket. */
    sentAt?: number;
    retry?: ReturnType<typeof setTimeout>;
}

function failure(message: string, failure: TransportFailure, status?: number, details?: unknown): TransportError {
    return new TransportError(message, status, undefined, details, failure);
}

function slowRead({ method, path }: InteractiveRequestInit): boolean {
    const query = path.indexOf('?');
    return query < 0 ? isSlowRead(method, path) : isSlowRead(method, path.slice(0, query), path.slice(query));
}

/**
 * Slow reads the session holds on the socket at once; the rest wait here, where a cheap request passes them. A daemon with permits for them gets
 * enough to keep those busy, and never the whole of `maxPending`. An older one runs them on its background permits, so one is left free.
 */
function slowSlots(limits: InteractiveLimits): number {
    return Math.max(1, limits.maxSlow === undefined ? limits.maxBackground - 1 : Math.floor(limits.maxPending / 2));
}

function abortReason(signal: AbortSignal): unknown {
    return signal.reason ?? new DOMException('The request was aborted', 'AbortError');
}

/**
 * One session of the daemon's interactive socket (`packages/protocol/src/interactive.ts`): correlated requests, their cancellation and the
 * change feed over one WebSocket, opened when work first needs it and kept open.
 *
 * - At most the session's `maxPending` requests are on the socket; up to `MAX_QUEUED_REQUESTS` more, of `MAX_QUEUED_BYTES` together, wait here,
 *   `control` first, FIFO per lane, with a cheap request passing the slow reads that `slowSlots` holds back. No request frame is sent while the socket's send buffer holds over `SEND_HIGH_WATER_BYTES`, nor on a socket
 *   that is not open; a request that waits past its time limit fails `not_started`.
 * - A request the socket never carried and that cannot be carried now (the daemon is out of reach, the session is refused) fails `not_started`.
 *   A request on a socket that closes fails `unknown`: it may have run. Nothing is sent again by the session, so a mutation is never replayed;
 *   `POST /v1/commands` keeps its own `requestId` for a retry by its caller.
 * - An abort before sending drops the request here; after it, a `cancel` frame is sent and the caller's promise rejects at once. The slot stays
 *   taken until the daemon ends the request.
 * - Subscriptions resume from their last applied cursor after a reconnect; `resync` ends one and the caller takes a new snapshot.
 * - Close codes `policy` (1008) and `unsupported` (4400), a refused open (401, 403) and a `ready` of another protocol major stop the session
 *   until `reset`; it never falls back to another transport.
 */
export class InteractiveSocket {
    readonly #options: InteractiveSocketOptions;
    readonly #open: OpenSocket;
    readonly #now: () => number;
    #socket: SocketLike | undefined;
    #ready = false;
    #limits: InteractiveLimits = INTERACTIVE_LIMITS;
    /** The daemon of the open socket takes `skipItems`; an older one refuses a frame that has it. */
    #canSkipItems = false;
    readonly #queue: Pending[] = [];
    #queuedBytes = 0;
    #drain: ReturnType<typeof setTimeout> | undefined;
    readonly #inFlight = new Map<string, Pending>();
    readonly #subscriptions = new Map<string, Subscription>();
    #fatal: TransportError | undefined;
    #closed = false;
    #counter = 0;
    /** Retries since the session last worked, which set the wait before the next one (`#nextDelay`). */
    #retries = 0;
    #reconnect: ReturnType<typeof setTimeout> | undefined;
    #liveness: ReturnType<typeof setInterval> | undefined;
    #opening: ReturnType<typeof setTimeout> | undefined;
    #lastFrameAt = 0;
    #lastTickAt = 0;
    #probe: { id: string; sentAt: number } | undefined;
    #wakePending = false;
    #hasConnected = false;
    #authRefreshedThisFailure = false;
    #refreshingAuth = false;
    #confirming = false;
    /** Bumped by `reset`: what an attempt at a previous address learns later (its `diagnose`) says nothing of the current one. */
    #generation = 0;

    constructor(options: InteractiveSocketOptions) {
        this.#options = options;
        this.#open = options.open ?? openBrowserSocket;
        this.#now = options.now ?? Date.now;
    }

    get limits(): InteractiveLimits {
        return this.#limits;
    }

    /** Requests on the socket or waiting for it, and subscriptions: for tests and diagnostics. */
    get load(): { inFlight: number; queued: number; subscriptions: number } {
        return { inFlight: this.#inFlight.size, queued: this.#queue.length, subscriptions: this.#subscriptions.size };
    }

    /** The daemon refused this session, so nothing connects until `reset`, or `reviveAuth` after a 401. */
    get stopped(): boolean {
        return this.#fatal !== undefined;
    }

    /** Serialized bytes of the requests waiting to be sent: for tests and diagnostics. */
    get queuedBytes(): number {
        return this.#queuedBytes;
    }

    request(init: InteractiveRequestInit): Promise<InteractiveAnswer> {
        if (!this.#options.lanes.includes(init.lane))
            return Promise.reject(new Error(`The ${this.#options.name} socket carries no ${init.lane} requests`));
        if (this.#closed) return Promise.reject(failure('The connection to the daemon is closed', closedFailure));
        if (this.#fatal) return Promise.reject(this.#fatal);
        if (init.signal?.aborted) return Promise.reject(abortReason(init.signal));
        if (this.#queue.length >= MAX_QUEUED_REQUESTS)
            return Promise.reject(
                failure(
                    'Too many requests are waiting for the daemon',
                    { code: 'overloaded', outcome: 'not_started' },
                    503
                )
            );

        const id = this.#nextId();
        const timeoutMs = Math.min(init.timeoutMs ?? this.#limits.defaultTimeoutMs, this.#limits.maxTimeoutMs);
        const text = JSON.stringify({
            v: INTERACTIVE_VERSION,
            type: 'request',
            id,
            lane: init.lane,
            method: init.method,
            path: init.path,
            ...(init.body !== undefined && { body: init.body }),
            timeoutMs,
        });
        const bytes = encoder.encode(text).byteLength;
        if (bytes > this.#limits.maxRequestBytes)
            return Promise.reject(
                failure(
                    'The request is too large for the socket',
                    { code: 'invalid_frame', outcome: 'not_started' },
                    413
                )
            );
        if (this.#queuedBytes + bytes > MAX_QUEUED_BYTES)
            return Promise.reject(
                failure(
                    'Too much is waiting to be sent to the daemon',
                    { code: 'overloaded', outcome: 'not_started' },
                    503
                )
            );

        return new Promise<InteractiveAnswer>((resolve, reject) => {
            const pending: Pending = {
                id,
                onState: init.onState,
                lane: init.lane,
                slow: init.lane === 'background' && slowRead(init),
                read: init.method === 'GET',
                text,
                bytes,
                timeoutMs,
                resolve,
                reject,
                sent: false,
                settled: false,
            };
            pending.deadline = setTimeout(() => {
                if (pending.sent || pending.settled) return;
                this.#dequeue(pending);
                this.#settle(pending, {
                    error: failure(
                        'The daemon could not take the request in time',
                        { code: 'timeout', outcome: 'not_started' },
                        504
                    ),
                });
                this.#idleCheck();
            }, timeoutMs);
            const signal = init.signal;
            if (signal) {
                const abort = () => this.#abort(pending, abortReason(signal));
                signal.addEventListener('abort', abort, { once: true });
                pending.detach = () => signal.removeEventListener('abort', abort);
            }
            this.#enqueue(pending);
            this.#connect(true);
            this.#flush();
        });
    }

    /** Follows the daemon's change feed after `cursor` on this session. Returns what ends the subscription. */
    subscribe(cursor: number, onEvent: (event: ClowdyEvent) => void, onStatus: FeedStatusListener): () => void {
        const subscription: Subscription = { id: this.#nextId('sub'), cursor, onEvent, onStatus, live: false };
        this.#subscriptions.set(subscription.id, subscription);
        if (this.#ready) this.#sendSubscribe(subscription);
        else this.#connect(true);
        return () => {
            if (this.#subscriptions.get(subscription.id) !== subscription) return;
            this.#subscriptions.delete(subscription.id);
            clearTimeout(subscription.retry);
            if (this.#ready)
                this.#send(JSON.stringify({ v: INTERACTIVE_VERSION, type: 'unsubscribe', id: subscription.id }));
            this.#idleCheck();
        };
    }

    /** The daemon moved or was replaced: the socket closes (its open requests end `unknown`) and the next work opens one to the new address. */
    reset(): void {
        this.#generation += 1;
        this.#fatal = undefined;
        this.#hasConnected = false;
        this.#authRefreshedThisFailure = false;
        this.#retries = 0;
        this.#drop(1000, 'The daemon moved');
        if (this.#queue.length > 0 || this.#subscriptions.size > 0) this.#connect(true);
    }

    /** Revives a session stopped for an expired 401 token or invalidates stale auth probes without disturbing an open socket. */
    reviveAuth(): void {
        if (this.#closed || (this.#fatal && this.#fatal.status !== 401)) return;
        if (this.#refreshingAuth) return;
        this.#generation += 1;
        this.#authRefreshedThisFailure = false;
        this.#fatal = undefined;
        if (!this.#socket && (this.#queue.length > 0 || this.#subscriptions.size > 0)) {
            this.#retries = 0;
            this.#connect(true);
        }
    }

    /** Reconnects at once when disconnected, or probes an open socket right after wake or a network change. */
    wake(): void {
        if (this.#closed || this.#fatal) return;
        if (!this.#socket) {
            this.#wakePending = false;
            if (this.#queue.length > 0 || this.#subscriptions.size > 0) {
                this.#retries = 0;
                this.#connect(true);
            }
            return;
        }
        if (!this.#ready) {
            this.#wakePending = true;
            return;
        }
        const now = this.#now();
        const gap = now - this.#lastTickAt;
        this.#lastTickAt = now;
        if (this.#probe && gap < SLEEP_GAP_MS) return;
        this.#sendProbe(now);
    }

    /** Ends the session for good: every request fails, subscriptions stop without a status. */
    close(): void {
        if (this.#closed) return;
        this.#closed = true;
        this.#wakePending = false;
        this.#hasConnected = false;
        clearTimeout(this.#reconnect);
        this.#reconnect = undefined;
        for (const subscription of this.#subscriptions.values()) clearTimeout(subscription.retry);
        this.#subscriptions.clear();
        this.#rejectQueue(failure('The connection to the daemon is closed', closedFailure));
        this.#drop(1000, 'Closed by the app');
    }

    #nextId(prefix = 'r'): string {
        this.#counter += 1;
        return `${this.#options.name}.${prefix}.${this.#counter.toString(36)}`;
    }

    #enqueue(pending: Pending): void {
        const order = LANE_ORDER[pending.lane];
        const index = this.#queue.findIndex(waiting => LANE_ORDER[waiting.lane] > order);
        if (index === -1) this.#queue.push(pending);
        else this.#queue.splice(index, 0, pending);
        this.#queuedBytes += pending.bytes;
    }

    #dequeue(pending: Pending): void {
        const index = this.#queue.indexOf(pending);
        if (index < 0) return;
        this.#queue.splice(index, 1);
        this.#queuedBytes -= pending.bytes;
    }

    #settle(pending: Pending, outcome: { answer: InteractiveAnswer } | { error: unknown }): void {
        if (pending.settled) return;
        pending.settled = true;
        // A sent request keeps its overdue guard until the daemon ends it or the socket goes (`#answer`, `#lost`).
        if (!pending.sent) clearTimeout(pending.deadline);
        pending.detach?.();
        if ('answer' in outcome) pending.resolve(outcome.answer);
        else pending.reject(outcome.error);
    }

    #abort(pending: Pending, reason: unknown): void {
        if (pending.settled) return;
        if (!pending.sent) this.#dequeue(pending);
        else if (this.#ready) {
            this.#send(JSON.stringify({ v: INTERACTIVE_VERSION, type: 'cancel', id: pending.id }));
        }
        this.#settle(pending, { error: reason });
        if (!pending.sent) this.#idleCheck();
    }

    #connect(now: boolean): void {
        if (this.#socket || this.#fatal || this.#closed) return;
        if (this.#reconnect !== undefined) {
            if (!now) return;
            clearTimeout(this.#reconnect);
            this.#reconnect = undefined;
        }
        const { url, token } = this.#options.address();
        const address = `${url.replace(/\/+$/, '').replace(/^http/, 'ws')}${INTERACTIVE_SOCKET_PATH}?protocol=${PROTOCOL_VERSION}`;
        let socket: SocketLike;
        try {
            socket = this.#open(address, [INTERACTIVE_SUBPROTOCOL, terminalTokenProtocol(token)]);
        } catch (error) {
            this.#failedOpen(error);
            return;
        }
        this.#socket = socket;
        this.#ready = false;
        this.#opening = setTimeout(() => {
            if (this.#socket !== socket || this.#ready) return;
            this.#lost(1006, 'The socket did not open in time');
            try {
                socket.close(1000, 'The socket did not open in time');
            } catch {
                // Closed already.
            }
        }, SOCKET_OPEN_TIMEOUT_MS);
        socket.onmessage = event => {
            if (this.#socket === socket) this.#receive(event.data);
        };
        socket.onclose = event => {
            if (this.#socket === socket) this.#lost(event.code, event.reason);
        };
        socket.onerror = () => undefined;
    }

    #receive(data: unknown): void {
        this.#lastFrameAt = this.#now();
        let frame: InteractiveServerFrame<ClowdyEvent>;
        try {
            frame = JSON.parse(String(data)) as InteractiveServerFrame<ClowdyEvent>;
        } catch {
            console.error('The daemon sent a socket frame that is not JSON');
            return;
        }
        if (frame.v !== INTERACTIVE_VERSION) {
            this.#stop(
                failure('The daemon speaks another socket version', { code: 'unsupported', outcome: 'not_started' }),
                INTERACTIVE_CLOSE.unsupported
            );
            return;
        }
        if (this.#probe && 'id' in frame && frame.id === this.#probe.id) {
            if (frame.type === 'subscribed')
                this.#send(JSON.stringify({ v: INTERACTIVE_VERSION, type: 'unsubscribe', id: frame.id }));
            if (frame.type !== 'event') this.#probe = undefined;
            return;
        }
        switch (frame.type) {
            case 'ready':
                this.#canSkipItems = frame.canSkipItems === true;
                return this.#onReady(frame.protocol, frame.limits);
            case 'request-state': {
                const pending = this.#inFlight.get(frame.id);
                if (pending && !pending.settled) pending.onState?.(frame.state);
                return;
            }
            case 'response':
                return this.#answer(frame.id, { answer: { status: frame.status, body: frame.body } });
            case 'error': {
                if (frame.id === undefined) {
                    console.error(`The daemon refused a socket frame: ${frame.message}`);
                    return;
                }
                const subscription = this.#subscriptions.get(frame.id);
                if (subscription) return this.#subscriptionFailed(subscription, frame.message);
                return this.#answer(frame.id, {
                    error: failure(
                        frame.message,
                        { code: frame.code, outcome: frame.outcome },
                        ERROR_STATUS[frame.code],
                        frame.details
                    ),
                });
            }
            case 'subscribed': {
                const subscription = this.#subscriptions.get(frame.id);
                if (!subscription) {
                    this.#send(JSON.stringify({ v: INTERACTIVE_VERSION, type: 'unsubscribe', id: frame.id }));
                    return;
                }
                subscription.live = true;
                subscription.sentAt = undefined;
                this.#retries = 0;
                if (frame.head !== undefined) {
                    const catchingUp = frame.head > frame.cursor;
                    subscription.catchingUp = catchingUp;
                    return subscription.onStatus('connected', frame.itemsSkipped, { head: frame.head, catchingUp });
                }
                subscription.catchingUp = false;
                return subscription.onStatus('connected', frame.itemsSkipped, { catchingUp: false, legacy: true });
            }
            case 'caught-up': {
                const subscription = this.#subscriptions.get(frame.id);
                if (!subscription) return;
                subscription.cursor = Math.max(subscription.cursor, frame.cursor);
                if (subscription.catchingUp) {
                    subscription.catchingUp = false;
                    subscription.onStatus('connected', undefined, {
                        head: frame.cursor,
                        catchingUp: false,
                        caughtUp: true,
                    });
                }
                return;
            }
            case 'event': {
                const subscription = this.#subscriptions.get(frame.id);
                // The daemon sends in cursor order and never twice; a repeat after a resume is skipped all the same.
                if (!subscription || frame.event.cursor <= subscription.cursor) return;
                deliverEvent(frame.event, subscription.onEvent);
                subscription.cursor = frame.event.cursor;
                return;
            }
            case 'resync': {
                const subscription = this.#subscriptions.get(frame.id);
                if (!subscription) return;
                this.#subscriptions.delete(frame.id);
                subscription.onStatus('resync');
                return this.#idleCheck();
            }
            case 'unsubscribed':
                return;
        }
    }

    #onReady(protocol: number, limits: InteractiveLimits): void {
        if (protocol !== PROTOCOL_VERSION) {
            this.#stop(
                failure(`The daemon speaks protocol ${protocol}, this app ${PROTOCOL_VERSION}`, {
                    code: 'unsupported',
                    outcome: 'not_started',
                }),
                1000
            );
            return;
        }
        this.#ready = true;
        this.#wakePending = false;
        this.#hasConnected = true;
        this.#authRefreshedThisFailure = false;
        this.#retries = 0;
        clearTimeout(this.#opening);
        this.#opening = undefined;
        this.#limits = limits;
        this.#probe = undefined;
        this.#startLiveness();
        for (const subscription of this.#subscriptions.values()) this.#sendSubscribe(subscription);
        this.#flush();
    }

    #answer(id: string, outcome: { answer: InteractiveAnswer } | { error: unknown }): void {
        const pending = this.#inFlight.get(id);
        if (!pending) return;
        this.#inFlight.delete(id);
        clearTimeout(pending.deadline);
        this.#settle(pending, outcome);
        this.#flush();
        this.#idleCheck();
    }

    /**
     * Hands waiting requests to the socket while the session has slots, the socket is open and its send buffer is under the high water. A frame
     * is counted as sent only once `send` took it; a socket that is closing keeps what waits here for the next one, so nothing it may have
     * dropped is reported `unknown` and nothing is sent twice.
     */
    #flush(): void {
        let slow = 0;
        for (const pending of this.#inFlight.values()) if (pending.slow) slow++;
        while (this.#ready && this.#queue.length > 0 && this.#inFlight.size < this.#limits.maxPending) {
            const socket = this.#socket;
            if (!socket || socket.readyState !== OPEN) return;
            if ((socket.bufferedAmount ?? 0) > SEND_HIGH_WATER_BYTES) {
                this.#drain ??= setTimeout(() => {
                    this.#drain = undefined;
                    this.#flush();
                }, DRAIN_POLL_MS);
                return;
            }
            const index = slow < slowSlots(this.#limits) ? 0 : this.#queue.findIndex(waiting => !waiting.slow);
            const pending = this.#queue[index];
            if (!pending) return;
            try {
                socket.send(pending.text);
            } catch {
                // Not taken: it keeps its place in line, and the socket's close ends or carries it.
                this.#lost(1006, 'The socket could not send');
                return;
            }
            this.#queue.splice(index, 1);
            if (pending.slow) slow++;
            this.#queuedBytes -= pending.bytes;
            pending.onState?.('sent');
            pending.sent = true;
            this.#inFlight.set(pending.id, pending);
            clearTimeout(pending.deadline);
            // Kept past the caller's own abort: a canceled request the daemon never ends holds its slot just the same.
            pending.deadline = setTimeout(() => {
                this.#retire(socket, pending);
            }, pending.timeoutMs + SENT_GRACE_MS);
        }
    }

    /** `pending` went unanswered past its limit and grace on `socket` (`SENT_GRACE_MS`): that socket is closed and its slots come back. */
    #retire(socket: SocketLike, pending: Pending): void {
        if (this.#socket !== socket || this.#inFlight.get(pending.id) !== pending) return;
        this.#settle(pending, {
            error: failure(
                pending.read
                    ? 'The daemon did not answer in time'
                    : "The daemon did not answer in time, so it isn't known whether the request ran",
                { code: 'timeout', outcome: 'unknown' },
                504
            ),
        });
        this.#drop(4008, 'A request went unanswered past its time limit');
    }

    #send(text: string): boolean {
        try {
            this.#socket?.send(text);
            return true;
        } catch {
            // The socket closed under the send: its close event, or this, ends what it carried.
            this.#lost(1006, 'The socket could not send');
            return false;
        }
    }

    #sendSubscribe(subscription: Subscription): void {
        subscription.live = false;
        subscription.catchingUp = false;
        subscription.sentAt = this.#now();
        this.#send(
            JSON.stringify({
                v: INTERACTIVE_VERSION,
                type: 'subscribe',
                id: subscription.id,
                cursor: subscription.cursor,
                ...(this.#canSkipItems && { skipItems: true }),
            })
        );
    }

    #subscriptionFailed(subscription: Subscription, message: string): void {
        console.error(`[connection] The change feed could not follow (${this.#options.name}): ${message}`);
        subscription.live = false;
        subscription.catchingUp = false;
        subscription.sentAt = undefined;
        subscription.onStatus('reconnecting');
        clearTimeout(subscription.retry);
        subscription.retry = setTimeout(() => {
            subscription.retry = undefined;
            if (this.#subscriptions.get(subscription.id) === subscription && this.#ready)
                this.#sendSubscribe(subscription);
        }, this.#nextDelay());
    }

    /** The socket closed, or was given up on. */
    #lost(code: number, reason: string): void {
        const wasReady = this.#ready;
        this.#detach();
        const lost = (read: boolean) =>
            failure(
                read
                    ? 'Lost the connection to the daemon'
                    : "Lost the connection to the daemon before it answered, so it isn't known whether the request ran",
                { code: 'disconnected', outcome: 'unknown' },
                503,
                { closeCode: code, reason }
            );
        for (const pending of this.#inFlight.values()) {
            clearTimeout(pending.deadline);
            this.#settle(pending, { error: lost(pending.read) });
        }
        this.#inFlight.clear();
        for (const subscription of this.#subscriptions.values()) {
            clearTimeout(subscription.retry);
            subscription.catchingUp = false;
            subscription.sentAt = undefined;
            if (wasReady) subscription.onStatus('reconnecting');
        }
        if (code === INTERACTIVE_CLOSE.policy || code === INTERACTIVE_CLOSE.unsupported) {
            this.#stop(
                failure(`The daemon closed the connection and will refuse it again (${code})`, {
                    code: 'unsupported',
                    outcome: 'not_started',
                })
            );
            return;
        }
        if (!wasReady) {
            this.#failedOpen(undefined);
            return;
        }
        this.#scheduleReconnect();
    }

    #failedOpen(cause: unknown): void {
        this.#detach();
        for (const subscription of this.#subscriptions.values()) {
            subscription.catchingUp = false;
            subscription.onStatus('reconnecting');
        }
        const unreachable = () => {
            if (!this.#hasConnected) {
                this.#rejectQueue(
                    failure("Couldn't reach the daemon", { code: 'unreachable', outcome: 'not_started' }, 503, {
                        cause,
                    })
                );
            }
        };
        const diagnose = this.#options.diagnose;
        if (!diagnose) {
            unreachable();
            return this.#scheduleReconnect();
        }
        const generation = this.#generation;
        const failedAt = this.#now();
        void diagnose()
            .catch(() => undefined)
            .then(async status => {
                // The daemon moved while the probe ran: its answer was the previous address's, and `reset` has reconnected already.
                if (this.#closed || this.#socket || generation !== this.#generation) return;
                // A reachable daemon answers this probe 400 (it is no WebSocket upgrade) once the bearer and origin pass, so only those two are told apart.
                if (status === 401 && this.#options.refreshToken && !this.#authRefreshedThisFailure) {
                    this.#authRefreshedThisFailure = true;
                    this.#refreshingAuth = true;
                    const refreshed = await this.#options.refreshToken().catch(() => false);
                    this.#refreshingAuth = false;
                    if (this.#closed || this.#socket || generation !== this.#generation) return;
                    if (refreshed) {
                        this.#retries = 0;
                        this.#scheduleReconnect();
                        return;
                    }
                }
                if (status === 401 || status === 403) {
                    this.#stop(
                        failure(
                            status === 401 ? 'The daemon refused the credential' : 'The daemon refused this window',
                            { code: 'refused', outcome: 'not_started' },
                            status
                        )
                    );
                    return;
                }
                unreachable();
                this.#scheduleReconnect(this.#now() - failedAt);
            });
    }

    #nextDelay(): number {
        const doublings = Math.max(0, ++this.#retries - SOCKET_QUICK_RETRIES);
        return Math.min(SOCKET_RECONNECT_MIN_MS * 2 ** doublings, SOCKET_RECONNECT_MAX_MS);
    }

    /** `waited` is the part of the delay that has passed already. */
    #scheduleReconnect(waited = 0): void {
        if (this.#closed || this.#fatal || this.#reconnect !== undefined) return;
        if (this.#queue.length === 0 && this.#subscriptions.size === 0) {
            this.#wakePending = false;
            return;
        }
        if (this.#wakePending) {
            this.#wakePending = false;
            this.#retries = 0;
            this.#connect(true);
            return;
        }
        this.#reconnect = setTimeout(
            () => {
                this.#reconnect = undefined;
                this.#connect(false);
            },
            Math.max(0, this.#nextDelay() - Math.max(0, waited))
        );
    }

    /** No more attempts until `reset`: what waits fails with `error`. */
    #stop(error: TransportError, code?: number): void {
        this.#fatal = error;
        this.#hasConnected = false;
        console.error(`[connection] The ${this.#options.name} socket stops until the daemon moves: ${error.message}`);
        clearTimeout(this.#reconnect);
        this.#reconnect = undefined;
        if (this.#socket) {
            const socket = this.#socket;
            this.#detach();
            for (const pending of this.#inFlight.values()) {
                clearTimeout(pending.deadline);
                this.#settle(pending, { error });
            }
            this.#inFlight.clear();
            try {
                socket.close(code ?? 1000, error.message.slice(0, 120));
            } catch {
                // Closed already.
            }
        }
        this.#rejectQueue(error);
        for (const subscription of this.#subscriptions.values()) {
            subscription.catchingUp = false;
            subscription.onStatus('reconnecting');
        }
    }

    #rejectQueue(error: unknown): void {
        this.#queuedBytes = 0;
        for (const pending of this.#queue.splice(0)) this.#settle(pending, { error });
    }

    /** Closes the socket on purpose: what it carried ends `unknown`, as for any close. */
    #drop(code: number, reason: string): void {
        const socket = this.#socket;
        if (!socket) return;
        // A socket still opening carried nothing: what waits stays queued for the next one.
        if (this.#ready) this.#lost(code, reason);
        else this.#detach();
        try {
            socket.close(code, reason);
        } catch {
            // Closed already.
        }
    }

    #detach(): void {
        const socket = this.#socket;
        this.#socket = undefined;
        this.#ready = false;
        this.#probe = undefined;
        clearTimeout(this.#opening);
        this.#opening = undefined;
        clearTimeout(this.#drain);
        this.#drain = undefined;
        clearInterval(this.#liveness);
        this.#liveness = undefined;
        if (socket) {
            socket.onmessage = null;
            socket.onclose = null;
            socket.onerror = null;
        }
    }

    #startLiveness(): void {
        clearInterval(this.#liveness);
        const now = this.#now();
        this.#lastFrameAt = now;
        this.#lastTickAt = now;
        this.#liveness = setInterval(() => this.#checkLiveness(), LIVENESS_TICK_MS);
    }

    #sendProbe(now = this.#now()): void {
        const previous = this.#probe;
        const id = this.#nextId('probe');
        this.#probe = { id, sentAt: now };
        if (previous && !this.#send(JSON.stringify({ v: INTERACTIVE_VERSION, type: 'unsubscribe', id: previous.id }))) {
            return;
        }
        this.#send(JSON.stringify({ v: INTERACTIVE_VERSION, type: 'subscribe', id }));
    }

    /**
     * The daemon sends no heartbeat, and a link that hangs (a stalled SSH forward) closes nothing. While the session has work, a silence of
     * `SOCKET_IDLE_MS` sends a probe that needs no route permit: a live-only `subscribe`, unsubscribed at once (a session full of subscriptions
     * answers `overloaded`, which proves the link as well). No frame within `SOCKET_PROBE_TIMEOUT_MS` drops the socket.
     */
    #checkLiveness(): void {
        if (!this.#ready) return;
        const now = this.#now();
        const gap = now - this.#lastTickAt;
        this.#lastTickAt = now;
        // The daemon confirms a subscription at once; one left unconfirmed would keep the feed down for good while the socket looks alive.
        if (gap < SLEEP_GAP_MS && this.#unconfirmedSubscription(now)) {
            this.#drop(4000, 'The daemon did not confirm the change feed');
            return;
        }
        if (this.#probe) {
            if (gap >= SLEEP_GAP_MS) {
                // The event loop jumped across OS sleep: re-arm the probe from wake instead of dropping a live daemon at once.
                this.#sendProbe(now);
                return;
            }
            if (
                now - this.#probe.sentAt >= SOCKET_PROBE_TIMEOUT_MS &&
                now - this.#lastFrameAt >= SOCKET_PROBE_TIMEOUT_MS
            )
                this.#confirmSilence();
            return;
        }
        if (this.#inFlight.size === 0 && this.#subscriptions.size === 0) return;
        if (now - this.#lastFrameAt < SOCKET_IDLE_MS) return;
        this.#sendProbe(now);
    }

    /**
     * A probe timed out, but the timer may have fired first after the window's main thread was busy, with the daemon's frames still waiting to be
     * read. Yield once so they arrive, then drop the socket only when it is still the same one and still silent.
     */
    #confirmSilence(): void {
        if (this.#confirming) return;
        this.#confirming = true;
        const socket = this.#socket;
        setTimeout(() => {
            this.#confirming = false;
            if (this.#closed || !this.#ready || !this.#probe || this.#socket !== socket) return;
            const now = this.#now();
            if (now - this.#lastFrameAt < SOCKET_PROBE_TIMEOUT_MS) return;
            this.#drop(4000, 'The daemon stopped answering');
        }, 0);
    }

    #unconfirmedSubscription(now: number): boolean {
        for (const subscription of this.#subscriptions.values()) {
            if (subscription.sentAt !== undefined && now - subscription.sentAt >= SOCKET_PROBE_TIMEOUT_MS) return true;
        }
        return false;
    }

    /** Nothing waits and nothing follows: no reconnect is pending for this session. */
    #idleCheck(): void {
        if (this.#queue.length > 0 || this.#subscriptions.size > 0 || this.#reconnect === undefined) return;
        clearTimeout(this.#reconnect);
        this.#reconnect = undefined;
    }
}

const closedFailure: TransportFailure = { code: 'closing', outcome: 'not_started' };

/**
 * Hands one event of the feed to the app. A handler that throws is the app's bug, not the connection's: it is logged and the feed goes on, so
 * the events after it are not lost to a reconnect.
 */
export function deliverEvent(event: ClowdyEvent, onEvent: (event: ClowdyEvent) => void): void {
    try {
        onEvent(event);
    } catch (error) {
        console.error(`Couldn't apply event ${event.cursor} (${event.data.type})`, error);
    }
}
