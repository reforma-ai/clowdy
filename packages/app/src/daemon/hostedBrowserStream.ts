import { terminalTokenProtocol } from '@clowdy/protocol';
import {
    decodeHostedBrowserStreamFrame,
    decodeHostedBrowserStreamServerMessage,
    encodeHostedBrowserStreamMessage,
    HOSTED_BROWSER_STREAM_SUBPROTOCOL,
} from '@clowdy/protocol/hostedBrowserStream';

import type {
    HostedBrowserStreamControl,
    HostedBrowserStreamFrame,
    HostedBrowserStreamServerMessage,
} from '@clowdy/protocol/hostedBrowserStream';

export interface HostedBrowserStreamHandlers {
    onFrame: (frame: HostedBrowserStreamFrame) => void;
    onControlResult?: (message: Extract<HostedBrowserStreamServerMessage, { type: 'control-result' }>) => void;
    onError: (error: Error) => void;
}
export interface HostedBrowserViewerStream {
    acknowledge(sequence: number): boolean;
    control(action: HostedBrowserStreamControl, revision: number, inputEpoch?: number): boolean;
    close(): void;
}
export interface HostedBrowserSocketOptions {
    address: () => { url: string; token: string };
    handlers: HostedBrowserStreamHandlers;
    diagnose?: () => Promise<number | undefined>;
    refreshToken?: () => Promise<boolean>;
    WebSocket?: typeof WebSocket;
    connectionTimeoutMs?: number;
}

/** One attach, without automatic runtime replacement or input replay after a connection was accepted. */
export class HostedBrowserSocket implements HostedBrowserViewerStream {
    #socket?: WebSocket;
    #deadline?: ReturnType<typeof setTimeout>;
    #closed = false;
    #opened = false;
    #pending?: number;
    #sequence = 0;
    #id = 0;
    #controls = new Set<number>();
    constructor(private readonly options: HostedBrowserSocketOptions) {
        this.#deadline = setTimeout(this.#fail, options.connectionTimeoutMs ?? 15_000);
        this.#connect(false);
    }
    #fail = () => {
        if (this.#closed) return;
        this.close();
        this.options.handlers.onError(new Error('The browser stream disconnected'));
    };
    #connect(refreshed: boolean): void {
        if (this.#closed) return;
        const { url, token } = this.options.address();
        try {
            const socket = new (this.options.WebSocket ?? WebSocket)(url, [
                HOSTED_BROWSER_STREAM_SUBPROTOCOL,
                terminalTokenProtocol(token),
            ]);
            this.#socket = socket;
            socket.binaryType = 'arraybuffer';
            socket.onopen = () => {
                if (this.#closed || socket !== this.#socket) return;
                if (socket.protocol !== HOSTED_BROWSER_STREAM_SUBPROTOCOL) {
                    this.#fail();
                    return;
                }
                clearTimeout(this.#deadline);
                this.#opened = true;
            };
            socket.onmessage = event => {
                if (this.#closed || socket !== this.#socket || !this.#opened) return;
                try {
                    if (typeof event.data === 'string') {
                        const message = decodeHostedBrowserStreamServerMessage(event.data);
                        if (!message || message.type === 'end' || !this.#controls.delete(message.id)) {
                            this.#fail();
                            return;
                        }
                        this.options.handlers.onControlResult?.(message);
                    } else {
                        if (!(event.data instanceof ArrayBuffer) || this.#pending !== undefined) {
                            this.#fail();
                            return;
                        }
                        const frame = decodeHostedBrowserStreamFrame(new Uint8Array(event.data));
                        if (!frame || frame.sequence <= this.#sequence) {
                            this.#fail();
                            return;
                        }
                        this.#sequence = frame.sequence;
                        this.#pending = frame.sequence;
                        this.options.handlers.onFrame(frame);
                    }
                } catch {
                    this.#fail();
                }
            };
            socket.onerror = () => {};
            socket.onclose = () => {
                if (this.#closed || socket !== this.#socket) return;
                if (this.#opened || refreshed) {
                    this.#fail();
                    return;
                }
                void (async () => {
                    try {
                        const status = await this.options.diagnose?.();
                        if (this.#closed) return;
                        if (status === 401 && (await this.options.refreshToken?.())) {
                            this.#connect(true);
                        } else this.#fail();
                    } catch {
                        this.#fail();
                    }
                })();
            };
        } catch {
            this.#fail();
        }
    }
    #send(value: Parameters<typeof encodeHostedBrowserStreamMessage>[0]): boolean {
        if (this.#closed || !this.#opened || !this.#socket || this.#socket.bufferedAmount > 64 * 1024) return false;
        try {
            this.#socket.send(encodeHostedBrowserStreamMessage(value));
            return true;
        } catch {
            this.#fail();
            return false;
        }
    }
    acknowledge(sequence: number): boolean {
        if (sequence !== this.#pending) return false;
        if (!this.#send({ type: 'ack', version: 1, sequence })) return false;
        this.#pending = undefined;
        return true;
    }
    control(action: HostedBrowserStreamControl, revision: number, inputEpoch?: number): boolean {
        if (this.#controls.size >= 16) return false;
        const id = ++this.#id;
        if (
            !this.#send({
                type: 'control',
                version: 1,
                id,
                revision,
                action,
                ...(inputEpoch === undefined ? {} : { inputEpoch }),
            })
        )
            return false;
        this.#controls.add(id);
        return true;
    }
    get closed(): boolean {
        return this.#closed;
    }
    close(): void {
        if (this.#closed) return;
        this.#closed = true;
        clearTimeout(this.#deadline);
        this.#controls.clear();
        this.#socket?.close();
    }
    /** Transport identity/auth changes retire accepted streams; initial 401 refresh can still finish. */
    setToken(): void {
        if (this.#opened) this.#fail();
    }
    invalidate(): void {
        this.#fail();
    }
}
