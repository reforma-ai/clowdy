import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { isIP, Socket } from 'node:net';

import type { Duplex } from 'node:stream';

/** The connector must be bound to a verified SSH connection and abort pending opens on signal. */
export type BrowserStreamConnector = (host: string, port: number, signal: AbortSignal) => Promise<Duplex>;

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
    username: string;
    password: string;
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
    server.maxConnections = 64;
    server.headersTimeout = 5000;
    server.requestTimeout = 5000;
    server.on('connection', socket => {
        sockets.add(socket);
        socket.setTimeout(10000, () => socket.destroy());
        socket.on('error', () => socket.destroy());
        socket.on('close', () => sockets.delete(socket));
    });
    server.on('request', (_req, res) => res.writeHead(405, { Connection: 'close' }).end());
    server.on('connect', (req, socket, head) => {
        if (!(socket instanceof Socket)) return socket.destroy();
        socket.pause();
        const answer = (status: string, extra = '') =>
            socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n${extra}\r\n`);
        if (disabled) return answer('503 Service Unavailable');
        const supplied = Buffer.from(req.headers['proxy-authorization'] ?? '');
        if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
            return answer('407 Proxy Authentication Required', 'Proxy-Authenticate: Basic realm="clowdy-remote"\r\n');
        }
        const target = authority(req.url);
        if (
            !target ||
            req.headers.host !== req.url ||
            req.rawHeaders.filter((v, i) => i % 2 === 0 && v.toLowerCase() === 'proxy-authorization').length !== 1
        )
            return answer('400 Bad Request');
        const controller = new AbortController();
        pending.add(controller);
        const cancel = () => controller.abort();
        socket.once('close', cancel);
        const timer = setTimeout(cancel, 10000);
        void Promise.resolve()
            .then(() => {
                if (controller.signal.aborted) throw new Error('Proxy request aborted');
                return connect(target.host, target.port, controller.signal);
            })
            .then(remote => {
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
        username,
        password,
        disable,
        close: () =>
            (closed ??= new Promise(resolve => {
                disable();
                server.close(() => resolve());
            })),
    };
}
