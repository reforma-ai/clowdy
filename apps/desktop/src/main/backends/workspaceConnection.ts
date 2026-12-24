import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Transform } from 'node:stream';
import {
    BACKEND_PROTOCOL_VERSION,
    BACKEND_WORKSPACE_LIVE_OPERATIONS,
    backendWorkspaceBody,
    backendWorkspaceDeadlineMs,
    backendWorkspaceMaxBodyBytes,
    classifyBackendWorkspaceRoute,
    FS_VERSION_HEADER,
    INTERACTIVE_SUBPROTOCOL,
    isTerminalSize,
    MAX_TERMINAL_INPUT_BYTES,
    PROTOCOL_HEADER,
    PROTOCOL_VERSION,
    supportsWorkspace,
    TERMINAL_SUBPROTOCOL,
    tokenFromTerminalProtocols,
    WORKSPACE_INCOMPATIBLE_ERROR,
    type WorkspaceCapabilities,
    workspaceCapabilitiesOf,
} from '@clowdy/protocol';
import { WebSocket, WebSocketServer } from 'ws';

import { type BackendTarget, callBackend } from './client';

import type { BackendResponse, BackendWorkspaceStatus } from '../../shared/backends';
import type { DaemonAddress } from '../remote/connection';

export interface WorkspaceSelection {
    connectionId: string;
    backendId: string;
    userId: string;
    machineId: string;
}

export type WorkspaceConnectionStatus = BackendWorkspaceStatus;

/** Main-only dependency: resolves the selected saved account and its current credential, never renderer input. */
export interface WorkspaceConnectionOptions {
    selection: WorkspaceSelection;
    requiredOperations?: readonly string[];
    resolve: (selection: Readonly<WorkspaceSelection>) => Promise<BackendTarget | undefined>;
    /** Optional live direct loopback SSH tunnel to the same machine's daemon (preferred over backend relay). */
    resolveDirect?: (selection: Readonly<WorkspaceSelection>) => DaemonAddress | undefined;
    status?: (status: WorkspaceConnectionStatus) => void;
}

const ID = /^[A-Za-z0-9_-]{1,200}$/;
const FS_WATCH_SUBPROTOCOL = 'clowdy.fs-watch.v1';
const RECHECK_MS = 10_000;
const OFFLINE_RETRY_BASE_MS = 1_000;
const OFFLINE_RETRY_MAX_MS = 30_000;

const isLoopbackHost = (host: string) => host === 'localhost' || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host);
const sameDirect = (a: DaemonAddress | undefined, b: DaemonAddress | undefined): boolean =>
    a?.url === b?.url && a?.token === b?.token;

function parseValidBackendUrl(rawUrl: string): URL | undefined {
    try {
        const url = new URL(rawUrl);
        if (
            url.username ||
            url.password ||
            url.pathname !== '/' ||
            url.search ||
            url.hash ||
            (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname)))
        ) {
            return undefined;
        }
        return url;
    } catch {
        return undefined;
    }
}

function isSsePath(basePath: string): boolean {
    return (
        basePath === '/v1/events' ||
        basePath.endsWith('/fs/watch') ||
        basePath.endsWith('/git/sync') ||
        basePath === '/v1/git/clone'
    );
}

function isWebsocketPath(basePath: string): boolean {
    return (
        basePath === '/v1/interactive' ||
        basePath.endsWith('/fs/watch-socket') ||
        /^\/v1\/terminals\/[^/]+\/stream$/.test(basePath)
    );
}
const RESPONSE_HEADERS = new Set([
    'content-type',
    'content-disposition',
    'cache-control',
    'x-clowdy-version',
    'x-content-type-options',
    'content-security-policy',
    'x-accel-buffering',
]);

export function classifyWorkspaceAdapterRoute(method: unknown, target: unknown, transport: unknown) {
    return classifyBackendWorkspaceRoute(method, target, transport);
}

