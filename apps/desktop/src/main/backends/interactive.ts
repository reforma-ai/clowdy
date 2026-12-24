import { createHash, randomUUID } from 'node:crypto';
import { BACKEND_PROTOCOL_VERSION, INTERACTIVE_SUBPROTOCOL } from '@clowdy/protocol';
import WebSocket from 'ws';

import { BACKEND_LANES, BackendPool, callBackend } from './client';

import type { InteractiveServerFrame } from '@clowdy/protocol';
import type { BackendResponse } from '../../shared/backends';
import type { BackendCall, BackendTarget } from './client';

const failure = (outcome: 'unknown' | 'not_started' | 'completed', message: string): BackendResponse => ({
    ok: false,
    status: 0,
    error: outcome === 'unknown' ? 'unknown_outcome' : outcome === 'completed' ? 'completed_outcome' : 'unreachable',
    message,
});

class Connection {
    readonly socket: WebSocket;
    readonly ready: Promise<boolean>;
    readonly pending = new Map<string, (response: BackendResponse, meta?: { tooLarge?: boolean }) => void>();
    closed = false;
    wasReady = false;
    private heartbeat: ReturnType<typeof setInterval> | undefined;
    private admitted = 0;
    private openingFailure: BackendResponse | undefined;

    constructor(target: BackendTarget) {
        const url = new URL('/v1/interactive', target.url);
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        this.socket = new WebSocket(url, [INTERACTIVE_SUBPROTOCOL], {
            headers: {
                authorization: `Bearer ${target.token}`,
                'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
            },
            ...(target.ca && { ca: target.ca }),
            followRedirects: false,
            handshakeTimeout: 15_000,
            maxPayload: 4 * 1024 * 1024 + 4096,
        });
        this.ready = new Promise(resolve => {
            const timer = setTimeout(() => {
                resolve(false);
                this.close();
            }, 15_000);
            const finish = (value: boolean) => {
                clearTimeout(timer);
                resolve(value);
            };
            this.socket.on('message', (raw, binary) => {
                let value: unknown;
                try {
                    value = JSON.parse(raw.toString());
                } catch {
                    this.close();
                    return;
                }
                const record = value as Record<string, unknown> | null;
                if (
                    binary ||
                    !record ||
                    record.v !== 1 ||
                    !['ready', 'request-state', 'response', 'error'].includes(String(record.type))
                ) {
                    this.close();
                    return;
                }
                if (
                    (record.type === 'response' &&
                        (typeof record.id !== 'string' ||
                            !Number.isInteger(record.status) ||
                            Number(record.status) < 100 ||
                            Number(record.status) > 599 ||
                            !('body' in record))) ||
                    (record.type === 'error' &&
                        (typeof record.message !== 'string' ||
                            !['not_started', 'unknown', 'completed'].includes(String(record.outcome))))
                ) {
                    this.close();
                    return;
                }
                const frame = value as InteractiveServerFrame;
                if (frame.type === 'ready') {
                    if (frame.protocol !== BACKEND_PROTOCOL_VERSION) {
                        this.close();
                        return;
                    }
                    if (this.closed || this.wasReady) return;
                    this.wasReady = true;
                    this.heartbeat = setInterval(() => {
                        if (!this.closed && this.socket.readyState === WebSocket.OPEN) {
                            try {
                                this.socket.ping();
                            } catch {
                                // Socket errors propagate through the 'error'/'close' handlers.
                            }
                        }
                    }, 25_000);
                    this.heartbeat.unref();
                    finish(true);
                } else if (frame.type === 'response') {
                    const body = frame.body as Record<string, unknown> | null;
                    this.pending.get(frame.id)?.(
                        frame.status >= 200 && frame.status < 300
                            ? { ok: true, status: frame.status, body: frame.body }
                            : {
                                  ok: false,
                                  status: frame.status,
                                  error: typeof body?.error === 'string' ? body.error : 'invalid',
                                  ...(typeof body?.message === 'string' && { message: body.message }),
                              }
                    );
                } else if (frame.type === 'error' && frame.id) {
                    this.pending.get(frame.id)?.(
                        frame.code === 'revoked'
                            ? { ok: false, status: 401, error: 'unauthorized' }
                            : failure(frame.outcome, frame.message),
                        { tooLarge: frame.code === 'response_too_large' }
                    );
                }
            });
            this.socket.on('unexpected-response', (_request, response) => {
                response.resume();
                this.openingFailure = {
                    ok: false,
                    status: response.statusCode ?? 0,
                    error:
                        response.statusCode === 401 || response.statusCode === 403
                            ? 'unauthorized'
                            : 'protocol_mismatch',
                };
                finish(false);
                this.close();
            });
            this.socket.on('error', () => {
                finish(false);
                this.close();
            });
            this.socket.on('close', () => {
                finish(false);
                this.close();
            });
        });
    }

