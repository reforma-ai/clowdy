import { createHash } from 'node:crypto';
import { Agent as HttpAgent, request as httpRequest } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { getLocale } from '@clowdy/i18n';
import { BACKEND_PROTOCOL_VERSION, MAX_ATTACHMENT_BYTES } from '@clowdy/protocol';

import type { BackendBinaryResponse, BackendMethod, BackendResponse } from '../../shared/backends';

export const BACKEND_TIMEOUT_MS = 15_000;
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

/**
 * The kind of work a pooled call is. Each lane of a connection has its own sockets and its own queue, so reads that hang
 * on a slow backend never hold up a mutation, a sign-out or the connection checks.
 *
 * - `control`: mutations and the person's own actions (the default for every method but GET)
 * - `read`: the page's reads (the default for GET)
 * - `background`: the service's own checks
 *
 * Lanes share the link, and on a slow one a response the backend has sent holds up every answer behind it, whatever its
 * lane. So `background` gives way: while a `control` or `read` call of the scope is in flight it runs fewer calls at once
 * (`whileForeground`), and its other calls wait, at no cost to the link, instead of filling it.
 */
export type BackendLane = 'control' | 'read' | 'background';

export interface BackendLaneLimit {
    /** Requests in flight, and so open sockets, at most. */
    sockets: number;
    /** Requests waiting for a socket at most; one more is refused at once. */
    queue: number;
    /**
     * Requests in flight at most while a `control` or `read` call of the same scope is (`background` only). At least 1,
     * so a status check still goes out next to the person's own work.
     */
    whileForeground?: number;
}

export const BACKEND_LANES: Readonly<Record<BackendLane, BackendLaneLimit>> = {
    control: { sockets: 4, queue: 32 },
    read: { sockets: 4, queue: 64 },
    background: { sockets: 2, queue: 16, whileForeground: 1 },
};

/**
 * How long a free socket stays open for the next call. Below the backend's own keep-alive timeouts (Node's 5 s, Bun's
 * 10 s), so the client nearly always closes an idle socket before the server does.
 */
export const BACKEND_IDLE_MS = 3000;

export interface BackendTarget {
    url: string;
    signal?: AbortSignal;
    /** The bearer; absent for the desktop authorization routes, which carry their own proof in the body. */
    token?: string;
    /** PEM of the certificate authority to trust, for a self-signed backend. */
    ca?: string | null;
    /**
     * The saved connection this call belongs to. A `BackendPool` keeps its sockets for the next call of the same scope
     * while the address, certificate authority and credential stay the same. Absent: a connection for this call alone.
     */
    scope?: string;
}

export interface BackendCall {
    method: BackendMethod;
    /** Starts with `/v1/` (may carry a query), or is one of the native `/auth/desktop/*` routes. */
    path: string;
    body?: unknown;
    binary?: { bytes: ArrayBuffer; mediaType: string };
    rawBinary?: boolean;
    /** The whole call, the wait for a socket included. */
    timeoutMs?: number;
    /** For a pooled call; by default `read` for GET and `control` for the rest. */
    lane?: BackendLane;
}

/** A pooled call refused at once because its lane's queue is full: the backend is slow, not necessarily gone. */
export const BACKEND_BUSY = 'busy';

const unreachable = (message: string) =>
    ({
        ok: false,
        status: 0,
        error: 'unreachable',
        message,
    }) as const;

/** Node's own message for an aborted request, so a call aborted while it waits reads like one aborted in flight. */
const ABORTED = 'The operation was aborted';

function parse(text: string): unknown {
    if (text === '') return null;

    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
}

function address(url: string, path: string): URL | undefined {
    try {
        return new URL(path, `${url.replace(/\/+$/, '')}/`);
    } catch {
        return undefined;
    }
}

function deadline(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
    return signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
}

interface Exchange {
    result: Promise<{
        response: BackendResponse | BackendBinaryResponse;
        /** Failed on a kept-alive socket before any answer: the server had closed it and nothing reached the backend. */
        stale: boolean;
    }>;
    /** Settles once the request has let go of its socket: back to the pool, or destroyed. */
    released: Promise<void>;
}

