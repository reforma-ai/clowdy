import { Duplex } from 'node:stream';
import WebSocket from 'ws';

import { openBrowserProxy, type BrowserStreamConnector } from '../../../../apps/desktop/src/main/remote/browserProxy';

const MAX_WS_FRAME = 32 * 1024;
const HIGH_WATER = 256 * 1024;

export class CloudStreamOpenError extends Error {
    constructor(
        message: string,
        readonly statusCode?: number,
        readonly body?: string
    ) {
        super(message);
    }
}

export interface CloudBrowserConnectorOptions {
    relayUrl: string;
    machineId: string;
    token: string;
    ca: string;
    subprotocol?: string;
    extraHeaders?: Record<string, string>;
}

/**
 * Disposable Desktop BrowserStreamConnector over Clowdy's Cloud collaboration relay WebSocket.
 * Carries raw TCP bytes for one target host:port through the authorized relay and enrolled worker.
 */
export function createCloudBrowserConnector(options: CloudBrowserConnectorOptions): BrowserStreamConnector {
    const wsBase = options.relayUrl.replace(/^http/, 'ws').replace(/\/+$/, '');
    const subprotocol = options.subprotocol ?? 'clowdy.browser.v1';

    return (host: string, port: number, signal: AbortSignal): Promise<Duplex> => {
        if (signal.aborted) return Promise.reject(new CloudStreamOpenError('Aborted before connect'));

        const query = new URLSearchParams({ host, port: String(port) }).toString();
        const url = `${wsBase}/v1/machines/${encodeURIComponent(options.machineId)}/daemon/v1/browser/stream?${query}`;

        return new Promise<Duplex>((resolve, reject) => {
            let settled = false;
            const ws = new WebSocket(url, subprotocol ? [subprotocol] : [], {
                ca: options.ca,
                headers: {
                    authorization: `Bearer ${options.token}`,
                    'x-clowdy-backend-protocol': '1',
                    ...options.extraHeaders,
                },
            });

            const onAbortBeforeOpen = () => {
                if (settled) return;
                settled = true;
                ws.terminate();
                reject(new CloudStreamOpenError('Cloud browser stream aborted'));
            };
            signal.addEventListener('abort', onAbortBeforeOpen, { once: true });

            ws.once('unexpected-response', (_req, res) => {
                if (settled) return;
                settled = true;
                signal.removeEventListener('abort', onAbortBeforeOpen);
                const chunks: Buffer[] = [];
                res.on('data', (chunk: Buffer) => chunks.push(chunk));
                res.on('end', () => {
                    const body = Buffer.concat(chunks).toString('utf8');
                    reject(new CloudStreamOpenError(`Relay rejected stream (${res.statusCode})`, res.statusCode, body));
                });
                res.on('error', () => {
                    reject(new CloudStreamOpenError(`Relay rejected stream (${res.statusCode})`, res.statusCode));
                });
            });

            ws.once('error', error => {
                if (settled) return;
                settled = true;
                signal.removeEventListener('abort', onAbortBeforeOpen);
                reject(new CloudStreamOpenError(error.message));
            });

            ws.once('open', () => {
                if (settled) {
                    ws.terminate();
                    return;
                }
                settled = true;
                signal.removeEventListener('abort', onAbortBeforeOpen);

                let ended = false;
                const duplex = new Duplex({
                    highWaterMark: HIGH_WATER,
                    read() {
                        if (ws.readyState === WebSocket.OPEN) ws.resume();
                    },
                    write(chunk: Buffer | string, _encoding, callback) {
                        if (ws.readyState !== WebSocket.OPEN) {
                            callback(new Error('Cloud browser WebSocket is not open'));
                            return;
                        }
                        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
                        let offset = 0;
                        const sendNext = (err?: Error) => {
                            if (err) {
                                callback(err);
                                return;
                            }
                            if (offset >= buf.length) {
                                callback();
                                return;
                            }
                            if (ws.readyState !== WebSocket.OPEN) {
                                callback(new Error('Cloud browser WebSocket closed during write'));
                                return;
                            }
                            const part = buf.subarray(offset, Math.min(buf.length, offset + MAX_WS_FRAME));
                            offset += part.length;
                            ws.send(part, { binary: true }, sendNext);
                        };
                        sendNext();
                    },
                    final(callback) {
                        callback();
                    },
                    destroy(error, callback) {
                        signal.removeEventListener('abort', onAbortAfterOpen);
                        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
                            ws.close(1000);
                        }
                        callback(error);
                    },
                });

                const onAbortAfterOpen = () => {
                    ws.terminate();
                    duplex.destroy(new Error('Cloud browser stream aborted'));
                };
                signal.addEventListener('abort', onAbortAfterOpen, { once: true });

                ws.on('message', (data, isBinary) => {
                    if (!isBinary) {
                        ws.close(1003, 'Expected binary TCP bytes');
                        duplex.destroy(new Error('Unexpected text frame'));
                        return;
                    }
                    const buf = Buffer.isBuffer(data)
                        ? data
                        : Array.isArray(data)
                          ? Buffer.concat(data)
                          : Buffer.from(data as ArrayBuffer);
                    if (!duplex.push(buf)) ws.pause();
                });

                ws.once('close', () => {
                    signal.removeEventListener('abort', onAbortAfterOpen);
                    if (!ended) {
                        ended = true;
                        duplex.push(null);
                    }
                });

                ws.on('error', err => {
                    signal.removeEventListener('abort', onAbortAfterOpen);
                    duplex.destroy(err);
                });

                resolve(duplex);
            });
        });
    };
}

export async function openCloudBrowserProxy(options: CloudBrowserConnectorOptions, lifetime: AbortSignal) {
    const closed = new AbortController();
    const signal = AbortSignal.any([lifetime, closed.signal]);
    signal.throwIfAborted();
    const connector = createCloudBrowserConnector(options);
    const proxy = await openBrowserProxy((host, port, requestSignal) =>
        connector(host, port, AbortSignal.any([signal, requestSignal]))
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
        disable: proxy.disable,
        close: () => {
            closed.abort();
            return proxy.close();
        },
    };
}
