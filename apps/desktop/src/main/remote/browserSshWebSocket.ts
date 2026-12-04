import { type Socket } from 'node:net';
import WebSocket from 'ws';

import { openBrowserSshChannel } from './browserSshChannel';
import { type BrowserStreamChannel } from './browserStream';
import { isRemoteId } from './validate';

/** Creates a WebSocket exclusively over a verified SSH stdio channel, never a local listener. */
export async function openBrowserSshWebSocket(
    options: Parameters<typeof openBrowserSshChannel>[0] & { token: string; capability: string }
): Promise<BrowserStreamChannel> {
    if (!/^[\x21-\x7e]{1,512}$/.test(options.token) || !/^[a-zA-Z0-9_-]{43}$/.test(options.capability)) {
        throw new Error('Invalid browser channel credentials');
    }
    return (await openPrivateWebSocket(options, '/v1/remote-browser-stream', {
        authorization: `Bearer ${options.token}`,
        'x-clowdy-browser-capability': options.capability,
    })) as unknown as BrowserStreamChannel;
}

/** The caller must keep this owner channel open and revoke its proxy on any loss. */
export async function openBrowserSshOwner(
    options: Parameters<typeof openBrowserSshChannel>[0] & { token: string; environmentId: string; onLost: () => void }
): Promise<{ capability: string; generation: number; signal: AbortSignal; close: () => void }> {
    if (!/^[\x21-\x7e]{1,512}$/.test(options.token) || !isRemoteId(options.environmentId)) {
        throw new Error('Invalid browser owner credentials');
    }
    const socket = await openPrivateWebSocket(
        options,
        '/v1/remote-browser-owner',
        {
            authorization: `Bearer ${options.token}`,
            'x-clowdy-browser-environment': options.environmentId,
        },
        true
    );
    return new Promise((resolve, reject) => {
        let ready = false;
        let invalidated = false;
        const lost = new AbortController();
        const invalidate = () => {
            if (invalidated) return;
            invalidated = true;
            lost.abort();
            if (ready) options.onLost();
        };
        options.signal.addEventListener('abort', invalidate, { once: true });
        const timeout = setTimeout(() => socket.terminate(), 10000);
        socket.on('close', () => {
            clearTimeout(timeout);
            options.signal.removeEventListener('abort', invalidate);
            invalidate();
            if (!ready) reject(new Error('Browser owner unavailable'));
        });
        socket.on('message', (data, binary) => {
            if (ready || binary || !Buffer.isBuffer(data) || data.length > 1024) {
                invalidate();
                return socket.terminate();
            }
            try {
                const value: unknown = JSON.parse(data.toString());
                if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
                const message = value as Record<string, unknown>;
                if (
                    Object.keys(message).length !== 3 ||
                    message.type !== 'owner' ||
                    typeof message.capability !== 'string' ||
                    !/^[a-zA-Z0-9_-]{43}$/.test(message.capability) ||
                    !Number.isSafeInteger(message.generation) ||
                    (message.generation as number) < 0
                )
                    throw new Error();
                clearTimeout(timeout);
                ready = true;
                resolve({
                    capability: message.capability,
                    generation: message.generation as number,
                    signal: lost.signal,
                    close: () => {
                        invalidate();
                        socket.terminate();
                    },
                });
            } catch {
                socket.terminate();
            }
        });
        if (options.signal.aborted || socket.readyState !== WebSocket.OPEN) {
            clearTimeout(timeout);
            options.signal.removeEventListener('abort', invalidate);
            socket.terminate();
            reject(new Error('Browser owner unavailable'));
        } else socket.resume();
    });
}

async function openPrivateWebSocket(
    options: Parameters<typeof openBrowserSshChannel>[0],
    path: string,
    headers: Record<string, string>,
    pauseOnOpen = false
): Promise<WebSocket> {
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
            socket = new WebSocket(`ws://127.0.0.1${path}`, {
                headers,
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
            if (pauseOnOpen) socket.pause();
            // Stream cancellation must close the SSH process immediately, not wait for a WebSocket close handshake.
            socket.close = () => socket.terminate();
            resolve(socket);
        });
        if (options.signal.aborted) abort();
    });
}