/**
 * One HTTP exchange: bearer and protocol header, a JSON body, the certificate authority the person pinned and no redirect
 * followed (a redirect would carry the credential somewhere else). A transport failure is `status: 0`.
 */
function exchange(
    target: URL,
    { token, ca }: BackendTarget,
    method: BackendMethod,
    payload: string | Buffer | undefined,
    agent: HttpAgent | false,
    signal: AbortSignal,
    mediaType = 'application/json',
    rawBinary = false
): Exchange {
    const secure = target.protocol === 'https:';
    let answered = false;
    let settle!: (value: { response: BackendResponse | BackendBinaryResponse; stale: boolean }) => void;
    let release!: () => void;
    const result = new Promise<{ response: BackendResponse | BackendBinaryResponse; stale: boolean }>(resolve => {
        let settled = false;

        settle = value => {
            if (settled) return;

            settled = true;
            resolve(value);
        };
    });
    const released = new Promise<void>(resolve => {
        release = resolve;
    });
    const finish = (response: BackendResponse | BackendBinaryResponse, stale = false) => settle({ response, stale });
    const send = secure ? httpsRequest : httpRequest;
    const maxBytes = rawBinary ? MAX_ATTACHMENT_BYTES : MAX_RESPONSE_BYTES;
    const req = send(
        {
            protocol: target.protocol,
            hostname: target.hostname.replace(/^\[|\]$/g, ''),
            port: target.port || undefined,
            path: `${target.pathname}${target.search}`,
            method,
            agent,
            headers: {
                ...(target.pathname.startsWith('/auth/') ? { 'Accept-Language': getLocale() } : {}),
                ...(token !== undefined && { authorization: `Bearer ${token}` }),
                'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
                accept: rawBinary ? '*/*' : 'application/json',
                ...(payload !== undefined && {
                    'content-type': mediaType,
                    'content-length': Buffer.byteLength(payload),
                }),
            },
            ...(secure && ca && { ca }),
            signal,
        },
        response => {
            answered = true;
            const status = response.statusCode ?? 0;
            const chunks: Buffer[] = [];
            let size = 0;

            response.on('data', (chunk: Buffer) => {
                size += chunk.length;

                if (size > maxBytes) {
                    finish(unreachable('The backend answer is too large'));
                    req.destroy();

                    return;
                }

                chunks.push(chunk);
            });
            response.on('end', () => {
                const raw = Buffer.concat(chunks);
                if (rawBinary && status >= 200 && status < 300) {
                    const bytes = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
                    const contentType = String(response.headers['content-type'] ?? 'application/octet-stream');
                    finish({ ok: true, status, mediaType: contentType.split(';')[0]!.trim(), bytes });
                    return;
                }
                const parsed = parse(raw.toString('utf8'));

                if (status >= 300 && status < 400) {
                    finish({ ok: false, status, error: 'redirect', message: 'The backend redirected the request' });
                } else if (status >= 200 && status < 300 && parsed !== undefined) {
                    finish({ ok: true, status, body: parsed });
                } else {
                    const record = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as Record<
                        string,
                        unknown
                    >;

                    const { error: _error, message: _message, ...details } = record;

                    finish({
                        ok: false,
                        status,
                        error: typeof record.error === 'string' ? record.error : 'invalid',
                        ...(typeof record.message === 'string' && { message: record.message }),
                        ...(Object.keys(details).length > 0 && { details }),
                    });
                }
            });
            response.on('error', error => finish(unreachable(error.message)));
            response.on('close', () => finish(unreachable('The connection closed early')));
        }
    );

    req.on('error', error => {
        const code = (error as NodeJS.ErrnoException).code;
        const stale =
            req.reusedSocket &&
            !answered &&
            !signal.aborted &&
            (code === 'ECONNRESET' || code === 'EPIPE' || error.message === 'socket hang up');

        finish(unreachable(error.message), stale);
    });
    req.on('close', () => release());
    req.end(payload);

    return { result, released };
}

