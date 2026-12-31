import {
    INTERACTIVE_CLOSE,
    INTERACTIVE_HIGH_WATER_BYTES,
    INTERACTIVE_LIMITS,
    INTERACTIVE_VERSION,
    interactiveClientFrameSchema,
    interactiveError,
    MAX_INTERACTIVE_BUFFERED_BYTES,
    MAX_INTERACTIVE_SLOW,
} from '@clowdy/protocol';

import type {
    InteractiveCaughtUp,
    InteractiveErrorCode,
    InteractiveLane,
    InteractiveLimits,
    InteractiveMethod,
    InteractiveOutcome,
    InteractiveReady,
    InteractiveRequest,
    InteractiveResync,
    InteractiveSubscribe,
    InteractiveSubscribed,
} from '@clowdy/protocol';

/**
 * One session of the interactive socket (`packages/protocol/src/interactive.ts`), apart from the socket itself and from whoever answers its
 * routes: the daemon's socket gives it its validated route dispatch and its change feed, and a backend may give it its own. The session
 * owns the order of requests, their permits, deadlines and cancellation, the subscriptions and the bounds of the send buffer; it never
 * decides what a request may do. The host does: `admit` names the routes it serves on the socket, `dispatch` runs one as the same request
 * over HTTP would run, with the credential the socket was opened with.
 */

export interface InteractiveSocket {
    /** Bun's `ServerWebSocket.send`: bytes sent, -1 when queued behind backpressure, 0 when dropped. */
    send(text: string): number;
    bufferedAmount(): number;
    close(code: number, reason: string): void;
}

export interface InteractiveFeedRow {
    cursor: number;
    /** The event as JSON, sent on as it is. */
    json: string;
}

/** A change feed a session follows, as `GET /v1/events` does. */
export interface InteractiveFeed {
    head(): number;
    /** Why the feed cannot go on from `cursor`; `undefined` when it can. */
    refusal(cursor: number): InteractiveResync['details'] | undefined;
    /** Whether replaying non-message events after `after` would be heavier than taking a fresh snapshot (`resync`). */
    tooFarBehind?(after: number, projectId: string | undefined): boolean;
    rows(after: number, projectId: string | undefined, limit: number): InteractiveFeedRow[];
    /** Optional batch reader that also returns `nextCursor` across filtered-out rows so cursor keeps advancing. */
    batch?(
        after: number,
        projectId: string | undefined,
        limit: number,
        skipItemsUpTo?: number
    ): { rows: InteractiveFeedRow[]; nextCursor: number };
    /** Up to where `batch` may leave the `stream.item` events after `after` out; `undefined` when they are few enough to replay. */
    skipItemsUpTo?(after: number): number | undefined;
    /** Resolves when something may have been added, after at most `ms`, or at once when `signal` aborts. */
    wait(ms: number, signal: AbortSignal): Promise<void>;
}

/**
 * Bounds the slow reads of every session that shares it, so more windows and devices do not mean more git processes without end. A session it
 * turns away is woken in the order it came, one permit at a time, so none keeps the others out.
 */
export class SlowReadGate {
    private running = 0;
    private readonly waiting = new Set<() => void>();

    constructor(readonly limit: number) {}

    get active(): number {
        return this.running;
    }

    /** Takes a permit, or keeps `wake` to call once when one is free. */
    take(wake: () => void): boolean {
        if (this.running >= this.limit) {
            this.waiting.add(wake);
            return false;
        }
        this.running++;
        return true;
    }

    release(): void {
        this.running--;
        for (const wake of [...this.waiting]) {
            if (this.running >= this.limit) return;
            this.waiting.delete(wake);
            wake();
        }
    }

    forget(wake: () => void): void {
        this.waiting.delete(wake);
    }
}

