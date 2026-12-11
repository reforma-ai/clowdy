import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Transform } from 'node:stream';
import {
    BACKEND_PROTOCOL_VERSION,
    BACKEND_WORKSPACE_LIVE_OPERATIONS,
    type BackendWorkspaceSession,
    backendWorkspaceBody,
    backendWorkspaceDeadlineMs,
    classifyBackendWorkspaceRoute,
    FS_VERSION_HEADER,
    isTerminalSize,
    MAX_BACKEND_WORKSPACE_JSON_BYTES,
    MAX_BACKEND_WORKSPACE_WRITE_BYTES,
    MAX_TERMINAL_INPUT_BYTES,
    PROTOCOL_HEADER,
    TERMINAL_SUBPROTOCOL,
    tokenFromTerminalProtocols,
} from '@clowdy/protocol';
import { WebSocket, WebSocketServer } from 'ws';

import { type BackendTarget, callBackend } from './client';

import type { DaemonAddress } from '../remote/connection';

export interface WorkspaceSelection {
    connectionId: string;
    backendId: string;
    userId: string;
    machineId: string;
}

export type WorkspaceConnectionStatus = 'idle' | 'connecting' | 'connected' | 'offline' | 'revoked';

/** Main-only dependency: resolves the selected saved account and its current credential, never renderer input. */
export interface WorkspaceConnectionOptions {
    selection: WorkspaceSelection;
    requiredOperations?: readonly string[];
    resolve: (selection: Readonly<WorkspaceSelection>) => Promise<BackendTarget | undefined>;
    status?: (status: WorkspaceConnectionStatus) => void;
}

const ID = /^[A-Za-z0-9_-]{1,200}$/;
const RESPONSE_HEADERS = new Set([
    'content-type',
    'cache-control',
    'x-clowdy-version',
    'x-content-type-options',
    'content-security-policy',
    'x-accel-buffering',
]);

/** A dormant Stage 2 adapter. No IPC or environment selection activates this service yet. */
/** Backend-owned confirmation/status are finite session routes gated by the preview capability */
export function classifyWorkspaceAdapterRoute(method: unknown, target: unknown, transport: unknown) {
    const native = classifyBackendWorkspaceRoute(method, target, transport);
    if (native) return native;
    if (transport !== 'http' || typeof target !== 'string') return null;
    if (
        (method === 'POST' &&
            /^\/v1\/spaces\/[A-Za-z0-9_-]{1,200}\/chats\/[A-Za-z0-9_-]{1,200}\/worktree\/removals$/.test(target)) ||
        (method === 'GET' && /^\/v1\/worktree-removals\/[A-Za-z0-9_-]{1,200}$/.test(target))
    )
        return { operation: 'chat-worktree-removal-preview' as const, method, target, transport: 'http' as const };
    return null;
}