function payloadOf(call: BackendCall, pathname: string): string | Buffer | undefined {
    if (call.binary) return Buffer.from(call.binary.bytes);
    const body = call.body;
    if (
        call.method === 'POST' &&
        body !== null &&
        typeof body === 'object' &&
        !Array.isArray(body) &&
        /^\/auth\/(register(?:\/(?:start|resend|verify|complete))?|recover|reset|email(?:\/confirm)?|login)$/.test(
            pathname
        )
    ) {
        return JSON.stringify({ ...body, locale: getLocale() });
    }
    return JSON.stringify(body);
}

/**
 * One request to a backend on a connection of its own, closed after it: for calls outside a saved connection's lifecycle
 * (sign-in, a credential not saved yet, revoking a replaced one).
 */
export async function callBackend(target: BackendTarget, call: BackendCall): Promise<BackendResponse> {
    const url = address(target.url, call.path);

    if (!url) return unreachable('The backend address is not valid');

    const signal = deadline(target.signal, call.timeoutMs ?? BACKEND_TIMEOUT_MS);

    return (
        await exchange(
            url,
            target,
            call.method,
            payloadOf(call, url.pathname),
            false,
            signal,
            call.binary?.mediaType,
            false
        ).result
    ).response as BackendResponse;
}

export async function callBackendBinary(target: BackendTarget, call: BackendCall): Promise<BackendBinaryResponse> {
    const url = address(target.url, call.path);

    if (!url) return unreachable('The backend address is not valid');

    const signal = deadline(target.signal, call.timeoutMs ?? BACKEND_TIMEOUT_MS);

    return (
        await exchange(
            url,
            target,
            call.method,
            payloadOf(call, url.pathname),
            false,
            signal,
            call.binary?.mediaType,
            true
        ).result
    ).response as BackendBinaryResponse;
}

interface Waiter {
    signal: AbortSignal;
    admit: (admitted: boolean) => void;
}

/**
 * One lane of one scope: kept-alive sockets of its own, a bound on calls in flight and a bounded FIFO of the rest. The
 * bound is `capacity()`, at most `limit.sockets`; `onChange` hears when the calls in flight change.
 */
class Lane {
    readonly #agent: HttpAgent;
    readonly #limit: BackendLaneLimit;
    readonly #capacity: () => number;
    readonly #onChange: () => void;
    readonly #waiting: Waiter[] = [];
    #active = 0;
    #closed = false;

    constructor(
        secure: boolean,
        ca: string | null | undefined,
        limit: BackendLaneLimit,
        idleMs: number,
        capacity: () => number = () => limit.sockets,
        onChange: () => void = () => undefined
    ) {
        const options = {
            keepAlive: true,
            maxSockets: limit.sockets,
            maxFreeSockets: limit.sockets,
            // Destroys a free socket idle this long; a socket in use only reports it, and the call's deadline governs.
            timeout: idleMs,
            scheduling: 'lifo' as const,
        };

        this.#limit = limit;
        this.#capacity = capacity;
        this.#onChange = onChange;
        this.#agent = secure ? new HttpsAgent({ ...options, ...(ca && { ca }) }) : new HttpAgent(options);
    }

