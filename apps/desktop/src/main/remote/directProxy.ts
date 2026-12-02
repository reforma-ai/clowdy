import { lookup } from 'node:dns/promises';
import { createServer, type IncomingMessage, request, type ServerResponse } from 'node:http';

import type { Socket } from 'node:net';

/** A bound loopback endpoint. The destination is resolved once so later DNS changes cannot receive credentials. */
export async function openDirectProxy(
    host: string,
    port: number
): Promise<{ port: number; close: () => Promise<void>; disable: () => void }> {
    const destination = await lookup(host);
    const sockets = new Set<Socket>();
    const server = createServer();
    let localPort = 0;
    let disabled = false;

    const valid = (req: IncomingMessage) =>
        req.headers.host === `127.0.0.1:${localPort}` && !!req.url?.startsWith('/') && !req.url.startsWith('//');
    const upstream = (req: IncomingMessage) =>
        request({
            host: destination.address,
            family: destination.family,
            port,
            method: req.method,
            path: req.url,
            headers: { ...req.headers, host: `127.0.0.1:${port}` },
            agent: false,
        });

    server.on('connection', socket => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
    });
    server.on('request', (req: IncomingMessage, res: ServerResponse) => {
        if (disabled) {
            res.writeHead(503).end();
            return;
        }
        if (!valid(req)) {
            res.writeHead(403).end();
            return;
        }
        const target = upstream(req);
        target.on('response', response => {
            const status = response.statusCode ?? 502;
            if (status >= 300 && status < 400) {
                response.destroy();
                res.writeHead(502).end();
                return;
            }
            res.writeHead(status, response.headers);
            response.on('error', () => res.destroy());
            response.on('close', () => {
                if (!response.complete) res.destroy();
            });
            response.pipe(res);
        });
        target.on('error', () => {
            if (!res.headersSent) res.writeHead(502);
            res.end();
        });
        res.on('close', () => target.destroy());
        req.pipe(target);
    });
    server.on('upgrade', (req, socket, head) => {
        if (disabled) {
            socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
            return;
        }
        if (!valid(req)) {
            socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
            return;
        }
        const target = upstream(req);
        target.on('upgrade', (response, remote, remoteHead) => {
            const headers = response.rawHeaders;
            let reply = `HTTP/1.1 101 Switching Protocols\r\n`;
            for (let i = 0; i < headers.length; i += 2) reply += `${headers[i]}: ${headers[i + 1]}\r\n`;
            socket.write(`${reply}\r\n`);
            if (remoteHead.length) socket.write(remoteHead);
            if (head.length) remote.write(head);
            socket.pipe(remote).pipe(socket);
            socket.on('end', () => remote.destroy());
            socket.on('close', () => remote.destroy());
            remote.on('close', () => socket.destroy());
            remote.on('error', () => socket.destroy());
        });
        // Any response other than a successful upgrade, including redirects, ends here.
        target.on('response', response => {
            response.destroy();
            socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
        });
        target.on('error', () => socket.destroy());
        socket.on('error', () => target.destroy());
        socket.on('close', () => target.destroy());
        target.end();
    });

    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.off('error', reject);
            const address = server.address();
            if (!address || typeof address === 'string') return reject(new Error('Could not bind local proxy'));
            localPort = address.port;
            resolve();
        });
    });
    let closed: Promise<void> | undefined;
    return {
        port: localPort,
        disable: () => {
            disabled = true;
            for (const socket of sockets) socket.destroy();
        },
        close: () =>
            (closed ??= new Promise(resolve => {
                server.close(() => resolve());
                for (const socket of sockets) socket.destroy();
            })),
    };
}