export class WorkspaceConnection {
    readonly #selection: Readonly<WorkspaceSelection>;
    readonly #secret = randomBytes(32).toString('hex');
    readonly #terminalServer = new WebSocketServer({
        noServer: true,
        clientTracking: false,
        maxPayload: MAX_TERMINAL_INPUT_BYTES,
        perMessageDeflate: false,
        handleProtocols: protocols => (protocols.has(TERMINAL_SUBPROTOCOL) ? TERMINAL_SUBPROTOCOL : false),
    });
    readonly #streams = new Set<AbortController>();
    readonly #closing = new Set<Promise<void>>();
    readonly #abort = new AbortController();
    #maintenance?: Promise<void>;
    #operations = new Set<string>();
    #server?: Server;
    #address?: DaemonAddress;
    #session?: BackendWorkspaceSession;
    #target?: BackendTarget;
    #timer?: ReturnType<typeof setTimeout>;
    #lease?: ReturnType<typeof setTimeout>;
    #stopped = false;
    #opening?: Promise<void>;
    #starting?: Promise<void>;
    #status: WorkspaceConnectionStatus = 'idle';

    constructor(private readonly options: WorkspaceConnectionOptions) {
        this.#selection = Object.freeze({ ...options.selection });
        if (!Object.values(this.#selection).every(value => ID.test(value)))
            throw new Error('Invalid workspace identity');
    }

    /** Negotiated names only; session credentials never cross this seam */
    get operations(): readonly string[] {
        return [...this.#operations];
    }

    get address(): DaemonAddress | undefined {
        return this.#stopped ? undefined : this.#address;
    }
    get status(): WorkspaceConnectionStatus {
        return this.#status;
    }

    #set(status: WorkspaceConnectionStatus): void {
        this.#status = status;
        this.options.status?.(status);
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
                else res.writeHead(502).end();
            });
        });
        this.#server.on('upgrade', (req, socket, head) => {
            this.#terminal(req, socket, head);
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

    /** Re-resolves credentials after offline loss; never replays a native request or a write. */
    reconnect(): Promise<void> {
        if (this.#stopped || this.#status === 'revoked' || this.#session) return Promise.resolve();
        this.#opening ??= this.#open().finally(() => {
            this.#opening = undefined;
        });
        return this.#opening;
    }

    #valid(value: unknown): value is BackendWorkspaceSession {
        const s = value as BackendWorkspaceSession | undefined;
        return (
            !!s &&
            ID.test(s.id) &&
            s.backendId === this.#selection.backendId &&
            s.userId === this.#selection.userId &&
            s.machineId === this.#selection.machineId &&
            Number.isFinite(s.expiresAt) &&
            s.expiresAt > Date.now() &&
            s.expiresAt <= Date.now() + 31_000 &&
            Array.isArray(s.operations) &&
            (this.options.requiredOperations ?? []).every(op => (s.operations as readonly string[]).includes(op)) &&
            s.operations.some(op => (BACKEND_WORKSPACE_LIVE_OPERATIONS as readonly unknown[]).includes(op))
        );
    }

    async #open(): Promise<void> {
        this.#set('connecting');
        try {
            const target = await this.options.resolve(this.#selection);
            if (this.#stopped) return;
            if (!target?.token) {
                this.#lose('revoked');
                return;
            }
            const url = new URL(target.url);
            if (
                url.username ||
                url.password ||
                url.pathname !== '/' ||
                url.search ||
                url.hash ||
                (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1'))
            ) {
                this.#lose('revoked');
                return;
            }
            const result = await callBackend(
                { ...target, signal: this.#abort.signal },
                {
                    method: 'POST',
                    path: `/v1/machines/${this.#selection.machineId}/workspace-sessions`,
                }
            );
            if (!result.ok) {
                this.#lose([401, 403, 404].includes(result.status) ? 'revoked' : 'offline');
                return;
            }
            if (!this.#valid(result.body)) {
                this.#lose('revoked');
                return;
            }
            if (this.#stopped) {
                await this.#closeSession(target, result.body);
                return;
            }
            this.#target = { ...target };
            this.#session = result.body;
            this.#negotiate(result.body);
            this.#set('connected');
            this.#schedule();
        } catch {
            if (!this.#stopped) this.#lose('offline');
        }
    }

    /** The session's own list decides what is served: an operation it does not advertise is never assumed. */
    #negotiate(session: BackendWorkspaceSession): void {
        this.#operations = new Set(
            session.operations.filter(op => (BACKEND_WORKSPACE_LIVE_OPERATIONS as readonly unknown[]).includes(op))
        );
    }

    /** One authoritative check at a time: resolver identity, then session renewal. */
    #revalidate(): Promise<void> {
        this.#maintenance ??= this.#maintain().finally(() => {
            this.#maintenance = undefined;
        });
        return this.#maintenance;
    }

    #schedule(): void {
        clearTimeout(this.#timer);
        clearTimeout(this.#lease);
        if (this.#session) {
            this.#lease = setTimeout(() => this.#lose('offline'), Math.max(0, this.#session.expiresAt - Date.now()));
            this.#lease.unref();
        }
        if (this.#stopped || this.#status === 'revoked') return;
        this.#timer = setTimeout(
            () => {
                void this.#revalidate();
            },
            this.#session ? Math.min(10_000, Math.max(1, (this.#session.expiresAt - Date.now()) / 3)) : 1000
        );
        this.#timer.unref();
    }

    async #maintain(): Promise<void> {
        const session = this.#session;
        const target = this.#target;
        if (!session || !target) {
            await this.reconnect();
            return;
        }
        try {
            const current = await this.options.resolve(this.#selection);
            if (this.#stopped || this.#session !== session) return;
            if (!current || current.token !== target.token || current.url !== target.url || current.ca !== target.ca) {
                this.#lose('revoked');
                return;
            }
            const result = await callBackend(
                { ...target, signal: this.#abort.signal },
                {
                    method: 'POST',
                    path: `/v1/workspace-sessions/${session.id}/renew`,
                }
            );
            if (this.#stopped || this.#session !== session) return;
            if (!result.ok || !this.#valid(result.body) || result.body.id !== session.id) {
                this.#lose(
                    !result.ok && (result.status === 0 || result.status === 404 || result.status === 502)
                        ? 'offline'
                        : 'revoked'
                );
                return;
            }
            this.#session = result.body;
            this.#negotiate(result.body);
            this.#schedule();
        } catch {
            if (!this.#stopped && this.#session === session) this.#lose('offline');
        }
    }

    #lose(status: 'offline' | 'revoked'): void {
        const session = this.#session;
        const target = this.#target;
        this.#session = undefined;
        this.#target = undefined;
        this.#operations = new Set();
        for (const stream of this.#streams) stream.abort();
        if (session && target) {
            const closing = this.#closeSession(target, session).finally(() => this.#closing.delete(closing));
            this.#closing.add(closing);
        }
        this.#set(status);
        this.#schedule();
    }

    async #serve(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse): Promise<void> {
        const supplied = Buffer.from(req.headers.authorization ?? '');
        const expected = Buffer.from(`Bearer ${this.#secret}`);
        const origin = req.headers.origin;
        const host = new URL(this.#address!.url).host;
        if (req.method === 'OPTIONS') {
            const method = req.headers['access-control-request-method'];
            const path = req.url ?? '';
            const kind =
                path.split('?')[0] === '/v1/events' || path.split('?')[0]?.endsWith('/fs/watch') ? 'sse' : 'http';
            const route = classifyWorkspaceAdapterRoute(method, path, kind);
            const requested = String(req.headers['access-control-request-headers'] ?? '')
                .toLowerCase()
                .split(',')
                .map(v => v.trim())
                .filter(Boolean);
            if (
                req.headers.host !== host ||
                origin !== 'app://clowdy' ||
                !route ||
                !requested.every(name =>
                    [
                        'authorization',
                        'content-type',
                        'if-match',
                        'if-none-match',
                        'last-event-id',
                        PROTOCOL_HEADER,
                    ].includes(name)
                )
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
            // The file manager reads a file's version from this header; the native daemon exposes it the same way.
            res.setHeader('access-control-expose-headers', FS_VERSION_HEADER);
            res.setHeader('vary', 'Origin');
        }
        const raw = req.url ?? '';
        const transport =
            raw.split('?')[0] === '/v1/events' || raw.split('?')[0]?.endsWith('/fs/watch') ? 'sse' : 'http';
        const route = classifyWorkspaceAdapterRoute(req.method, raw, transport);
        if (!route || !BACKEND_WORKSPACE_LIVE_OPERATIONS.some(op => op === route.operation)) {
            res.writeHead(400).end();
            return;
        }
        const session = this.#session;
        const target = this.#target;
        if (!session || !target || session.expiresAt <= Date.now()) {
            res.writeHead(503).end();
            return;
        }
        if (!this.#operations.has(route.operation)) {
            // The session does not offer it: a clear, native-shaped refusal, never an upstream guess.
            res.writeHead(501, { 'content-type': 'application/json' }).end('{"error":"unsupported"}');
            return;
        }
        if (this.#streams.size >= 8) {
            res.writeHead(429).end();
            return;
        }
        const bodyKind = backendWorkspaceBody(route.operation);
        const maxBodyBytes =
            bodyKind === 'json'
                ? MAX_BACKEND_WORKSPACE_JSON_BYTES
                : bodyKind === 'bytes'
                  ? MAX_BACKEND_WORKSPACE_WRITE_BYTES
                  : 0;
        if (Number(req.headers['content-length'] ?? 0) > maxBodyBytes) {
            res.writeHead(413).end();
            return;
        }
        // Leave room for the backend's own response-start deadline and its error response to arrive.
        const deadlineMs = backendWorkspaceDeadlineMs(route.operation) + 10_000;
        const controller = new AbortController();
        this.#streams.add(controller);
        const abort = () => controller.abort();
        res.once('close', abort);
        const headers: Record<string, string> = {
            authorization: `Bearer ${target.token}`,
            'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
        };
        for (const name of ['if-match', 'if-none-match', 'last-event-id']) {
            const value = req.headers[name];
            if (typeof value === 'string') headers[name] = value;
        }
        if (bodyKind !== 'none')
            headers['content-type'] = bodyKind === 'json' ? 'application/json' : 'application/octet-stream';
        const url = new URL(target.url);
        const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
        const upstream = send(
            url,
            {
                method: route.method,
                path: `/v1/workspace-sessions/${session.id}/${route.target.slice(4)}`,
                headers,
                ca: target.ca ?? undefined,
                signal: controller.signal,
            },
            answer => {
                clearTimeout(deadline);
                res.statusCode = answer.statusCode ?? 502;
                for (const [name, value] of Object.entries(answer.headers)) {
                    if (RESPONSE_HEADERS.has(name) && value !== undefined) res.setHeader(name, value);
                }
                if (answer.statusCode === 401 || answer.statusCode === 403) {
                    // The refusal may be the native daemon's own permission error, which the app handles as usual.
                    // Only the backend's answer to a session renewal decides whether authority is gone.
                    void this.#revalidate();
                }
                if (transport === 'http') res.setTimeout(Math.max(60_000, deadlineMs + 5000), () => res.destroy());
                answer.on('error', () => res.destroy());
                answer.pipe(res);
            }
        );
        const deadline = setTimeout(abort, deadlineMs);
        deadline.unref();
        upstream.on('error', () => {
            if (res.headersSent) res.destroy();
            else res.writeHead(502).end();
        });
        res.once('close', () => {
            clearTimeout(deadline);
            this.#streams.delete(controller);
        });
        let bytes = 0;
        const capped = new Transform({
            transform(chunk: Buffer, _encoding, callback) {
                bytes += chunk.length;
                if (bytes > maxBodyBytes) {
                    if (!res.headersSent) res.writeHead(413).end();
                    else res.destroy();
                    controller.abort();
                    callback(new Error('Workspace body exceeds its limit'));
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
    }

    /** Only the native terminal protocol crosses this loopback upgrade; no destination comes from the client. */
    #terminal(req: import('node:http').IncomingMessage, socket: import('node:stream').Duplex, head: Buffer): void {
        const token = req.headers.authorization?.startsWith('Bearer ')
            ? req.headers.authorization.slice(7)
            : tokenFromTerminalProtocols(req.headers['sec-websocket-protocol'] ?? null);
        const supplied = Buffer.from(token ?? '');
        const expected = Buffer.from(this.#secret);
        const route = classifyBackendWorkspaceRoute(req.method, req.url ?? '', 'websocket');
        const session = this.#session;
        const target = this.#target;
        if (
            this.#stopped ||
            !this.#address ||
            req.headers.host !== new URL(this.#address.url).host ||
            (req.headers.origin !== undefined && req.headers.origin !== 'app://clowdy') ||
            supplied.length !== expected.length ||
            !timingSafeEqual(supplied, expected) ||
            route?.operation !== 'terminal-stream' ||
            !this.#operations.has('terminal-stream') ||
            !session ||
            !target ||
            session.expiresAt <= Date.now() ||
            this.#streams.size >= 8
        ) {
            socket.destroy();
            return;
        }
        const abort = new AbortController();
        this.#streams.add(abort);
        const upstream = new WebSocket(
            new URL(`/v1/workspace-sessions/${session.id}/${route.target.slice(4)}`, target.url)
                .toString()
                .replace(/^http/, 'ws'),
            {
                headers: {
                    authorization: `Bearer ${target.token}`,
                    'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
                },
                ca: target.ca ?? undefined,
                maxPayload: 2 * 1024 * 1024,
                perMessageDeflate: false,
                handshakeTimeout: 15_000,
            }
        );
        let local: WebSocket | undefined;
        let ended = false;
        const close = () => {
            if (ended) return;
            ended = true;
            this.#streams.delete(abort);
            abort.signal.removeEventListener('abort', close);
            upstream.terminate();
            local?.terminate();
            socket.destroy();
        };
        abort.signal.addEventListener('abort', close, { once: true });
        socket.once('close', close);
        upstream.on('error', close);
        upstream.on('close', close);
        upstream.on('unexpected-response', (_request, response) => {
            response.destroy();
            close();
            void this.#revalidate();
        });
        upstream.once('open', () => {
            // Renewal may replace the session object; the immutable session ID and selection stay bound.
            if (
                ended ||
                this.#session?.id !== session.id ||
                !this.#operations.has('terminal-stream') ||
                session.expiresAt <= Date.now()
            ) {
                close();
                return;
            }
            try {
                this.#terminalServer.handleUpgrade(req, socket, head, client => {
                    local = client;
                    client.on('error', close);
                    client.on('close', close);
                    client.on('message', (data, binary) => {
                        try {
                            const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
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
                            if (
                                bytes.length > MAX_TERMINAL_INPUT_BYTES ||
                                upstream.readyState !== WebSocket.OPEN ||
                                upstream.bufferedAmount > 256 * 1024
                            )
                                throw new Error();
                            upstream.send(bytes, { binary }, error => {
                                if (error) close();
                            });
                        } catch {
                            close();
                        }
                    });
                    upstream.on('message', (data, binary) => {
                        try {
                            const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
                            if (!binary) {
                                const msg = JSON.parse(bytes.toString('utf8'));
                                if (
                                    !(
                                        msg.type === 'screen' &&
                                        typeof msg.screen === 'string' &&
                                        isTerminalSize(msg.cols, msg.rows) &&
                                        ['running', 'exited'].includes(msg.state)
                                    ) &&
                                    !(msg.type === 'exit' && Number.isInteger(msg.exitCode))
                                )
                                    throw new Error();
                            }
                            if (client.readyState !== WebSocket.OPEN || client.bufferedAmount > 256 * 1024)
                                throw new Error();
                            client.send(bytes, { binary }, error => {
                                if (error) close();
                            });
                        } catch {
                            close();
                        }
                    });
                });
            } catch {
                close();
            }
        });
    }

    async #closeSession(target: BackendTarget, session: BackendWorkspaceSession): Promise<void> {
        await callBackend(target, { method: 'DELETE', path: `/v1/workspace-sessions/${session.id}`, timeoutMs: 2000 });
    }

    async stop(): Promise<void> {
        if (this.#stopped) return;
        this.#stopped = true;
        this.#abort.abort();
        clearTimeout(this.#lease);
        clearTimeout(this.#timer);
        for (const stream of this.#streams) stream.abort();
        const session = this.#session;
        const target = this.#target;
        this.#session = undefined;
        this.#target = undefined;
        this.#operations = new Set();
        this.#address = undefined;
        this.#server?.closeAllConnections();
        await Promise.all([
            new Promise<void>(resolve => (this.#server ? this.#server.close(() => resolve()) : resolve())),
            session && target ? this.#closeSession(target, session) : Promise.resolve(),
            this.#opening,
            this.#starting,
            this.#maintenance,
            ...this.#closing,
        ]);
        this.#set('idle');
    }
}
