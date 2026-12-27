import { randomBytes, timingSafeEqual } from 'node:crypto';
import { Agent, createServer, type IncomingHttpHeaders, type IncomingMessage, request } from 'node:http';
import { isIP, Socket } from 'node:net';

import type { Duplex } from 'node:stream';

const MAX_BODY = 64 * 1024 * 1024;
const MAX_STREAMS = 64;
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

/** The connector must be bound to a verified SSH connection and abort pending opens on signal. */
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
    let disabled = false;
    function authorized(req: IncomingMessage): boolean {
        const supplied = Buffer.from(req.headers['proxy-authorization'] ?? '');
        return (
            supplied.length === expected.length &&
            timingSafeEqual(supplied, expected) &&
            singleHeader(req, 'proxy-authorization')
        );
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
        if (req.headers['content-length'] && Number(req.headers['content-length']) > MAX_BODY) return fail(413);
        if (pending.size + upstreams.size >= MAX_STREAMS) return fail(503);
        req.pause();
        const controller = new AbortController();
        let opened: Duplex | undefined;
        pending.add(controller);
        const cancel = () => controller.abort();
        res.once('close', cancel);
        const timer = setTimeout(cancel, 10000);
        void Promise.resolve()
            .then(() => {
                if (controller.signal.aborted) throw new Error('Proxy request aborted');
                return connect(target.host, target.port, controller.signal);
            })
            .then(remote => {
                if (disabled || controller.signal.aborted || res.destroyed) return remote.destroy();
                opened = remote;
                req.socket.setTimeout(0);
                upstreams.add(remote);
                remote.once('close', () => upstreams.delete(remote));
                const agent = new Agent({ keepAlive: false });
                agent.createConnection = () => remote as Socket;
                const headers = forwardHeaders(req.headers);
                headers.host = target.hostHeader;
                headers.connection = 'close';
                if (transferEncoding) headers['transfer-encoding'] = 'chunked';
                else if (req.headers['content-length']) headers['content-length'] = req.headers['content-length'];
                const outbound = request({
                    host: target.host,
                    port: target.port,
                    method: req.method,
                    path: target.path,
                    headers,
                    agent,
                });
                res.once('close', () => {
                    outbound.destroy();
                    remote.destroy();
                    agent.destroy();
                });
                outbound.once('error', () => {
                    if (!res.headersSent) fail(502);
                    else res.destroy();
                });
                outbound.once('upgrade', (_response, socket) => {
                    socket.destroy();
                    res.destroy();
                });
                outbound.once('response', response => {
                    res.writeHead(response.statusCode ?? 502, forwardHeaders(response.headers));
                    response.on('error', () => res.destroy());
                    response.pipe(res);
                });
                let length = 0;
                req.on('data', chunk => {
                    length += chunk.length;
                    if (length > MAX_BODY) {
                        outbound.destroy();
                        res.destroy();
                    }
                });
                req.on('error', () => outbound.destroy());
                req.pipe(outbound);
                req.resume();
            })
            .catch(() => {
                opened?.destroy();
                if (!res.destroyed) fail(502);
            })
            .finally(() => {
                clearTimeout(timer);
                pending.delete(controller);
                res.off('close', cancel);
            });
    });
    server.on('upgrade', (req, socket, head) => {
        if (!(socket instanceof Socket)) return socket.destroy();
        socket.pause();
        const answer = (status: string, extra = '') =>
            socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n${extra}\r\n`);
        if (disabled) return answer('503 Service Unavailable');
        if (!authorized(req))
            return answer('407 Proxy Authentication Required', `Proxy-Authenticate: ${PROXY_CHALLENGE}\r\n`);
        const target = httpTarget(req, true);
        if (!target) return answer('400 Bad Request');
        if (pending.size + upstreams.size >= MAX_STREAMS) return answer('503 Service Unavailable');
        const controller = new AbortController();
        let opened: Duplex | undefined;
        pending.add(controller);
        const cancel = () => controller.abort();
        socket.once('close', cancel);
        const stopMonitoring = monitorPendingTunnel(socket);
        const timer = setTimeout(cancel, 10000);
        void Promise.resolve()
            .then(() => {
                if (controller.signal.aborted) throw new Error('Proxy request aborted');
                return connect(target.host, target.port, controller.signal);
            })
            .then(remote => {
                if (disabled || controller.signal.aborted || socket.destroyed) return remote.destroy();
                opened = remote;
                upstreams.add(remote);
                remote.once('close', () => upstreams.delete(remote));
                const agent = new Agent({ keepAlive: false });
                agent.createConnection = () => remote as Socket;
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
                    agent,
                });
                socket.once('close', () => {
                    outbound.destroy();
                    remote.destroy();
                    agent.destroy();
                });
                outbound.once('error', () => socket.destroy());
                outbound.once('response', response => {
                    response.destroy();
                    answer('502 Bad Gateway');
                });
                outbound.once('upgrade', (response, upstream, responseHead) => {
                    stopMonitoring();
                    if (
                        response.headers.upgrade?.toLowerCase() !== 'websocket' ||
                        !response.headers.connection
                            ?.toLowerCase()
                            .split(',')
                            .some(value => value.trim() === 'upgrade')
                    ) {
                        upstream.destroy();
                        return socket.destroy();
                    }
                    const outgoing = forwardHeaders(response.headers);
                    outgoing.connection = 'Upgrade';
                    outgoing.upgrade = 'websocket';
                    let result = 'HTTP/1.1 101 Switching Protocols\r\n';
                    for (const [name, value] of Object.entries(outgoing)) {
                        for (const part of Array.isArray(value) ? value : value === undefined ? [] : [value])
                            result += `${name}: ${part}\r\n`;
                    }
                    socket.write(`${result}\r\n`);
                    if (responseHead.length) socket.write(responseHead);
                    if (head.length) upstream.write(head);
                    socket.setTimeout(0);
                    upstream.on('error', () => socket.destroy());
                    upstream.on('close', () => socket.destroy());
                    socket.pipe(upstream).pipe(socket);
                    socket.resume();
                });
                outbound.end();
            })
            .catch(() => {
                stopMonitoring();
                opened?.destroy();
                if (!socket.destroyed) answer('502 Bad Gateway');
            })
            .finally(() => {
                clearTimeout(timer);
                pending.delete(controller);
                socket.off('close', cancel);
            });
    });
    server.on('connect', (req, socket, head) => {
        if (!(socket instanceof Socket)) return socket.destroy();
        socket.pause();
        const answer = (status: string, extra = '') =>
            socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n${extra}\r\n`);
        if (disabled) return answer('503 Service Unavailable');
        if (!authorized(req))
            return answer('407 Proxy Authentication Required', `Proxy-Authenticate: ${PROXY_CHALLENGE}\r\n`);
        const target = authority(req.url);
        if (!target || !singleHeader(req, 'host') || req.headers.host !== req.url) return answer('400 Bad Request');
        if (pending.size + upstreams.size >= MAX_STREAMS) return answer('503 Service Unavailable');
        const controller = new AbortController();
        pending.add(controller);
        const cancel = () => controller.abort();
        socket.once('close', cancel);
        const stopMonitoring = monitorPendingTunnel(socket);
        const timer = setTimeout(cancel, 10000);
        void Promise.resolve()
            .then(() => {
                if (controller.signal.aborted) throw new Error('Proxy request aborted');
                return connect(target.host, target.port, controller.signal);
            })
            .then(remote => {
                stopMonitoring();
                if (disabled || controller.signal.aborted || socket.destroyed) return remote.destroy();
                upstreams.add(remote);
                remote.on('error', () => socket.destroy());
                remote.on('close', () => {
                    upstreams.delete(remote);
                    socket.destroy();
                });
                socket.once('close', () => remote.destroy());
                socket.setTimeout(0);
                socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
                if (head.length) remote.write(head);
                socket.pipe(remote).pipe(socket);
                socket.resume();
            })
            .catch(() => {
                stopMonitoring();
                if (!socket.destroyed) answer('502 Bad Gateway');
            })
            .finally(() => {
                clearTimeout(timer);
                pending.delete(controller);
                socket.off('close', cancel);
            });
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
        for (const controller of pending) controller.abort();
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