export interface InteractiveHost {
    /** The target's HTTP contract major, for `ready`. */
    protocol: number;
    /** The lanes the target runs this route on over the socket; `undefined` for a route it serves only over HTTP, or not at all. */
    admit(method: InteractiveMethod, pathname: string): readonly InteractiveLane[] | undefined;
    /** The slow reads: on the `background` lane they run on `maxSlow` permits of their own, within `gate`. Absent: every background route shares one pool. */
    slow?: {
        is(method: InteractiveMethod, pathname: string, search: string): boolean;
        gate: SlowReadGate;
    };
    /** Runs the request as its HTTP twin would, authenticated as the socket is. */
    dispatch(request: Request): Promise<Response>;
    /** Whether the socket's credential is still good; asked before each route starts. A session whose credential stopped being good closes. */
    authorize?(): boolean | Promise<boolean>;
    feed?: InteractiveFeed;
    /** Optional slow-route logging. Describe must return only a safe endpoint template, never a raw URL or body. */
    diagnostics?: {
        describeRoute(method: InteractiveMethod, pathname: string): string;
        slowAfterMs?: number;
    };
    limits?: Partial<InteractiveLimits>;
    /** The base every request's path is resolved against; never sent by the client. */
    origin?: string;
}

type Pool = 'foreground' | 'background' | 'slow';

interface Pending {
    id: string;
    frame: InteractiveRequest;
    url: URL;
    pool: Pool;
    controller: AbortController;
    timer: ReturnType<typeof setTimeout>;
    admittedAt: number;
    startedAt?: number;
    slowTimer?: ReturnType<typeof setTimeout>;
    slowReported?: boolean;
    done: boolean;
}

interface Subscription {
    id: string;
    projectId?: string;
    position: number;
    /** The missed `stream.item` events up to here are left out: the client was told and reads the streams it shows. */
    skipItemsUpTo?: number;
    /** The head cursor at subscribe time when catching up; once passed, `caught-up` is sent once and this clears. */
    catchUpTo?: number;
    controller: AbortController;
}

const SLOW_REQUEST_MS = 5000;
const FEED_BATCH = 200;
const FEED_IDLE_MS = 15_000;
/** Background requests and event batches pause at half the high-water mark so control and interactive frames keep headroom. */
const BACKGROUND_HIGH_WATER_BYTES = INTERACTIVE_HIGH_WATER_BYTES / 2;

/** Reads a route's answer up to `limit` bytes; `undefined` when it is longer. */
async function readCapped(response: Response, limit: number): Promise<string | undefined> {
    if (!response.body) return '';
    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of response.body) {
        total += chunk.byteLength;
        if (total > limit) {
            await response.body.cancel().catch(() => undefined);
            return undefined;
        }
        chunks.push(chunk);
    }
    return new TextDecoder().decode(Buffer.concat(chunks));
}

function isJson(response: Response): boolean {
    const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    return type === 'application/json';
}

export class InteractiveSession {
    readonly limits: InteractiveLimits;
    private readonly origin: string;
    private readonly requests = new Map<string, Pending>();
    private readonly subscriptions = new Map<string, Subscription>();
    private readonly queues: Record<InteractiveLane | 'slow', Pending[]> = {
        control: [],
        interactive: [],
        background: [],
        slow: [],
    };
    private readonly running: Record<Pool, number> = { foreground: 0, background: 0, slow: 0 };
    private readonly wake = () => this.pump();
    // A timed-out or canceled handler keeps its permit until it really returns, even after its id leaves requests.
    private readonly executing = new Set<Pending>();
    private readonly drained = new Set<() => void>();
    private backpressured = false;
    private backpressuredAt = 0;
    private lastBackpressureLogAt = -Infinity;
    private backpressureLogged = false;
    private closed = false;

    constructor(
        private readonly socket: InteractiveSocket,
        private readonly host: InteractiveHost,
        readonly id: string = crypto.randomUUID(),
        private readonly transport: 'local-loopback' | 'backend-tunnel' | 'backend-socket' | 'unknown' = 'unknown'
    ) {
        this.limits = {
            ...INTERACTIVE_LIMITS,
            ...(host.slow && { maxSlow: MAX_INTERACTIVE_SLOW }),
            ...host.limits,
        };
        this.origin = host.origin ?? 'http://127.0.0.1';
    }

    /** Requests waiting or running, for tests and diagnostics. */
    get pending(): number {
        return this.requests.size;
    }

    open(): void {
        const ready: InteractiveReady = {
            v: INTERACTIVE_VERSION,
            type: 'ready',
            session: this.id,
            protocol: this.host.protocol,
            limits: this.limits,
            ...(this.host.feed?.skipItemsUpTo && { canSkipItems: true }),
        };
        this.send(JSON.stringify(ready));
    }

