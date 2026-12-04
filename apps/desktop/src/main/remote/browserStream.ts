import { Duplex } from 'node:stream';

/** An already authenticated, private channel. The caller owns peer verification and tunnel lifetime. */
export interface BrowserStreamChannel {
    send(data: string | Uint8Array, callback: (error?: Error) => void): void;
    on(event: 'message', listener: (data: Buffer, binary: boolean) => void): this;
    on(event: 'close', listener: () => void): this;
    on(event: 'error', listener: (error: Error) => void): this;
    close(): void;
}

const WINDOW = 65536;
const FRAME = 16384;

/** One credit-controlled TCP stream on an already authenticated WebSocket. */
export function openBrowserStream(
    channel: BrowserStreamChannel,
    host: string,
    port: number,
    signal: AbortSignal
): Promise<Duplex> {
    return new Promise((resolve, reject) => {
        let opened = false;
        let settled = false;
        let sendCredit = 0;
        let receiveCredit = 0;
        let remoteEnded = false;
        let sending = false;
        let pending: { data: Buffer; offset: number; callback: (error?: Error | null) => void } | undefined;
        const fail = (error: Error) => stream.destroy(error);
        const send = (data: string | Uint8Array) => {
            try {
                channel.send(data, error => {
                    if (error) fail(error);
                });
            } catch (error) {
                fail(error instanceof Error ? error : new Error('Stream send failed'));
            }
        };
        const sendControl = (value: object) => send(JSON.stringify(value));
        const pump = () => {
            if (pending && sendCredit > 0 && !stream.destroyed && !sending) {
                const count = Math.min(FRAME, sendCredit, pending.data.length - pending.offset);
                const chunk = pending.data.subarray(pending.offset, pending.offset + count);
                sendCredit -= count;
                pending.offset += count;
                sending = true;
                try {
                    channel.send(chunk, error => {
                        sending = false;
                        if (error) return fail(error);
                        if (pending && pending.offset === pending.data.length) {
                            const done = pending.callback;
                            pending = undefined;
                            done();
                        }
                        pump();
                    });
                } catch (error) {
                    fail(error instanceof Error ? error : new Error('Stream send failed'));
                }
            }
        };
        const grant = () => {
            if (!opened || remoteEnded || stream.destroyed) return;
            const available = WINDOW - stream.readableLength - receiveCredit;
            if (available > 0) {
                receiveCredit += available;
                sendControl({ type: 'credit', bytes: available });
            }
        };
        const stream = new Duplex({
            readableHighWaterMark: WINDOW,
            writableHighWaterMark: WINDOW,
            // Node can call _read before it removes buffered bytes for the caller.
            read: () => queueMicrotask(grant),
            write(chunk: Buffer, _encoding, callback) {
                if (chunk.length === 0) return callback();
                pending = { data: chunk, offset: 0, callback };
                pump();
            },
            final(callback) {
                sendControl({ type: 'end' });
                callback();
            },
            destroy(error, callback) {
                clearTimeout(timeout);
                signal.removeEventListener('abort', abort);
                channel.close();
                if (pending) {
                    const done = pending.callback;
                    pending = undefined;
                    done(error ?? new Error('Stream closed'));
                }
                if (!settled) {
                    settled = true;
                    reject(error ?? new Error('Stream closed'));
                }
                callback(error);
            },
        });
        // The caller may not have received the stream yet when it fails.
        stream.on('error', () => undefined);
        const abort = () => fail(new Error('Stream cancelled'));
        const timeout = setTimeout(() => fail(new Error('Stream open timed out')), 10000);
        signal.addEventListener('abort', abort, { once: true });
        channel.on('close', () => {
            if (remoteEnded && stream.writableFinished) stream.destroy();
            else fail(new Error('Stream channel closed'));
        });
        channel.on('error', fail);
        channel.on('message', (data, binary) => {
            if (stream.destroyed) return;
            if (binary) {
                if (!opened || remoteEnded || !data.length || data.length > FRAME || data.length > receiveCredit)
                    return fail(new Error('Invalid stream data'));
                receiveCredit -= data.length;
                stream.push(data);
                return;
            }
            if (data.length > 1024) return fail(new Error('Invalid stream control'));
            let message: unknown;
            try {
                message = JSON.parse(data.toString('utf8'));
            } catch {
                return fail(new Error('Invalid stream control'));
            }
            if (!message || typeof message !== 'object' || Array.isArray(message))
                return fail(new Error('Invalid stream control'));
            const value = message as Record<string, unknown>;
            if (!opened && value.type === 'opened' && value.credit === WINDOW && Object.keys(value).length === 2) {
                opened = true;
                sendCredit = WINDOW;
                clearTimeout(timeout);
                settled = true;
                resolve(stream);
                grant();
            } else if (
                opened &&
                value.type === 'credit' &&
                Object.keys(value).length === 2 &&
                Number.isInteger(value.bytes) &&
                (value.bytes as number) > 0 &&
                sendCredit + (value.bytes as number) <= WINDOW
            ) {
                sendCredit += value.bytes as number;
                pump();
            } else if (opened && value.type === 'end' && !remoteEnded && Object.keys(value).length === 1) {
                remoteEnded = true;
                stream.push(null);
            } else fail(new Error('Invalid stream control'));
        });
        if (signal.aborted) abort();
        else sendControl({ type: 'open', host, port });
    });
}
