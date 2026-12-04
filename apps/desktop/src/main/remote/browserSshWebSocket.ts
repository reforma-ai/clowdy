import { type Socket } from 'node:net';
import WebSocket from 'ws';

import { openBrowserSshChannel } from './browserSshChannel';
import { type BrowserStreamChannel } from './browserStream';

/** Creates a WebSocket exclusively over a verified SSH stdio channel, never a local listener. */
export async function openBrowserSshWebSocket(
    options: Parameters<typeof openBrowserSshChannel>[0] & { token: string; capability: string }
): Promise<BrowserStreamChannel> {
    if (!/^[\x21-\x7e]{1,512}$/.test(options.token) || !/^[a-zA-Z0-9_-]{43}$/.test(options.capability)) {
        throw new Error('Invalid browser channel credentials');
    }
    const channel = await openBrowserSshChannel(options);
    if (options.signal.aborted || channel.destroyed) {
        channel.destroy();
        throw new Error('SSH channel unavailable');
    }
    // Node's HTTP client treats its transport as a Socket even when createConnection supplies a Duplex.
    // Keep-alive cleanup calls this method on non-upgrade responses; the independent deadline below
    // enforces the opening timeout without relying on Socket-specific idle timers.
    Object.assign(channel, { setTimeout: () => channel });
    channel.on('error', () => undefined);
    return new Promise((resolve, reject) => {
        let settled = false;
        let socket: WebSocket;
        const abort = () => {
            channel.destroy();
            socket?.terminate();
        };
        const deadline = setTimeout(abort, 10000);
        try {
            socket = new WebSocket('ws://127.0.0.1/v1/remote-browser-stream', {
                headers: {
                    authorization: `Bearer ${options.token}`,
                    'x-clowdy-browser-capability': options.capability,
                },
                createConnection: () => channel as Socket,
                followRedirects: false,
                handshakeTimeout: 10000,
                perMessageDeflate: false,
                maxPayload: 16384,
                maxFragments: 64,
                maxBufferedChunks: 64,
                maxHeaderSize: 8192,
            } as WebSocket.ClientOptions);
        } catch {
            clearTimeout(deadline);
            channel.destroy();
            reject(new Error('WebSocket connection failed'));
            return;
        }
        options.signal.addEventListener('abort', abort, { once: true });
        socket.on('unexpected-response', (_request, response) => {
            response.destroy();
            abort();
        });
        socket.on('error', () => {
            if (!settled) {
                settled = true;
                reject(new Error('WebSocket connection failed'));
            }
        });
        socket.once('close', () => {
            clearTimeout(deadline);
            options.signal.removeEventListener('abort', abort);
            channel.destroy();
            if (!settled) {
                settled = true;
                reject(new Error('WebSocket connection failed'));
            }
        });
        socket.once('open', () => {
            if (options.signal.aborted || channel.destroyed) return abort();
            clearTimeout(deadline);
            settled = true;
            // Stream cancellation must close the SSH process immediately, not wait for a WebSocket close handshake.
            socket.close = () => socket.terminate();
            resolve(socket as unknown as BrowserStreamChannel);
        });
        if (options.signal.aborted) abort();
    });
}