    async call(
        target: BackendTarget,
        call: BackendCall
    ): Promise<{ response: BackendResponse; tooLarge?: boolean; droppedOnReused?: boolean }> {
        if (this.admitted >= 64) return { response: { ok: false, status: 0, error: 'busy' } };
        this.admitted++;
        const reused = this.wasReady;
        try {
            const { response, tooLarge } = await this.exchange(target, call);
            const droppedOnReused =
                reused &&
                this.closed &&
                !target.signal?.aborted &&
                response.ok === false &&
                response.status === 0 &&
                response.error === 'unknown_outcome';
            return { response, tooLarge, droppedOnReused };
        } finally {
            this.admitted--;
        }
    }

    private async exchange(
        target: BackendTarget,
        call: BackendCall
    ): Promise<{ response: BackendResponse; tooLarge?: boolean }> {
        if (this.pending.size >= 64) return { response: { ok: false, status: 0, error: 'busy' } };
        const id = randomUUID();
        const text = JSON.stringify({
            v: 1,
            type: 'request',
            id,
            method: call.method,
            path: call.path,
            lane:
                call.lane === 'background'
                    ? 'background'
                    : call.lane === 'control' || call.method !== 'GET'
                      ? 'control'
                      : 'interactive',
            ...(call.body !== undefined && { body: call.body }),
            timeoutMs: Math.min(call.timeoutMs ?? 15_000, 300_000),
        });
        if (Buffer.byteLength(text) > 1024 * 1024)
            return { response: failure('not_started', 'The backend request exceeds the interactive capacity') };
        const signal = target.signal
            ? AbortSignal.any([target.signal, AbortSignal.timeout(call.timeoutMs ?? 15_000)])
            : AbortSignal.timeout(call.timeoutMs ?? 15_000);
        let onAbort: (() => void) | undefined;
        const opened = await Promise.race([
            this.ready,
            new Promise<false>(resolve => {
                if (signal.aborted) resolve(false);
                else {
                    onAbort = () => resolve(false);
                    signal.addEventListener('abort', onAbort, { once: true });
                }
            }),
        ]);
        if (onAbort) signal.removeEventListener('abort', onAbort);
        if (!opened || this.closed || signal.aborted)
            return { response: this.openingFailure ?? failure('not_started', 'The backend connection is unavailable') };
        if (this.socket.bufferedAmount > 1024 * 1024)
            return { response: failure('not_started', 'The backend connection is busy') };
        return new Promise(resolve => {
            const finish = (response: BackendResponse, meta?: { tooLarge?: boolean }) => {
                this.pending.delete(id);
                signal.removeEventListener('abort', abort);
                resolve({ response, tooLarge: meta?.tooLarge });
            };
            const abort = () => {
                if (!this.closed) this.socket.send(JSON.stringify({ v: 1, type: 'cancel', id }));
                finish(failure('unknown', 'The request ended before its outcome was confirmed'));
            };
            this.pending.set(id, finish);
            signal.addEventListener('abort', abort, { once: true });
            this.socket.send(text, error => {
                if (error) this.close();
            });
        });
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        if (this.heartbeat) {
            clearInterval(this.heartbeat);
            this.heartbeat = undefined;
        }
        for (const finish of [...this.pending.values()])
            finish(failure('unknown', 'The connection closed before the outcome was confirmed'));
        this.socket.terminate();
    }
}

interface ScopeAdmission {
    foreground: number;
    background: number;
    waiting: { finish: (admitted: boolean) => void }[];
    closed: boolean;
}

function pump(admission: ScopeAdmission): void {
    const limit = admission.foreground > 0 ? 1 : BACKEND_LANES.background.sockets;
    while (!admission.closed && admission.background < limit && admission.waiting.length) {
        const waiter = admission.waiting.shift();
        if (!waiter) break;
        admission.background++;
        waiter.finish(true);
    }
}