    async call(url: URL, target: BackendTarget, call: BackendCall, signal: AbortSignal): Promise<BackendResponse> {
        return (await this.#call(url, target, call, signal, false)) as BackendResponse;
    }

    async callBinary(
        url: URL,
        target: BackendTarget,
        call: BackendCall,
        signal: AbortSignal
    ): Promise<BackendBinaryResponse> {
        return (await this.#call(url, target, { ...call, rawBinary: true }, signal, true)) as BackendBinaryResponse;
    }

    async #call(
        url: URL,
        target: BackendTarget,
        call: BackendCall,
        signal: AbortSignal,
        rawBinary: boolean
    ): Promise<BackendResponse | BackendBinaryResponse> {
        const admitted = await this.#admit(signal);

        if (admitted !== true) return admitted;

        let held: Promise<void> = Promise.resolve();

        try {
            const payload = payloadOf(call, url.pathname);
            let attempt = exchange(
                url,
                target,
                call.method,
                payload,
                this.#agent,
                signal,
                call.binary?.mediaType,
                rawBinary
            );
            let outcome = await attempt.result;

            held = attempt.released;

            // A read that met a socket the server had just closed never reached it: send it once more. A mutation is
            // never sent again, whatever happened to it.
            if (outcome.stale && call.method === 'GET' && !signal.aborted) {
                await attempt.released;
                attempt = exchange(
                    url,
                    target,
                    call.method,
                    payload,
                    this.#agent,
                    signal,
                    call.binary?.mediaType,
                    rawBinary
                );
                outcome = await attempt.result;
                held = attempt.released;
            }

            return outcome.response;
        } finally {
            void held.then(() => this.#release());
        }
    }

    /** True once the call may go; otherwise what to answer instead. */
    #admit(signal: AbortSignal): Promise<true | BackendResponse> | true | BackendResponse {
        if (this.#closed) return unreachable('The backend connection changed');
        if (signal.aborted) return unreachable(ABORTED);

        if (this.#active < this.#capacity()) {
            this.#active++;
            this.#onChange();

            return true;
        }

        if (this.#waiting.length >= this.#limit.queue) {
            return {
                ok: false,
                status: 0,
                error: BACKEND_BUSY,
                message: 'Too many requests are waiting for the backend',
            };
        }

        return new Promise(resolve => {
            const waiter: Waiter = {
                signal,
                admit: admitted => {
                    signal.removeEventListener('abort', onAbort);
                    resolve(admitted ? true : unreachable(this.#closed ? 'The backend connection changed' : ABORTED));
                },
            };
            const onAbort = () => {
                const index = this.#waiting.indexOf(waiter);

                if (index !== -1) this.#waiting.splice(index, 1);
                waiter.admit(false);
            };

            signal.addEventListener('abort', onAbort, { once: true });
            this.#waiting.push(waiter);
        });
    }

    #release(): void {
        this.#active--;
        this.pump();
        this.#onChange();

        if (this.#closed && this.#active === 0) {
            // After the socket's own release, which follows the request's `close` in the same tick.
            setImmediate(() => this.#agent.destroy());
        }
    }

    /** Admits waiting calls, in order, while the capacity allows: after a release, or once the capacity grows. */
    pump(): void {
        while (!this.#closed && this.#waiting.length > 0 && this.#active < this.#capacity()) {
            this.#active++;
            (this.#waiting.shift() as Waiter).admit(true);
        }
    }

    get active(): number {
        return this.#active;
    }

    get waiting(): number {
        return this.#waiting.length;
    }

    /**
     * No new call starts here: the waiting ones are refused and the free sockets closed. Calls in flight finish (a sign-out's
     * revocation among them) and their sockets are closed after them.
     */
    close(): void {
        if (this.#closed) return;

        this.#closed = true;

        for (const waiter of this.#waiting.splice(0)) waiter.admit(false);

        if (this.#active === 0) this.#agent.destroy();
        else for (const sockets of Object.values(this.#agent.freeSockets)) for (const s of sockets ?? []) s.destroy();
    }
}

interface Scope {
    /** A digest of the address, certificate authority and credential: the scope holds neither the token nor the PEM. */
    key: string;
    lanes: Record<BackendLane, Lane>;
}

export interface BackendPoolOptions {
    lanes?: Partial<Record<BackendLane, BackendLaneLimit>>;
    idleMs?: number;
}

/**
 * The backend connections of one `BackendService`: kept-alive HTTP/1 sockets per saved connection, never shared between
 * two of them, nor across a change of address, certificate authority or credential (that closes the old ones). Each scope
 * has a lane per kind of work with its own sockets and bounded queue; a call's deadline counts its wait for a socket.
 */
export class BackendPool {
    readonly #scopes = new Map<string, Scope>();
    readonly #lanes: Record<BackendLane, BackendLaneLimit>;
    readonly #idleMs: number;
    #closed = false;

    constructor({ lanes, idleMs = BACKEND_IDLE_MS }: BackendPoolOptions = {}) {
        this.#lanes = { ...BACKEND_LANES, ...lanes };
        this.#idleMs = idleMs;
    }

    /** `callBackend` on the scope's kept-alive sockets; a target without a scope gets a connection of its own. */
    async call(target: BackendTarget, call: BackendCall): Promise<BackendResponse> {
        if (target.scope === undefined) return callBackend(target, call);
        if (this.#closed) return unreachable('Backend connections are shutting down');

        const url = address(target.url, call.path);

        if (!url) return unreachable('The backend address is not valid');

        // The deadline starts now, so the wait for a socket counts against it.
        const signal = deadline(target.signal, call.timeoutMs ?? BACKEND_TIMEOUT_MS);
        const lane = call.lane ?? (call.method === 'GET' ? 'read' : 'control');

        return this.#scope(target.scope, url, target.ca, target.token).lanes[lane].call(url, target, call, signal);
    }

    async callBinary(target: BackendTarget, call: BackendCall): Promise<BackendBinaryResponse> {
        if (target.scope === undefined) return callBackendBinary(target, call);
        if (this.#closed) return unreachable('Backend connections are shutting down');

        const url = address(target.url, call.path);

        if (!url) return unreachable('The backend address is not valid');

        const signal = deadline(target.signal, call.timeoutMs ?? BACKEND_TIMEOUT_MS);
        const lane = call.lane ?? 'read';

        return this.#scope(target.scope, url, target.ca, target.token).lanes[lane].callBinary(
            url,
            target,
            call,
            signal
        );
    }

    #scope(id: string, url: URL, ca: string | null | undefined, token: string | undefined): Scope {
        const secure = url.protocol === 'https:';
        const key = createHash('sha256')
            .update(`${url.origin}\0${secure ? (ca ?? '') : ''}\0${token ?? ''}`)
            .digest('base64url');
        const current = this.#scopes.get(id);

        if (current?.key === key) return current;
        if (current) this.#closeScope(current);

        const limit = this.#lanes;
        const foreground = () => scope.lanes.control.active + scope.lanes.read.active;
        const yieldTo = () => scope.lanes.background.pump();
        const background = limit.background;
        const scope: Scope = {
            key,
            lanes: {
                control: new Lane(secure, ca, limit.control, this.#idleMs, undefined, yieldTo),
                read: new Lane(secure, ca, limit.read, this.#idleMs, undefined, yieldTo),
                background: new Lane(secure, ca, background, this.#idleMs, () =>
                    foreground() > 0
                        ? Math.min(background.sockets, Math.max(1, background.whileForeground ?? background.sockets))
                        : background.sockets
                ),
            },
        };

        this.#scopes.set(id, scope);

        return scope;
    }

    /** What a scope's lanes hold now: calls in flight and waiting. For tests and diagnostics. */
    stats(id: string): Record<BackendLane, { active: number; waiting: number }> | undefined {
        const scope = this.#scopes.get(id);

        if (!scope) return undefined;

        const of = (lane: Lane) => ({ active: lane.active, waiting: lane.waiting });

        return {
            control: of(scope.lanes.control),
            read: of(scope.lanes.read),
            background: of(scope.lanes.background),
        };
    }

    /** Ends a saved connection's sockets: after a sign-out, a removal, an edit or a refused identity. */
    close(id: string): void {
        const scope = this.#scopes.get(id);

        if (!scope) return;

        this.#scopes.delete(id);
        this.#closeScope(scope);
    }

    /** Closes every scope; later calls are refused. */
    dispose(): void {
        this.#closed = true;

        for (const id of [...this.#scopes.keys()]) this.close(id);
    }

    #closeScope(scope: Scope): void {
        for (const lane of Object.values(scope.lanes)) lane.close();
    }
}
