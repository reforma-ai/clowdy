import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
    Agent,
    type AgentOptions,
    type ClientRequest,
    createServer,
    type IncomingHttpHeaders,
    type IncomingMessage,
    type RequestOptions,
    request,
} from 'node:http';
import { isIP, type NetConnectOpts, Socket } from 'node:net';

import type { Duplex } from 'node:stream';

const MAX_BODY = 64 * 1024 * 1024;
const MAX_STREAMS = 64;
const CONNECT_TIMEOUT_MS = 10_000;
/** Shorter than the five seconds after which common dev servers close an idle connection. */
const IDLE_MS = 4000;
const MAX_IDLE_PER_SITE = 6;
const TAKEN = Symbol('taken from the pool');
/** What Node calls on its sockets. An SSH or Cloud stream has nothing to tune, and closes like one. */
const SOCKET_METHODS = {
    setKeepAlive() {},
    setTimeout() {},
    ref() {},
    unref() {},
    destroySoon(this: Duplex) {
        if (this.writable) this.end();
        if (this.writableFinished) this.destroy();
        else this.once('finish', () => this.destroy());
    },
};
/** Logins that belong to a connection. Another client that used it next would be signed in as this user. */
const CONNECTION_LOGIN = /^\s*(?:ntlm|negotiate)\b/i;
/** A request the proxy may repeat when it met a connection the site was closing. */
const REPEATABLE = new Set(['GET', 'HEAD', 'OPTIONS']);
const PROXY_REALM = 'clowdy-remote';
const PROXY_CHALLENGE = `Basic realm="${PROXY_REALM}"`;
const HOP_HEADERS = new Set([
    'connection',
    'proxy-connection',
    'keep-alive',
    'transfer-encoding',
    'upgrade',
    'te',
    'trailer',
    'proxy-authorization',
    'proxy-authenticate',
]);

function forwardHeaders(headers: IncomingHttpHeaders): IncomingHttpHeaders {
    const result: IncomingHttpHeaders = {};
    const connection = headers.connection?.split(',').map(value => value.trim().toLowerCase()) ?? [];
    for (const [name, value] of Object.entries(headers)) {
        if (!HOP_HEADERS.has(name) && !connection.includes(name)) result[name] = value;
    }
    return result;
}

function singleHeader(req: IncomingMessage, header: string): boolean {
    return req.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === header).length === 1;
}

/** Observe disconnects before the proxy accepts the tunnel, without buffering more input. */
function monitorPendingTunnel(socket: Socket): () => void {
    const close = () => socket.destroy();
    socket.once('data', close);
    socket.once('end', close);
    socket.resume();
    return () => {
        socket.pause();
        socket.off('data', close);
        socket.off('end', close);
    };
}

/** Joins an accepted client to its site until either leaves. */
function join(client: Socket, remote: Duplex, head: Buffer): void {
    remote.on('error', () => client.destroy());
    remote.on('close', () => client.destroy());
    client.once('close', () => remote.destroy());
    if (client.destroyed) return void remote.destroy();
    client.setTimeout(0);
    if (head.length) remote.write(head);
    client.pipe(remote).pipe(client);
    client.resume();
}