    message(raw: string | Buffer | ArrayBuffer | Uint8Array): void {
        if (this.closed) return;
        if (typeof raw !== 'string') return this.close(INTERACTIVE_CLOSE.policy, 'Frames are JSON text');
        if (Buffer.byteLength(raw) > this.limits.maxRequestBytes)
            return this.close(INTERACTIVE_CLOSE.tooLarge, 'Frame too large');
        let value: unknown;
        try {
            value = JSON.parse(raw);
        } catch {
            return this.close(INTERACTIVE_CLOSE.policy, 'Frames are JSON envelopes');
        }
        if (typeof value !== 'object' || value === null || Array.isArray(value))
            return this.close(INTERACTIVE_CLOSE.policy, 'Frames are JSON envelopes');
        const envelope = value as Record<string, unknown>;
        if (envelope.v !== INTERACTIVE_VERSION)
            return this.close(INTERACTIVE_CLOSE.unsupported, `Envelope version ${INTERACTIVE_VERSION} only`);
        const parsed = interactiveClientFrameSchema.safeParse(value);
        if (!parsed.success) {
            const id = typeof envelope.id === 'string' && envelope.id.length <= 64 ? envelope.id : undefined;
            return this.error(
                'invalid_frame',
                'The frame is not valid',
                'not_started',
                id,
                parsed.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message }))
            );
        }
        const frame = parsed.data;
        if (frame.type === 'cancel') return this.cancel(frame.id);
        if (frame.type === 'unsubscribe') return this.unsubscribe(frame.id);
        if (this.requests.has(frame.id) || this.subscriptions.has(frame.id))
            return this.error(
                'duplicate_id',
                'Another open request or subscription has this id',
                'not_started',
                frame.id
            );
        if (frame.type === 'subscribe') return this.subscribe(frame);
        this.request(frame);
    }

    /** The socket can take more: start what waits and let subscriptions go on. */
    drain(): void {
        if (this.closed) return;
        if (this.backpressured && this.backpressureLogged) this.logBackpressure('drained');
        this.backpressureLogged = false;
        this.backpressured = false;
        for (const wake of [...this.drained]) wake();
        this.pump();
    }

    /** The socket closed: stop every route and subscription. Nothing more is sent. */
    closedBySocket(): void {
        this.shutdown();
    }

    close(code: number, reason: string): void {
        if (this.closed) return;
        this.shutdown();
        this.socket.close(code, reason);
    }

    private shutdown(): void {
        if (this.closed) return;
        this.closed = true;
        for (const pending of this.requests.values()) {
            pending.done = true;
            clearTimeout(pending.timer);
            clearTimeout(pending.slowTimer);
            pending.controller.abort(new DOMException('The session closed', 'AbortError'));
            if (this.host.diagnostics && this.isSlow(pending)) this.logRequest(pending, 'closed');
        }
        this.requests.clear();
        for (const queue of Object.values(this.queues)) queue.length = 0;
        this.host.slow?.gate.forget(this.wake);
        for (const subscription of this.subscriptions.values()) subscription.controller.abort();
        this.subscriptions.clear();
        for (const wake of [...this.drained]) wake();
    }

    private canSend(): boolean {
        return !this.backpressured && this.socket.bufferedAmount() <= INTERACTIVE_HIGH_WATER_BYTES;
    }

    private canSendBackground(): boolean {
        return !this.backpressured && this.socket.bufferedAmount() <= BACKGROUND_HIGH_WATER_BYTES;
    }

    private send(text: string): boolean {
        if (this.closed) return false;
        const sent = this.socket.send(text);
        if (sent === 0 || sent < -1) {
            // Bun drops a frame once the buffer passes its own limit; a client that far behind does not read.
            if (this.socket.bufferedAmount() > INTERACTIVE_HIGH_WATER_BYTES)
                this.close(INTERACTIVE_CLOSE.slowConsumer, 'The client does not read');
            else this.close(INTERACTIVE_CLOSE.goingAway, 'The connection dropped a frame');
            return false;
        }
        if (sent < 0 && !this.backpressured) {
            this.backpressured = true;
            this.backpressuredAt = performance.now();
            // Log transition pairs at most once per five seconds; repeated writes while stuck log nothing.
            if (this.backpressuredAt - this.lastBackpressureLogAt >= 5000 && this.host.diagnostics) {
                this.lastBackpressureLogAt = this.backpressuredAt;
                this.backpressureLogged = true;
                this.logBackpressure('backpressured');
            }
        }
        if (this.socket.bufferedAmount() > MAX_INTERACTIVE_BUFFERED_BYTES) {
            this.close(INTERACTIVE_CLOSE.slowConsumer, 'The client does not read');
            return false;
        }
        return true;
    }

    private logBackpressure(event: 'backpressured' | 'drained'): void {
        try {
            console.warn(
                '[clowdy] interactive socket ' +
                    JSON.stringify({
                        at: new Date().toISOString(),
                        sessionId: this.id,
                        transport: this.transport,
                        event,
                        bufferedBytes: this.socket.bufferedAmount(),
                        backpressuredMs: Math.round(performance.now() - this.backpressuredAt),
                    })
            );
        } catch {
            // Logging must not affect socket scheduling.
        }
    }

    private error(
        code: InteractiveErrorCode,
        message: string,
        outcome: InteractiveOutcome,
        id?: string,
        details?: unknown
    ): void {
        this.send(JSON.stringify(interactiveError(code, message, outcome, id, details)));
    }

    private request(frame: InteractiveRequest): void {
        if (this.requests.size >= this.limits.maxPending)
            return this.error('overloaded', 'Too many requests are open on this socket', 'not_started', frame.id);
        let url: URL;
        try {
            url = new URL(frame.path, this.origin);
        } catch {
            return this.error('invalid_frame', 'The path is not valid', 'not_started', frame.id);
        }
        if (url.origin !== this.origin || frame.path.includes('#') || frame.path.startsWith('//'))
            return this.error('invalid_frame', 'The path is not valid', 'not_started', frame.id);
        if (frame.method === 'GET' && frame.body !== undefined)
            return this.error('invalid_frame', 'A GET request takes no body', 'not_started', frame.id);
        const lanes = this.host.admit(frame.method, url.pathname);
        if (!lanes)
            return this.error(
                'unsupported_route',
                `${frame.method} ${url.pathname} is not served on this socket`,
                'not_started',
                frame.id
            );
        if (!lanes.includes(frame.lane))
            return this.error(
                'unsupported_lane',
                `${frame.method} ${url.pathname} does not run on the ${frame.lane} lane`,
                'not_started',
                frame.id,
                { lanes }
            );
        const timeoutMs = Math.min(frame.timeoutMs ?? this.limits.defaultTimeoutMs, this.limits.maxTimeoutMs);
        const pending: Pending = {
            id: frame.id,
            frame,
            url,
            pool:
                frame.lane !== 'background'
                    ? 'foreground'
                    : this.host.slow?.is(frame.method, url.pathname, url.search)
                      ? 'slow'
                      : 'background',
            controller: new AbortController(),
            timer: setTimeout(() => this.expire(pending), timeoutMs),
            admittedAt: performance.now(),
            done: false,
        };
        if (this.host.diagnostics) {
            pending.slowTimer = setTimeout(() => {
                if (pending.done) return;
                pending.slowReported = true;
                this.logRequest(pending, 'slow');
            }, this.host.diagnostics.slowAfterMs ?? SLOW_REQUEST_MS);
        }
        this.requests.set(frame.id, pending);
        this.queueOf(pending).push(pending);
        if (this.canSendBackground()) {
            if (
                !this.send(
                    JSON.stringify({ v: INTERACTIVE_VERSION, type: 'request-state', id: frame.id, state: 'queued' })
                )
            )
                return;
        }
        this.pump();
    }

    private queueOf(pending: Pending): Pending[] {
        return this.queues[pending.pool === 'slow' ? 'slow' : pending.frame.lane];
    }

    private permits(pool: Pool): number {
        if (pool === 'slow') return this.limits.maxSlow ?? MAX_INTERACTIVE_SLOW;
        return pool === 'background' ? this.limits.maxBackground : this.limits.maxForeground;
    }

    private expire(pending: Pending): void {
        if (pending.done) return;
        this.end(pending, 'timeout', 'The request took longer than its time limit');
    }

    private cancel(id: string): void {
        const pending = this.requests.get(id);
        if (!pending) return;
        this.end(pending, 'canceled', 'The request was canceled');
    }

    /** Ends an open request without its answer: taken out of its queue when it waits, told through its signal when it runs. */
    private end(pending: Pending, code: 'timeout' | 'canceled', message: string): void {
        if (pending.startedAt === undefined) {
            const queue = this.queueOf(pending);
            const index = queue.indexOf(pending);
            if (index >= 0) queue.splice(index, 1);
        } else {
            pending.controller.abort(new DOMException(message, code === 'timeout' ? 'TimeoutError' : 'AbortError'));
        }
        this.finish(
            pending,
            JSON.stringify(
                interactiveError(code, message, pending.startedAt === undefined ? 'not_started' : 'unknown', pending.id)
            ),
            code
        );
    }

    /** One bounded, sanitized line for a slow request (including permits held by otherwise finished requests). */
    private logRequest(pending: Pending, event: string): void {
        const diagnostics = this.host.diagnostics;
        if (!diagnostics) return;
        try {
            const now = performance.now();
            const describe = (request: Pending) => ({
                method: request.frame.method,
                route: diagnostics.describeRoute(request.frame.method, request.url.pathname),
                lane: request.frame.lane,
                queuedMs: Math.round((request.startedAt ?? now) - request.admittedAt),
                executionMs: request.startedAt === undefined ? 0 : Math.round(now - request.startedAt),
                ...(request.controller.signal.aborted && { aborted: true }),
            });
            const blockers =
                pending.startedAt === undefined
                    ? [...this.executing].filter(request => request.pool === pending.pool).map(describe)
                    : undefined;
            console.warn(
                '[clowdy] interactive request ' +
                    JSON.stringify({
                        at: new Date().toISOString(),
                        event,
                        sessionId: this.id,
                        transport: this.transport,
                        ...describe(pending),
                        phase: pending.startedAt === undefined ? 'queued' : 'executing',
                        ...(blockers && {
                            blockers,
                            running: this.running[pending.pool],
                            permits: this.permits(pending.pool),
                            ...(pending.pool === 'slow' &&
                                this.host.slow && {
                                    allSessions: {
                                        running: this.host.slow.gate.active,
                                        permits: this.host.slow.gate.limit,
                                    },
                                }),
                            queued: {
                                control: this.queues.control.length,
                                interactive: this.queues.interactive.length,
                                background: this.queues.background.length,
                                slow: this.queues.slow.length,
                            },
                            bufferedBytes: this.socket.bufferedAmount(),
                        }),
                    })
            );
        } catch {
            // Diagnostics must never keep a route waiting or holding its permit.
        }
    }

    private isSlow(pending: Pending): boolean {
        return (
            pending.slowReported === true ||
            performance.now() - pending.admittedAt >= (this.host.diagnostics?.slowAfterMs ?? SLOW_REQUEST_MS)
        );
    }

    private finish(pending: Pending, text: string, outcome = 'answered'): void {
        if (pending.done) return;
        pending.done = true;
        clearTimeout(pending.timer);
        clearTimeout(pending.slowTimer);
        if (this.host.diagnostics && (this.isSlow(pending) || outcome === 'timeout')) this.logRequest(pending, outcome);
        // The id may be used again at once, even while a canceled route still runs: its answer is dropped, its permit held until it ends.
        if (this.requests.get(pending.id) === pending) this.requests.delete(pending.id);
        this.send(text);
    }

    private next(allowBackground: boolean): Pending | undefined {
        if (this.running.foreground < this.limits.maxForeground) {
            const pending = this.queues.control.shift() ?? this.queues.interactive.shift();
            if (pending) return pending;
        }
        if (!allowBackground) return undefined;
        if (this.queues.background.length > 0 && this.running.background < this.limits.maxBackground)
            return this.queues.background.shift();
        // The gate's permit is taken here and given back when the route returns (`run`).
        if (
            this.queues.slow.length > 0 &&
            this.running.slow < this.permits('slow') &&
            this.host.slow?.gate.take(this.wake)
        )
            return this.queues.slow.shift();
        return undefined;
    }

    /** Starts what the permits allow, while the client keeps reading what it was sent. */
    private pump(): void {
        while (!this.closed && this.canSend()) {
            const pending = this.next(this.canSendBackground());
            if (!pending) return;
            void this.run(pending);
        }
    }

    private async run(pending: Pending): Promise<void> {
        // Authorization can wait on storage. Reserve the lane before yielding.
        this.running[pending.pool]++;
        this.executing.add(pending);
        const { frame } = pending;
        try {
            const authorization = this.host.authorize?.() ?? true;
            const authorized = typeof authorization === 'boolean' ? authorization : await authorization;
            if (pending.done || this.closed) return;
            if (!authorized) {
                this.finish(
                    pending,
                    JSON.stringify(
                        interactiveError('revoked', 'The credential is no longer valid', 'not_started', pending.id)
                    ),
                    'revoked'
                );
                this.close(INTERACTIVE_CLOSE.revoked, 'The credential is no longer valid');
                return;
            }
            if (
                !this.send(
                    JSON.stringify({ v: INTERACTIVE_VERSION, type: 'request-state', id: pending.id, state: 'started' })
                )
            )
                return;
            pending.startedAt = performance.now();
            const request = new Request(pending.url, {
                method: frame.method,
                signal: pending.controller.signal,
                ...(frame.body !== undefined && {
                    body: JSON.stringify(frame.body),
                    headers: { 'content-type': 'application/json' },
                }),
            });
            const response = await this.host.dispatch(request);
            if (pending.done) {
                await response.body?.cancel().catch(() => undefined);
                return;
            }
            if (response.body && !isJson(response)) {
                await response.body.cancel().catch(() => undefined);
                this.finish(
                    pending,
                    JSON.stringify(
                        interactiveError(
                            'unsupported_response',
                            'The route did not answer with JSON',
                            'completed',
                            pending.id,
                            { status: response.status }
                        )
                    ),
                    'unsupported_response'
                );
                return;
            }
            const text = await readCapped(response, this.limits.maxResponseBytes);
            if (text === undefined) {
                this.finish(
                    pending,
                    JSON.stringify(
                        interactiveError(
                            'response_too_large',
                            'The answer is larger than the socket carries',
                            'completed',
                            pending.id,
                            { status: response.status, limit: this.limits.maxResponseBytes }
                        )
                    ),
                    'response_too_large'
                );
                return;
            }
            this.finish(
                pending,
                `{"v":${INTERACTIVE_VERSION},"type":"response","id":${JSON.stringify(pending.id)},"status":${response.status},"body":${text.trim() === '' ? 'null' : text}}`,
                `http:${response.status}`
            );
        } catch (error) {
            if (!pending.done) {
                console.error(`[clowdy] interactive ${frame.method} ${pending.url.pathname} failed:`, error);
                this.finish(
                    pending,
                    JSON.stringify(
                        interactiveError('internal', 'The target failed to handle the request', 'unknown', pending.id)
                    ),
                    'internal'
                );
            }
        } finally {
            this.executing.delete(pending);
            this.running[pending.pool]--;
            if (pending.pool === 'slow') this.host.slow?.gate.release();
            if (this.host.diagnostics && pending.controller.signal.aborted && this.isSlow(pending))
                this.logRequest(pending, 'released');
            this.pump();
        }
    }

    private subscribe(frame: InteractiveSubscribe): void {
        const feed = this.host.feed;
        if (!feed) return this.error('unsupported_route', 'This target has no change feed', 'not_started', frame.id);
        if (this.subscriptions.size >= this.limits.maxSubscriptions)
            return this.error('overloaded', 'Too many subscriptions are open on this socket', 'not_started', frame.id);
        const head = feed.head();
        const cursor = frame.cursor ?? head;
        const refusal = feed.refusal(cursor);
        if (refusal) {
            const resync: InteractiveResync = {
                v: INTERACTIVE_VERSION,
                type: 'resync',
                id: frame.id,
                details: refusal,
            };
            this.send(JSON.stringify(resync));
            return;
        }
        if (frame.cursor !== undefined && cursor < head && feed.tooFarBehind?.(cursor, frame.projectId)) {
            const resync: InteractiveResync = {
                v: INTERACTIVE_VERSION,
                type: 'resync',
                id: frame.id,
                details: { reason: 'behind', cursor, head },
            };
            this.send(JSON.stringify(resync));
            return;
        }
        const subscription: Subscription = {
            id: frame.id,
            projectId: frame.projectId,
            position: cursor,
            skipItemsUpTo: frame.skipItems && feed.skipItemsUpTo?.(cursor),
            catchUpTo: frame.cursor !== undefined && cursor < head ? head : undefined,
            controller: new AbortController(),
        };
        this.subscriptions.set(frame.id, subscription);
        const subscribed: InteractiveSubscribed = {
            v: INTERACTIVE_VERSION,
            type: 'subscribed',
            id: frame.id,
            cursor,
            head,
            ...(subscription.skipItemsUpTo !== undefined && { itemsSkipped: true }),
        };
        this.send(JSON.stringify(subscribed));
        void this.follow(feed, subscription);
    }

    private unsubscribe(id: string): void {
        const subscription = this.subscriptions.get(id);
        if (!subscription) return;
        subscription.controller.abort();
        this.subscriptions.delete(id);
        this.send(JSON.stringify({ v: INTERACTIVE_VERSION, type: 'unsubscribed', id }));
    }

    private waitForDrain(signal: AbortSignal): Promise<void> {
        return new Promise(resolve => {
            const wake = () => {
                this.drained.delete(wake);
                signal.removeEventListener('abort', wake);
                resolve();
            };
            this.drained.add(wake);
            signal.addEventListener('abort', wake, { once: true });
        });
    }

    /** Sends the feed from the subscription's cursor at the pace the client reads it; ends with `resync` when the pruner passes it. */
    private async follow(feed: InteractiveFeed, subscription: Subscription): Promise<void> {
        const { signal } = subscription.controller;
        const prefix = `{"v":${INTERACTIVE_VERSION},"type":"event","id":${JSON.stringify(subscription.id)},"event":`;
        try {
            while (!signal.aborted && !this.closed) {
                if (!this.canSendBackground()) {
                    await this.waitForDrain(signal);
                    continue;
                }
                const refusal = feed.refusal(subscription.position);
                if (refusal?.reason === 'pruned') {
                    this.subscriptions.delete(subscription.id);
                    const resync: InteractiveResync = {
                        v: INTERACTIVE_VERSION,
                        type: 'resync',
                        id: subscription.id,
                        details: refusal,
                    };
                    this.send(JSON.stringify(resync));
                    return;
                }
                const batch = feed.batch
                    ? feed.batch(subscription.position, subscription.projectId, FEED_BATCH, subscription.skipItemsUpTo)
                    : {
                          rows: feed.rows(subscription.position, subscription.projectId, FEED_BATCH),
                          nextCursor: subscription.position,
                      };
                if (batch.rows.length === 0) {
                    subscription.position = Math.max(subscription.position, batch.nextCursor);
                    if (subscription.catchUpTo !== undefined) {
                        const caughtUpCursor = Math.max(subscription.position, subscription.catchUpTo);
                        subscription.position = caughtUpCursor;
                        subscription.catchUpTo = undefined;
                        const caughtUp: InteractiveCaughtUp = {
                            v: INTERACTIVE_VERSION,
                            type: 'caught-up',
                            id: subscription.id,
                            cursor: caughtUpCursor,
                        };
                        if (signal.aborted || !this.send(JSON.stringify(caughtUp))) return;
                    }
                    await feed.wait(FEED_IDLE_MS, signal);
                    continue;
                }
                let sent = 0;
                for (const row of batch.rows) {
                    if (signal.aborted || !this.send(`${prefix}${row.json}}`)) return;
                    subscription.position = Math.max(subscription.position, row.cursor);
                    sent++;
                    // Stop mid-batch when the client falls behind; the loop waits for the drain and goes on from this cursor.
                    if (!this.canSendBackground()) break;
                }
                // Only a batch that went out whole passes the rows filtered out behind it: the rest of a stopped one is still to be sent.
                if (sent === batch.rows.length)
                    subscription.position = Math.max(subscription.position, batch.nextCursor);
                if (subscription.catchUpTo !== undefined && subscription.position >= subscription.catchUpTo) {
                    const caughtUpCursor = subscription.position;
                    subscription.catchUpTo = undefined;
                    const caughtUp: InteractiveCaughtUp = {
                        v: INTERACTIVE_VERSION,
                        type: 'caught-up',
                        id: subscription.id,
                        cursor: caughtUpCursor,
                    };
                    if (signal.aborted || !this.send(JSON.stringify(caughtUp))) return;
                }
                // Let requests and other subscriptions run between batches.
                await new Promise(resolve => setImmediate(resolve));
            }
        } catch (error) {
            if (signal.aborted || this.closed) return;
            console.error('[clowdy] interactive subscription failed:', error);
            this.subscriptions.delete(subscription.id);
            this.error('internal', 'The change feed failed', 'not_started', subscription.id);
        }
    }
}