function admitBackground(admission: ScopeAdmission, signal: AbortSignal): Promise<boolean> {
    return new Promise(resolve => {
        const waiter = {
            finish: (admitted: boolean) => {
                signal.removeEventListener('abort', abort);
                resolve(admitted);
            },
        };
        const abort = () => {
            const index = admission.waiting.indexOf(waiter);
            if (index !== -1) admission.waiting.splice(index, 1);
            waiter.finish(false);
        };
        signal.addEventListener('abort', abort, { once: true });
        admission.waiting.push(waiter);
        pump(admission);
    });
}

/** Main owns credentials and CA trust. Each account has separate foreground and background sessions; requests never replay. */
export class InteractiveBackendPool extends BackendPool {
    private readonly connections = new Map<
        string,
        { key: string; foreground: Connection; background: Connection; admission: ScopeAdmission }
    >();
    private stopped = false;

    override async call(target: BackendTarget, call: BackendCall): Promise<BackendResponse> {
        if (this.stopped) return failure('not_started', 'Backend connections are shutting down');
        if (call.method === 'POST' && /^\/v1\/machines\/[^/]+\/spaces\/[^/]+\/ensure(?:\?|$)/.test(call.path)) {
            // Provisioning runs on the backend's HTTP route, which can wait up to 160 seconds.
            return callBackend(target, { ...call, timeoutMs: call.timeoutMs ?? 165_000 });
        }
        const isSpaceImport = call.method === 'POST' && /^\/v1\/spaces\/[^/]+\/import(?:\?|$)/.test(call.path);
        const isMachineDaemonTunnel = /^\/v1\/machines\/[^/]+\/daemon(?:\/|\?|$)/.test(call.path);
        if (
            call.binary ||
            !target.token ||
            call.path.startsWith('/auth/') ||
            call.path === '/v1/session/revoke' ||
            isSpaceImport ||
            isMachineDaemonTunnel
        ) {
            return callBackend(target, isSpaceImport ? { ...call, timeoutMs: call.timeoutMs ?? 120_000 } : call);
        }
        const scope = target.scope ?? randomUUID();
        const key = createHash('sha256')
            .update(`${target.url}\0${target.ca ?? ''}\0${target.token}`)
            .digest('hex');
        let current = this.connections.get(scope);
        if (current?.key !== key) {
            this.close(scope);
            current = {
                key,
                foreground: new Connection(target),
                background: new Connection(target),
                admission: { foreground: 0, background: 0, waiting: [], closed: false },
            };
            this.connections.set(scope, current);
        }
        if (current.foreground.closed) current.foreground = new Connection(target);
        if (current.background.closed) current.background = new Connection(target);
        const admission = current.admission;
        const background = call.lane === 'background';
        const signal = target.signal
            ? AbortSignal.any([target.signal, AbortSignal.timeout(call.timeoutMs ?? 15_000)])
            : AbortSignal.timeout(call.timeoutMs ?? 15_000);
        if (signal.aborted) {
            if (!target.scope) this.close(scope);
            return failure('not_started', 'The backend request was aborted');
        }
        if (background && admission.waiting.length >= BACKEND_LANES.background.queue)
            return { ok: false, status: 0, error: 'busy' };
        // Waiting calls hold no wire capacity. Existing responses cannot be recalled from the shared link.
        if (background) {
            if (!(await admitBackground(admission, signal)))
                return failure('not_started', 'The backend request ended before admission');
        } else admission.foreground++;
        try {
            const slot = background ? 'background' : 'foreground';
            let outcome = await current[slot].call({ ...target, signal }, call);
            if (call.method === 'GET' && !this.stopped && !signal.aborted) {
                const active = this.connections.get(scope);
                if (outcome.droppedOnReused && active === current && active.key === key) {
                    if (active[slot].closed) active[slot] = new Connection(target);
                    outcome = await active[slot].call({ ...target, signal }, call);
                }
                if (outcome.tooLarge && !this.stopped && !signal.aborted) {
                    return await callBackend({ ...target, signal }, call);
                }
            }
            return outcome.response;
        } finally {
            if (background) admission.background--;
            else admission.foreground--;
            pump(admission);
            if (!target.scope) this.close(scope);
        }
    }

    override close(id: string): void {
        const entry = this.connections.get(id);
        this.connections.delete(id);
        if (entry) {
            entry.admission.closed = true;
            for (const waiter of entry.admission.waiting.splice(0)) waiter.finish(false);
        }
        entry?.foreground.close();
        entry?.background.close();
    }

    override dispose(): void {
        this.stopped = true;
        for (const id of this.connections.keys()) this.close(id);
    }
}