function httpTarget(
    req: IncomingMessage,
    websocket = false
): { host: string; port: number; path: string; hostHeader: string } | undefined {
    if (
        !req.url ||
        !(websocket ? /^(?:http|ws):\/\//i : /^http:\/\//i).test(req.url) ||
        /[#\\]/.test(req.url) ||
        !singleHeader(req, 'host') ||
        !req.headers.host ||
        /[@/\\?#\s]/.test(req.headers.host)
    )
        return;
    try {
        const url = new URL(websocket ? req.url.replace(/^ws:\/\//i, 'http://') : req.url);
        if (url.protocol !== 'http:' || url.username || url.password) return;
        const target = authority(
            `${url.hostname.includes(':') && !url.hostname.startsWith('[') ? `[${url.hostname}]` : url.hostname}:${url.port || '80'}`
        );
        if (!target || !req.headers.host || new URL(`http://${req.headers.host}`).host !== url.host) return;
        const hasUpgrade = !!req.headers.connection
            ?.toLowerCase()
            .split(',')
            .some(value => value.trim() === 'upgrade');
        if (req.headers.expect || req.headers.trailer) return;
        if (websocket) {
            if (
                req.method !== 'GET' ||
                req.headers.upgrade?.toLowerCase() !== 'websocket' ||
                !hasUpgrade ||
                req.headers['content-length'] !== undefined ||
                req.headers['transfer-encoding'] !== undefined ||
                !singleHeader(req, 'upgrade') ||
                !singleHeader(req, 'sec-websocket-key') ||
                !singleHeader(req, 'sec-websocket-version') ||
                req.headers['sec-websocket-version'] !== '13' ||
                !/^[A-Za-z0-9+/]{22}==$/.test(req.headers['sec-websocket-key'] ?? '')
            )
                return;
        } else if (req.headers.upgrade || hasUpgrade) return;
        return { ...target, path: `${url.pathname}${url.search}`, hostHeader: url.host };
    } catch {
        return;
    }
}

/**
 * The connector must be bound to a verified connection and abort pending opens on signal. It may return a stream the
 * destination has not accepted yet, which then fails like one the destination closed.
 */
export type BrowserStreamConnector = (host: string, port: number, signal: AbortSignal) => Promise<Duplex>;

export interface ProxyAuthInfo {
    isProxy: boolean;
    host: string;
    port: number;
    scheme: string;
    realm: string;
}

function authority(value: string | undefined): { host: string; port: number } | undefined {
    if (!value || value.length > 260) return;
    const match = /^(?:\[([0-9a-fA-F:.]+)\]|([a-zA-Z0-9.-]+)):([0-9]{1,5})$/.exec(value);
    if (!match) return;
    const host = match[1] ?? match[2];
    const port = Number(match[3]);
    if (!host || !port || port > 65535) return;
    if (
        match[1]
            ? isIP(host) !== 6
            : !isIP(host) &&
              (host.length > 253 ||
                  host
                      .split('.')
                      .some(
                          label =>
                              !label || label.length > 63 || !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/.test(label)
                      ))
    )
        return;
    return { host, port };
}

/** Whoever waits for a connection. When they leave, it is not needed. */
type Client = Pick<Duplex, 'once' | 'off' | 'destroyed'>;

/** Pools the streams of a connector as if they were TCP sockets. */
class UpstreamAgent extends Agent {
    constructor(
        private readonly open: (host: string, port: number, client: Client) => Promise<Duplex>,
        private readonly idle: Set<Duplex>,
        options?: AgentOptions
    ) {
        super(options);
    }
    override createConnection(options: NetConnectOpts, done?: (error: Error | null, stream: Duplex) => void) {
        const { host, port, client } = options as { host: string; port: number; client: Client };
        void this.open(host, Number(port), client).then(
            stream => done?.(null, stream instanceof Socket ? stream : Object.assign(stream, SOCKET_METHODS)),
            error => done?.(error, undefined as never)
        );
        return undefined;
    }
    override keepSocketAlive(stream: Duplex): boolean {
        // The types miss that it answers whether the site allows it.
        const kept: unknown = super.keepSocketAlive(stream);
        if (!kept) return false;
        // Anything the site says before the next request belongs to no answer.
        const discard = () => stream.destroy();
        const timer = setTimeout(discard, IDLE_MS);
        const taken = () => {
            clearTimeout(timer);
            stream.off('data', discard);
            stream.off('end', discard);
            stream.off('close', taken);
            stream.off(TAKEN, taken);
            this.idle.delete(stream);
        };
        stream.on('data', discard);
        stream.on('end', discard);
        stream.on('close', taken);
        stream.on(TAKEN, taken);
        this.idle.add(stream);
        return true;
    }
    override reuseSocket(stream: Duplex, req: ClientRequest): void {
        stream.emit(TAKEN);
        super.reuseSocket(stream, req);
    }
}

/** Held until every browser user of its partition has been destroyed and fenced. */
export async function openBrowserProxy(connect: BrowserStreamConnector): Promise<{
    port: number;
    authenticate: (challenge: ProxyAuthInfo) => { username: string; password: string } | undefined;
    disable: () => void;
    close: () => Promise<void>;
}> {
    const username = randomBytes(16).toString('hex');
    const password = randomBytes(32).toString('hex');
    const expected = Buffer.from(`Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`);
    const server = createServer({ maxHeaderSize: 8192 });
    const sockets = new Set<Socket>();
    const pending = new Set<AbortController>();
    const upstreams = new Set<Duplex>();
    /** Kept connections, oldest first. */
    const idle = new Set<Duplex>();
    let disabled = false;

    function authorized(req: IncomingMessage): boolean {
        const supplied = Buffer.from(req.headers['proxy-authorization'] ?? '');
        return (
            supplied.length === expected.length &&
            timingSafeEqual(supplied, expected) &&
            singleHeader(req, 'proxy-authorization')
        );
    }

    /** Whether one more connection fits. One that waits for work gives its place up. */
    function hasRoom(): boolean {
        if (pending.size + upstreams.size < MAX_STREAMS) return true;
        const [oldest] = idle;
        if (!oldest) return false;
        upstreams.delete(oldest);
        oldest.destroy();
        return true;
    }

    async function open(host: string, port: number, client: Client): Promise<Duplex> {
        const stop = new AbortController();
        const cancel = () => stop.abort();
        const timer = setTimeout(cancel, CONNECT_TIMEOUT_MS);
        client.once('close', cancel);
        pending.add(stop);
        try {
            if (disabled || client.destroyed) throw new Error('Proxy request aborted');
            const remote = await connect(host, port, stop.signal);
            if (stop.signal.aborted) {
                remote.destroy();
                throw new Error('Proxy request aborted');
            }
            upstreams.add(remote);
            remote.once('close', () => upstreams.delete(remote));
            return remote;
        } finally {
            clearTimeout(timer);
            client.off('close', cancel);
            pending.delete(stop);
        }
    }

    /** A page asks one site for many files, and a new connection for each costs the site a round trip and a slot. */
    const pool = new UpstreamAgent(open, idle, { keepAlive: true, maxFreeSockets: MAX_IDLE_PER_SITE });
    const single = new UpstreamAgent(open, idle);
    /** Clients that sign in to a connection keep one of their own, since the login takes several requests on it. */
    const signedIn = new WeakMap<Socket, UpstreamAgent>();
    function ownAgent(client: Socket): UpstreamAgent {
        let agent = signedIn.get(client);
        if (!agent) {
            const own = new UpstreamAgent(open, idle, { keepAlive: true, maxFreeSockets: 1 });
            signedIn.set(client, own);
            client.once('close', () => own.destroy());
            agent = own;
        }
        return agent;
    }

    server.maxConnections = 64;
    server.headersTimeout = 5000;
    server.on('connection', socket => {
        sockets.add(socket);
        socket.setTimeout(10000, () => socket.destroy());
        socket.on('error', () => socket.destroy());
        socket.on('close', () => sockets.delete(socket));
    });
    server.on('request', (req, res) => {
        const fail = (status: number, headers: Record<string, string> = {}) => {
            res.writeHead(status, { ...headers, Connection: 'close' }).end();
            req.resume();
        };
        if (disabled) return fail(503);
        if (!authorized(req)) return fail(407, { 'Proxy-Authenticate': PROXY_CHALLENGE });
        const target = httpTarget(req);
        const transferEncoding = req.headers['transfer-encoding']?.toLowerCase();
        if (!target || (transferEncoding && transferEncoding !== 'chunked')) return fail(400);
        const bodyLength = Number(req.headers['content-length'] ?? 0);
        if (bodyLength > MAX_BODY) return fail(413);
        if (!hasRoom()) return fail(503);
        req.socket.setTimeout(0);

        const headers = forwardHeaders(req.headers);
        headers.host = target.hostHeader;
        if (transferEncoding) headers['transfer-encoding'] = 'chunked';
        else if (req.headers['content-length']) headers['content-length'] = req.headers['content-length'];
        const repeatable = REPEATABLE.has(req.method ?? '') && !transferEncoding && !bodyLength;

        let outbound: ClientRequest;
        const send = (agent: Agent) => {
            const current = request({
                host: target.host,
                port: target.port,
                method: req.method,
                path: target.path,
                headers,
                agent,
                client: res,
            } as RequestOptions);
            outbound = current;
            current.on('error', () => {
                if (outbound !== current || res.destroyed) return;
                if (repeatable && current.reusedSocket && !res.headersSent && !disabled)
                    send(agent === pool ? single : agent);
                else if (!res.headersSent) fail(disabled ? 503 : 502);
                else res.destroy();
            });
            current.once('upgrade', (_response, socket) => {
                socket.destroy();
                res.destroy();
            });
            current.once('response', response => {
                res.writeHead(response.statusCode ?? 502, forwardHeaders(response.headers));
                response.on('error', () => res.destroy());
                response.pipe(res);
            });
            if (repeatable) current.end();
        };
        res.once('close', () => {
            if (!res.writableFinished) outbound.destroy();
        });
        const login = CONNECTION_LOGIN.test(req.headers.authorization ?? '');
        const own = login ? ownAgent(req.socket) : signedIn.get(req.socket);
        send(own ?? (repeatable ? pool : single));
        if (repeatable) return void req.resume();
        let length = 0;
        req.on('data', chunk => {
            length += chunk.length;
            if (length > MAX_BODY) {
                outbound.destroy();
                res.destroy();
            }
        });
        req.on('error', () => outbound.destroy());
        req.pipe(outbound!);
    });

    /** Checks a request for a raw stream, whose answers this code writes itself. */
    function takeStream(req: IncomingMessage, socket: Duplex, target: () => ReturnType<typeof authority>) {
        if (!(socket instanceof Socket)) return void socket.destroy();
        socket.pause();
        const answer = (status: string, extra = '') => {
            if (!socket.writableEnded) socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n${extra}\r\n`);
        };
        if (disabled) return answer('503 Service Unavailable');
        if (!authorized(req))
            return answer('407 Proxy Authentication Required', `Proxy-Authenticate: ${PROXY_CHALLENGE}\r\n`);
        const found = target();
        if (!found) return answer('400 Bad Request');
        if (!hasRoom()) return answer('503 Service Unavailable');
        return { client: socket, answer, stopMonitoring: monitorPendingTunnel(socket) };
    }

    server.on('upgrade', (req, socket, head) => {
        const target = httpTarget(req, true);
        const taken = takeStream(req, socket, () => target);
        if (!taken || !target) return;
        const { client, answer, stopMonitoring } = taken;
        const headers = forwardHeaders(req.headers);
        headers.host = target.hostHeader;
        headers.connection = 'Upgrade';
        headers.upgrade = 'websocket';
        const outbound = request({
            host: target.host,
            port: target.port,
            method: 'GET',
            path: target.path,
            headers,
            agent: single,
            client,
        } as RequestOptions);
        client.once('close', () => outbound.destroy());
        outbound.on('error', () => {
            stopMonitoring();
            if (!client.destroyed) answer('502 Bad Gateway');
        });
        outbound.once('response', response => {
            response.destroy();
            stopMonitoring();
            answer('502 Bad Gateway');
        });
        outbound.once('upgrade', (response, upstream, responseHead) => {
            stopMonitoring();
            const upgraded = response.headers.connection?.toLowerCase().split(',');
            if (
                response.headers.upgrade?.toLowerCase() !== 'websocket' ||
                !upgraded?.some(value => value.trim() === 'upgrade')
            ) {
                upstream.destroy();
                return client.destroy();
            }
            const outgoing = forwardHeaders(response.headers);
            outgoing.connection = 'Upgrade';
            outgoing.upgrade = 'websocket';
            let result = 'HTTP/1.1 101 Switching Protocols\r\n';
            for (const [name, value] of Object.entries(outgoing)) {
                for (const part of Array.isArray(value) ? value : value === undefined ? [] : [value])
                    result += `${name}: ${part}\r\n`;
            }
            client.write(`${result}\r\n`);
            if (responseHead.length) client.write(responseHead);
            join(client, upstream, head);
        });
        outbound.end();
    });
    server.on('connect', (req, socket, head) => {
        const target = authority(req.url);
        const taken = takeStream(req, socket, () =>
            singleHeader(req, 'host') && req.headers.host === req.url ? target : undefined
        );
        if (!taken || !target) return;
        const { client, answer, stopMonitoring } = taken;
        void open(target.host, target.port, client).then(
            remote => {
                stopMonitoring();
                client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
                join(client, remote, head);
            },
            () => {
                stopMonitoring();
                if (!client.destroyed) answer('502 Bad Gateway');
            }
        );
    });
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.off('error', reject);
            resolve();
        });
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Proxy did not bind');
    const disable = () => {
        disabled = true;
        for (const stop of pending) stop.abort();
        for (const stream of upstreams) stream.destroy();
        for (const socket of sockets) socket.destroy();
    };
    let closed: Promise<void> | undefined;
    return {
        port: address.port,
        authenticate: challenge => {
            if (
                !disabled &&
                challenge.isProxy &&
                challenge.host === '127.0.0.1' &&
                challenge.port === address.port &&
                challenge.scheme.toLowerCase() === 'basic' &&
                challenge.realm === PROXY_REALM
            )
                return { username, password };
            return undefined;
        },
        disable,
        close: () =>
            (closed ??= new Promise(resolve => {
                disable();
                server.close(() => resolve());
            })),
    };
}