export class WorkspaceConnection {
    readonly #selection: Readonly<WorkspaceSelection>;
    readonly #secret = randomBytes(32).toString('hex');
    readonly #wsServer = new WebSocketServer({
        noServer: true,
        clientTracking: false,
        maxPayload: 4 * 1024 * 1024 + 32 * 1024,
        perMessageDeflate: false,
        handleProtocols: protocols => {
            if (protocols.has(INTERACTIVE_SUBPROTOCOL)) return INTERACTIVE_SUBPROTOCOL;
            if (protocols.has(TERMINAL_SUBPROTOCOL)) return TERMINAL_SUBPROTOCOL;
            if (protocols.has(FS_WATCH_SUBPROTOCOL)) return FS_WATCH_SUBPROTOCOL;
            return false;
        },
    });
    readonly #streams = new Set<AbortController>();
    readonly #abort = new AbortController();
    #maintenance?: Promise<void>;
    #operations = new Set<string>();
    #capabilities?: WorkspaceCapabilities;
    #server?: Server;
    #address?: DaemonAddress;
    #target?: BackendTarget;
    #direct?: DaemonAddress;
    #timer?: ReturnType<typeof setTimeout>;
    #offlineAttempts = 0;
    #stopped = false;
    #opening?: Promise<void>;
    #starting?: Promise<void>;
    #status: WorkspaceConnectionStatus = 'idle';

    constructor(private readonly options: WorkspaceConnectionOptions) {
        this.#selection = Object.freeze({ ...options.selection });
        if (!Object.values(this.#selection).every(value => ID.test(value)))
            throw new Error('Invalid workspace identity');
    }

    get operations(): readonly string[] {
        return [...this.#operations];
    }

    get selection(): Readonly<WorkspaceSelection> {
        return this.#selection;
    }

    get address(): DaemonAddress | undefined {
        return this.#stopped ? undefined : this.#address;
    }

    get status(): WorkspaceConnectionStatus {
        return this.#status;
    }

    get capabilities(): WorkspaceCapabilities | undefined {
        return this.#capabilities;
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
            this.#upgrade(req, socket, head);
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

    reconnect(): Promise<void> {
        if (this.#stopped || this.#status === 'revoked' || this.#target) return Promise.resolve();
        this.#offlineAttempts = 0;
        clearTimeout(this.#timer);
        return this.#openOnce();
    }

    /** Re-evaluates direct SSH tunnel preference when a tunnel opens, changes port, or closes. */
    refreshDirect(): void {
        if (this.#stopped || this.#status === 'revoked') return;
        if (this.#target) void this.#revalidate();
        else void this.reconnect();
    }

    async #probeDirect(direct: DaemonAddress | undefined): Promise<DaemonAddress | undefined> {
        if (!direct?.token || this.#stopped) return undefined;
        const url = parseValidBackendUrl(direct.url);
        if (!url || !isLoopbackHost(url.hostname)) return undefined;
        const ok = await new Promise<boolean>(resolve => {
            const req = httpRequest(
                url,
                {
                    method: 'GET',
                    path: '/v1/health',
                    headers: {
                        authorization: `Bearer ${direct.token}`,
                        [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
                    },
                    signal: AbortSignal.any([this.#abort.signal, AbortSignal.timeout(4000)]),
                },
                res => {
                    res.resume();
                    resolve((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300);
                }
            );
            req.on('error', () => resolve(false));
            req.end();
        });
        return ok ? { url: direct.url, token: direct.token } : undefined;
    }

    #openOnce(): Promise<void> {
        this.#opening ??= this.#open().finally(() => {
            this.#opening = undefined;
        });
        return this.#opening;
    }

    #tunnelPath(rest: string): string {
        return `/v1/machines/${this.#selection.machineId}/daemon/v1/${rest}`;
    }

    /** Apply one authenticated probe, returning null when requests cannot proceed. */
    #applyHealth(result: BackendResponse): boolean | null {
        if (!result.ok) {
            this.#capabilities = undefined;
            this.#lose(
                [401, 403, 404].includes(result.status)
                    ? 'revoked'
                    : result.error === WORKSPACE_INCOMPATIBLE_ERROR
                      ? 'incompatible'
                      : 'offline'
            );
            return null;
        }
        const capabilities = workspaceCapabilitiesOf(result.body);
        const revisionChanged = this.#capabilities?.revision !== capabilities?.revision;
        this.#capabilities = capabilities;
        if (!supportsWorkspace(result.body, this.options.requiredOperations, capabilities)) {
            this.#lose('incompatible');
            return null;
        }
        const operations = capabilities?.operations ?? BACKEND_WORKSPACE_LIVE_OPERATIONS;
        const operationsChanged =
            this.#operations.size !== operations.length || operations.some(op => !this.#operations.has(op));
        if (operationsChanged) this.#operations = new Set(operations);
        return revisionChanged || operationsChanged;
    }

    async #open(): Promise<void> {
        if (this.#status !== 'incompatible') this.#set('connecting');
        try {
            const target = await this.options.resolve(this.#selection);
            if (this.#stopped) return;
            if (!target?.token) {
                this.#lose('revoked');
                return;
            }
            if (!parseValidBackendUrl(target.url)) {
                this.#lose('revoked');
                return;
            }
            const result = await callBackend(
                { ...target, signal: this.#abort.signal },
                { method: 'GET', path: this.#tunnelPath('health') }
            );
            if (this.#stopped || this.#applyHealth(result) === null) return;
            const nextDirect = await this.#probeDirect(this.options.resolveDirect?.(this.#selection));
            if (this.#stopped) return;
            this.#target = { ...target };
            this.#direct = nextDirect;
            this.#offlineAttempts = 0;
            this.#set('connected');
            this.#schedule();
        } catch {
            if (!this.#stopped) this.#lose('offline');
        }
    }

    #revalidate(): Promise<void> {
        this.#maintenance ??= this.#maintain().finally(() => {
            this.#maintenance = undefined;
        });
        return this.#maintenance;
    }

    #schedule(): void {
        clearTimeout(this.#timer);
        if (this.#stopped || this.#status === 'revoked') return;
        const delay = this.#target
            ? RECHECK_MS
            : Math.min(OFFLINE_RETRY_MAX_MS, OFFLINE_RETRY_BASE_MS * 2 ** Math.min(this.#offlineAttempts, 5));
        if (!this.#target) this.#offlineAttempts++;
        this.#timer = setTimeout(() => {
            void this.#revalidate();
        }, delay);
        this.#timer.unref();
    }

    async #maintain(): Promise<void> {
        const target = this.#target;
        if (!target) {
            await this.#openOnce();
            return;
        }
        try {
            const current = await this.options.resolve(this.#selection);
            if (this.#stopped || this.#target !== target) return;
            if (!current || current.token !== target.token || current.ca !== target.ca) {
                this.#lose('revoked');
                return;
            }
            let active = target;
            if (current.url !== target.url) {
                const prevUrl = parseValidBackendUrl(target.url);
                const nextUrl = parseValidBackendUrl(current.url);
                const loopbackPortChange =
                    prevUrl !== undefined &&
                    nextUrl !== undefined &&
                    prevUrl.protocol === 'http:' &&
                    nextUrl.protocol === 'http:' &&
                    isLoopbackHost(prevUrl.hostname) &&
                    isLoopbackHost(nextUrl.hostname);
                if (!loopbackPortChange) {
                    this.#lose('revoked');
                    return;
                }
                active = { ...current };
            }
            const result = await callBackend(
                { ...active, signal: this.#abort.signal },
                { method: 'GET', path: this.#tunnelPath('health') }
            );
            if (this.#stopped || this.#target !== target) return;
            const changed = this.#applyHealth(result);
            if (changed === null) return;
            const nextDirect = await this.#probeDirect(this.options.resolveDirect?.(this.#selection));
            if (this.#stopped || this.#target !== target) return;
            if (changed || active !== target || !sameDirect(this.#direct, nextDirect)) {
                this.#target = active;
                this.#direct = nextDirect;
                for (const stream of this.#streams) stream.abort();
            }
            this.#schedule();
        } catch {
            if (!this.#stopped && this.#target === target) this.#lose('offline');
        }
    }

    #lose(status: 'offline' | 'revoked' | 'incompatible'): void {
        this.#target = undefined;
        this.#direct = undefined;
        this.#operations = new Set();
        if (status !== 'incompatible') this.#capabilities = undefined;
        for (const stream of this.#streams) stream.abort();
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
            const basePath = path.split('?')[0] ?? '';
            const kind = isWebsocketPath(basePath) ? 'websocket' : isSsePath(basePath) ? 'sse' : 'http';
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
            res.setHeader('access-control-expose-headers', FS_VERSION_HEADER);
            res.setHeader('vary', 'Origin');
        }
        const raw = req.url ?? '';
        const basePath = raw.split('?')[0] ?? '';
        // `HttpTransport` probes `GET /v1/interactive` (without WS upgrade) to classify `403` revoked vs `503` offline.
        if (basePath === '/v1/interactive' && req.method === 'GET') {
            if (this.#status === 'revoked') {
                res.writeHead(403).end();
            } else if (!this.#target) {
                res.writeHead(503).end();
            } else {
                res.writeHead(426).end();
            }
            return;
        }
        const transport = isSsePath(basePath) ? 'sse' : 'http';
        const route = classifyWorkspaceAdapterRoute(req.method, raw, transport);
        if (!route || !(BACKEND_WORKSPACE_LIVE_OPERATIONS as readonly string[]).includes(route.operation)) {
            res.writeHead(400).end();
            return;
        }
        const target = this.#target;
        if (!target) {
            res.writeHead(503).end();
            return;
        }
        if (!this.#operations.has(route.operation)) {
            res.writeHead(501, { 'content-type': 'application/json' }).end('{"error":"unsupported"}');
            return;
        }
        if (this.#streams.size >= 16) {
            res.writeHead(429).end();
            return;
        }
        const bodyKind = backendWorkspaceBody(route.operation);
        const maxBodyBytes = backendWorkspaceMaxBodyBytes(route.operation);
        if (Number(req.headers['content-length'] ?? 0) > maxBodyBytes) {
            res.writeHead(413).end();
            return;
        }
        const deadlineMs = backendWorkspaceDeadlineMs(route.operation) + 10_000;
        const controller = new AbortController();
        this.#streams.add(controller);
        const abort = () => controller.abort();
        res.once('close', abort);
        const direct = this.#direct;
        const headers: Record<string, string> = {
            authorization: `Bearer ${direct ? direct.token : target.token}`,
            ...(direct
                ? { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) }
                : { 'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION) }),
        };
        for (const name of ['if-match', 'if-none-match', 'last-event-id', 'content-type']) {
            const value = req.headers[name];
            if (typeof value === 'string') headers[name] = value;
        }
        if (bodyKind === 'json') headers['content-type'] = 'application/json';
        else if (bodyKind === 'bytes' && !headers['content-type']) headers['content-type'] = 'application/octet-stream';
        const url = new URL(direct ? direct.url : target.url);
        const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
        const upstream = send(
            url,
            {
                method: route.method,
                path: direct ? route.target : this.#tunnelPath(route.target.slice(4)),
                headers,
                ca: direct ? undefined : (target.ca ?? undefined),
                signal: controller.signal,
            },
            answer => {
                clearTimeout(deadline);
                res.statusCode = answer.statusCode ?? 502;
                for (const [name, value] of Object.entries(answer.headers)) {
                    if (RESPONSE_HEADERS.has(name) && value !== undefined) res.setHeader(name, value);
                }
                if (
                    answer.statusCode === 401 ||
                    answer.statusCode === 403 ||
                    (route.operation === 'health' && answer.statusCode === 404)
                ) {
                    if (direct && this.#direct === direct) this.#direct = undefined;
                    void this.#revalidate();
                }
                if (transport === 'http') res.setTimeout(Math.max(60_000, deadlineMs + 5000), () => res.destroy());
                answer.on('error', () => res.destroy());
                answer.pipe(res);
            }
        );
        const deadline = setTimeout(abort, deadlineMs);
        deadline.unref();
        upstream.on('error', (error: NodeJS.ErrnoException) => {
            if (!this.#stopped && this.#target === target && error?.code === 'ECONNREFUSED') {
                if (direct && this.#direct === direct) this.#direct = undefined;
                void this.#revalidate();
            }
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
                    callback(new Error('Tunnel body exceeds its limit'));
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

    #upgrade(req: import('node:http').IncomingMessage, socket: import('node:stream').Duplex, head: Buffer): void {
        const token = req.headers.authorization?.startsWith('Bearer ')
            ? req.headers.authorization.slice(7)
            : tokenFromTerminalProtocols(req.headers['sec-websocket-protocol'] ?? null);
        const supplied = Buffer.from(token ?? '');
        const expected = Buffer.from(this.#secret);
        const route = classifyBackendWorkspaceRoute(req.method, req.url ?? '', 'websocket');
        const target = this.#target;
        if (
            this.#stopped ||
            !this.#address ||
            req.headers.host !== new URL(this.#address.url).host ||
            (req.headers.origin !== undefined && req.headers.origin !== 'app://clowdy') ||
            supplied.length !== expected.length ||
            !timingSafeEqual(supplied, expected) ||
            !route ||
            !this.#operations.has(route.operation) ||
            !target ||
            this.#streams.size >= 16
        ) {
            socket.destroy();
            return;
        }
        const protocols =
            route.operation === 'interactive'
                ? [INTERACTIVE_SUBPROTOCOL]
                : route.operation === 'fs-watch-socket'
                  ? [FS_WATCH_SUBPROTOCOL]
                  : TERMINAL_SUBPROTOCOL;
        const direct = this.#direct;
        const abort = new AbortController();
        this.#streams.add(abort);
        const upstream = new WebSocket(
            new URL(direct ? route.target : this.#tunnelPath(route.target.slice(4)), direct ? direct.url : target.url)
                .toString()
                .replace(/^http/, 'ws'),
            protocols,
            {
                headers: {
                    authorization: `Bearer ${direct ? direct.token : target.token}`,
                    ...(direct
                        ? { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) }
                        : { 'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION) }),
                },
                ca: direct ? undefined : (target.ca ?? undefined),
                maxPayload: 4 * 1024 * 1024 + 32 * 1024,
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
        socket.on('error', close);
        socket.once('close', close);
        upstream.on('error', (error: NodeJS.ErrnoException) => {
            if (!this.#stopped && this.#target === target && error?.code === 'ECONNREFUSED') {
                if (direct && this.#direct === direct) this.#direct = undefined;
                void this.#revalidate();
            }
            close();
        });
        upstream.on('close', close);
        upstream.on('unexpected-response', (_request, response) => {
            response.destroy();
            close();
            void this.#revalidate();
        });
        upstream.once('open', () => {
            if (ended || this.#target !== target || !this.#operations.has(route.operation)) {
                close();
                return;
            }
            try {
                this.#wsServer.handleUpgrade(req, socket, head, client => {
                    local = client;
                    client.on('error', close);
                    client.on('close', close);
                    client.on('message', (data, binary) => {
                        try {
                            const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
                            if (route.operation === 'terminal-stream') {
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
                                if (bytes.length > MAX_TERMINAL_INPUT_BYTES) throw new Error();
                            } else if (route.operation === 'fs-watch-socket') {
                                throw new Error();
                            }
                            if (upstream.readyState !== WebSocket.OPEN || upstream.bufferedAmount > 1024 * 1024)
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
                            if (route.operation === 'terminal-stream' && !binary) {
                                const msg = JSON.parse(bytes.toString('utf8'));
                                if (
                                    !(
                                        msg.type === 'screen' &&
                                        typeof msg.screen === 'string' &&
                                        isTerminalSize(msg.cols, msg.rows) &&
                                        ['running', 'exited'].includes(msg.state)
                                    ) &&
                                    !(msg.type === 'busy' && typeof msg.busy === 'boolean') &&
                                    !(msg.type === 'exit' && Number.isInteger(msg.exitCode))
                                )
                                    throw new Error();
                            }
                            if (client.readyState !== WebSocket.OPEN || client.bufferedAmount > 1024 * 1024)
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

    async stop(): Promise<void> {
        if (this.#stopped) return;
        this.#stopped = true;
        this.#abort.abort();
        clearTimeout(this.#timer);
        for (const stream of this.#streams) stream.abort();
        this.#target = undefined;
        this.#direct = undefined;
        this.#operations = new Set();
        this.#capabilities = undefined;
        this.#address = undefined;
        this.#server?.closeAllConnections();
        await Promise.all([
            new Promise<void>(resolve => (this.#server ? this.#server.close(() => resolve()) : resolve())),
            this.#opening,
            this.#starting,
            this.#maintenance,
        ]);
        this.#set('idle');
    }
}
