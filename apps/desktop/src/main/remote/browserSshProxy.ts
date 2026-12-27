import { createConnection, type Socket } from 'node:net';

import { openBrowserProxy } from './browserProxy';

function readBytes(socket: Socket, size: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const cleanup = () => {
            socket.off('readable', read);
            socket.off('close', closed);
        };
        const closed = () => {
            cleanup();
            reject(new Error('The SSH SOCKS socket closed during negotiation'));
        };
        const read = () => {
            const chunk: Buffer | null = socket.read(size);
            if (!chunk) return;
            if (chunk.length !== size) return closed();
            cleanup();
            resolve(chunk);
        };
        if (socket.destroyed) return closed();
        socket.once('close', closed);
        socket.on('readable', read);
        read();
    });
}

/** Negotiate SOCKS5 with the private socket owned by the current SSH connection. */
async function connectSshSocks(path: string, host: string, port: number, signal: AbortSignal): Promise<Socket> {
    signal.throwIfAborted();
    const socket = createConnection({ path });
    const abort = () => socket.destroy();
    socket.on('error', abort);
    socket.once('close', () => signal.removeEventListener('abort', abort));
    signal.addEventListener('abort', abort, { once: true });
    try {
        socket.write(Buffer.from([5, 1, 0]));
        const method = await readBytes(socket, 2);
        if (method[0] !== 5 || method[1] !== 0) throw new Error('The SSH SOCKS socket refused negotiation');

        // Send the destination as a string for OpenSSH to resolve on the peer.
        const hostname = Buffer.from(host, 'ascii');
        const request = Buffer.alloc(hostname.length + 7);
        request.set([5, 1, 0, 3, hostname.length]);
        request.set(hostname, 5);
        request.writeUInt16BE(port, 5 + hostname.length);
        socket.write(request);

        const reply = await readBytes(socket, 4);
        if (reply[0] !== 5 || reply[1] !== 0 || reply[2] !== 0)
            throw new Error('The SSH peer could not open the destination');
        const type = reply[3];
        const addressLength = type === 1 ? 4 : type === 4 ? 16 : type === 3 ? (await readBytes(socket, 1))[0] : 0;
        if (!addressLength) throw new Error('Invalid address in SSH SOCKS reply');
        await readBytes(socket, addressLength + 2);
        signal.throwIfAborted();
        return socket;
    } catch (error) {
        socket.destroy();
        throw error;
    }
}

/** The socket path comes from main's SSH connection, never from a browser request. */
export async function openSshBrowserProxy(socketPath: string, lifetime: AbortSignal) {
    const closed = new AbortController();
    const signal = AbortSignal.any([lifetime, closed.signal]);
    signal.throwIfAborted();
    const proxy = await openBrowserProxy((host, port, requestSignal) =>
        connectSshSocks(socketPath, host, port, AbortSignal.any([signal, requestSignal]))
    );
    if (signal.aborted) {
        await proxy.close();
        signal.throwIfAborted();
    }
    signal.addEventListener('abort', proxy.disable, { once: true });
    return {
        port: proxy.port,
        signal,
        authenticate: proxy.authenticate,
        close: () => {
            closed.abort();
            return proxy.close();
        },
    };
}
