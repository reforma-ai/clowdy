import {
    INTERACTIVE_LIMITS,
    INTERACTIVE_VERSION,
    PROTOCOL_HEADER,
    PROTOCOL_VERSION,
    tokenFromTerminalProtocols,
} from '@clowdy/protocol';

import { HttpTransport, type HttpTransportOptions } from './httpTransport';

import type { OpenSocket, SocketLike } from './interactiveSocket';
import type { Transport } from './transport';

/** For tests: a transport that behaves like `base` except for the methods in `overrides`. */
export function overrideTransport<T extends Transport>(base: T, overrides: Partial<Transport>): T {
    return new Proxy(base, {
        get: (target, key: keyof Transport) => {
            if (key in overrides) return overrides[key];
            const value = target[key];
            return typeof value === 'function' ? value.bind(target) : value;
        },
    });
}

/**
 * For tests: interactive sockets served by a `fetch` double, as the daemon's socket serves each request through its HTTP router. A request frame
 * becomes the same HTTP request (bearer, protocol header, JSON body, a signal its `cancel` aborts) and its `Response` the `response` frame; a
 * fetch that throws is an `internal` error the route may have run (`unknown`). A subscription starts and stays silent.
 */
export function socketOverFetch(fetchImpl: typeof fetch): OpenSocket {
    return (url, protocols) => {
        const token = tokenFromTerminalProtocols(protocols.join(',')) ?? '';
        const base = url.replace(/^ws/, 'http').replace(/\/v1\/interactive.*$/, '');
        const running = new Map<string, AbortController>();
        const socket: SocketLike & { readyState: number } = {
            readyState: 0,
            onopen: null,
            onmessage: null,
            onclose: null,
            onerror: null,
            send(text) {
                const frame = JSON.parse(text);
                const reply = (value: Record<string, unknown>) =>
                    queueMicrotask(() =>
                        socket.onmessage?.({ data: JSON.stringify({ v: INTERACTIVE_VERSION, ...value }) })
                    );
                if (frame.type === 'subscribe')
                    return reply({ type: 'subscribed', id: frame.id, cursor: frame.cursor ?? 0 });
                if (frame.type === 'unsubscribe') return reply({ type: 'unsubscribed', id: frame.id });
                if (frame.type === 'cancel') {
                    running.get(frame.id)?.abort(new DOMException('The request was canceled', 'AbortError'));
                    return;
                }
                const controller = new AbortController();
                running.set(frame.id, controller);
                void (async () => {
                    try {
                        const response = await fetchImpl(`${base}${frame.path}`, {
                            // A GET goes without a method, as the transport's own fetch calls do.
                            ...(frame.method !== 'GET' && { method: frame.method }),
                            headers: {
                                authorization: `Bearer ${token}`,
                                [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
                                ...(frame.body !== undefined && { 'content-type': 'application/json' }),
                            },
                            ...(frame.body !== undefined && { body: JSON.stringify(frame.body) }),
                            signal: controller.signal,
                        });
                        const text = await response.text();
                        let body: unknown = null;
                        try {
                            body = text === '' ? null : JSON.parse(text);
                        } catch {
                            return reply({
                                type: 'error',
                                id: frame.id,
                                code: 'unsupported_response',
                                message: `The route answered with something that is not JSON (${response.status})`,
                                outcome: 'completed',
                            });
                        }
                        if (controller.signal.aborted) return;
                        reply({ type: 'response', id: frame.id, status: response.status, body });
                    } catch (error) {
                        reply({
                            type: 'error',
                            id: frame.id,
                            code: controller.signal.aborted ? 'canceled' : 'internal',
                            message: error instanceof Error ? error.message : String(error),
                            outcome: 'unknown',
                        });
                    } finally {
                        running.delete(frame.id);
                    }
                })();
            },
            close(code = 1000, reason = '') {
                socket.readyState = 3;
                queueMicrotask(() => socket.onclose?.({ code, reason }));
            },
        };
        queueMicrotask(() => {
            socket.readyState = 1;
            socket.onopen?.({});
            socket.onmessage?.({
                data: JSON.stringify({
                    v: INTERACTIVE_VERSION,
                    type: 'ready',
                    session: 'test',
                    protocol: PROTOCOL_VERSION,
                    limits: INTERACTIVE_LIMITS,
                }),
            });
        });
        return socket;
    };
}

/** For tests: an `HttpTransport` whose interactive sockets are served by its `fetch` double (`socketOverFetch`). */
export class TestHttpTransport extends HttpTransport {
    constructor(options: HttpTransportOptions) {
        super({
            ...options,
            openSocket: options.openSocket ?? socketOverFetch(options.fetch ?? fetch),
        });
    }
}

/** For tests: one interactive socket a test drives by hand. */
export interface ScriptedSocket extends SocketLike {
    readyState: number;
    /** What the client sees waiting in the send buffer; a test sets it to hold frames back. */
    bufferedAmount: number;
    url: string;
    protocols: string[];
    /** Frames the client sent, parsed. */
    sent: Array<Record<string, any>>;
    closedWith?: { code?: number; reason?: string };
    /** The server's first frame. */
    ready(limits?: Partial<typeof INTERACTIVE_LIMITS>, protocol?: number): void;
    /** A server frame (`v` is added). */
    reply(frame: Record<string, unknown>): void;
    /** The socket closes from the server's side or the network. */
    drop(code?: number, reason?: string): void;
}

/** For tests: interactive sockets the test opens, answers and drops by hand, in the order the client opened them. */
export function scriptedSockets(): { open: OpenSocket; sockets: ScriptedSocket[] } {
    const sockets: ScriptedSocket[] = [];
    const open: OpenSocket = (url, protocols) => {
        const socket: ScriptedSocket = {
            url,
            protocols,
            sent: [],
            readyState: 0,
            bufferedAmount: 0,
            onopen: null,
            onmessage: null,
            onclose: null,
            onerror: null,
            send(text) {
                if (socket.readyState !== 1) throw new Error('The socket is not open');
                socket.sent.push(JSON.parse(text));
            },
            close(code, reason) {
                socket.closedWith = { code, reason };
                socket.readyState = 3;
            },
            ready(limits = {}, protocol = PROTOCOL_VERSION) {
                socket.readyState = 1;
                socket.onopen?.({});
                socket.reply({
                    type: 'ready',
                    session: `s${sockets.indexOf(socket)}`,
                    protocol,
                    limits: { ...INTERACTIVE_LIMITS, ...limits },
                });
            },
            reply(frame) {
                socket.onmessage?.({ data: JSON.stringify({ v: INTERACTIVE_VERSION, ...frame }) });
            },
            drop(code = 1006, reason = '') {
                socket.readyState = 3;
                socket.onclose?.({ code, reason });
            },
        };
        sockets.push(socket);
        return socket;
    };
    return { open, sockets };
}
