import { tokenFromTerminalProtocols } from '@clowdy/protocol';

import { base64ToBytes, bytesToBase64 } from './base64';
import { ClowdyNative, type ClowdyNativePlugin, type NativeEvents } from './clowdyNative';

import type { PluginListenerHandle } from '@capacitor/core';

function closeEvent(code: number, reason: string, wasClean: boolean): CloseEvent {
    if (typeof CloseEvent !== 'undefined') return new CloseEvent('close', { code, reason, wasClean });
    return Object.assign(new Event('close'), { code, reason, wasClean }) as CloseEvent;
}

/** Multiplexes native socket events through one listener per event name to avoid listener churn and O(N) bridge fan-out. */
export function createNativeWebSocket(plugin: ClowdyNativePlugin): typeof WebSocket {
    interface SocketHandlers {
        onOpen(event: NativeEvents['wsOpen']): void;
        onMessage(event: NativeEvents['wsMessage']): void;
        onBuffered(event: NativeEvents['wsBuffered']): void;
        onError(): void;
        onClose(event: NativeEvents['wsClose']): void;
    }

    const active = new Map<string, SocketHandlers>();
    let listening: Promise<void> | undefined;

    const ensureListening = (): Promise<void> => {
        listening ??= (async () => {
            const handles: PluginListenerHandle[] = [];
            try {
                handles.push(await plugin.addListener('wsOpen', event => active.get(event.socketId)?.onOpen(event)));
                handles.push(
                    await plugin.addListener('wsMessage', event => active.get(event.socketId)?.onMessage(event))
                );
                handles.push(
                    await plugin.addListener('wsBuffered', event => active.get(event.socketId)?.onBuffered(event))
                );
                handles.push(await plugin.addListener('wsError', event => active.get(event.socketId)?.onError()));
                handles.push(await plugin.addListener('wsClose', event => active.get(event.socketId)?.onClose(event)));
            } catch (error) {
                listening = undefined;
                for (const handle of handles) void handle.remove().catch(() => undefined);
                throw error;
            }
        })();
        return listening;
    };

    class NativeSocket extends EventTarget {
        static readonly CONNECTING = 0;
        static readonly OPEN = 1;
        static readonly CLOSING = 2;
        static readonly CLOSED = 3;
        readonly CONNECTING = 0;
        readonly OPEN = 1;
        readonly CLOSING = 2;
        readonly CLOSED = 3;
        readonly url: string;
        readonly extensions = '';
        protocol = '';
        binaryType: BinaryType = 'blob';
        readyState = 0;
        onopen: ((this: WebSocket, event: Event) => unknown) | null = null;
        onmessage: ((this: WebSocket, event: MessageEvent) => unknown) | null = null;
        onclose: ((this: WebSocket, event: CloseEvent) => unknown) | null = null;
        onerror: ((this: WebSocket, event: Event) => unknown) | null = null;
        readonly #socketId = crypto.randomUUID();
        readonly #early: NativeEvents['wsMessage'][] = [];
        #queuedBytes = 0;
        #nativeBytes = 0;
        #bufferEventVersion = 0;
        #sendQueue = Promise.resolve();
        #terminal = false;

        constructor(url: string | URL, protocols?: string | string[]) {
            super();
            const parsed = new URL(url);
            if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:')
                throw new DOMException('Invalid WebSocket URL', 'SyntaxError');
            if (parsed.hash) throw new DOMException('WebSocket URL contains a fragment', 'SyntaxError');
            this.url = parsed.href;
            const offered = typeof protocols === 'string' ? [protocols] : (protocols ?? []);
            if (
                new Set(offered).size !== offered.length ||
                offered.some(value => !/^[!#$%&'*+\-.^_`|~\dA-Za-z]+$/.test(value))
            ) {
                throw new DOMException('Invalid WebSocket protocols', 'SyntaxError');
            }
            const token = tokenFromTerminalProtocols(offered.join(','));
            const headers: Record<string, string> = { 'x-clowdy-backend-protocol': '1' };
            if (token) headers.Authorization = `Bearer ${token}`;
            void this.#connect(
                headers,
                offered.filter(value => !value.startsWith('clowdy.token.'))
            );
        }

        get bufferedAmount(): number {
            return this.#queuedBytes + this.#nativeBytes;
        }

        #emit(event: Event): void {
            this.dispatchEvent(event);
            const socket = this as unknown as WebSocket;
            if (event.type === 'open') this.onopen?.call(socket, event);
            else if (event.type === 'message') this.onmessage?.call(socket, event as MessageEvent);
            else if (event.type === 'close') this.onclose?.call(socket, event as CloseEvent);
            else if (event.type === 'error') this.onerror?.call(socket, event);
        }

        async #connect(headers: Record<string, string>, protocols: string[]): Promise<void> {
            active.set(this.#socketId, {
                onOpen: event => {
                    if (this.#terminal || this.readyState !== this.CONNECTING) return;
                    this.protocol = event.protocol;
                    this.readyState = this.OPEN;
                    this.#emit(new Event('open'));
                    for (const message of this.#early.splice(0)) this.#message(message);
                },
                onMessage: event => {
                    if (this.#terminal) return;
                    if (this.readyState === this.CONNECTING) this.#early.push(event);
                    else if (this.readyState === this.OPEN) this.#message(event);
                },
                onBuffered: event => {
                    if (this.#terminal) return;
                    this.#bufferEventVersion++;
                    this.#nativeBytes = Math.max(0, event.bufferedAmount);
                },
                onError: () => {
                    if (!this.#terminal) this.#fail();
                },
                onClose: event => {
                    if (!this.#terminal) this.#finish(event.code, event.reason, event.wasClean);
                },
            });
            try {
                await ensureListening();
                if (this.#terminal) return;
                await plugin.wsConnect({ socketId: this.#socketId, url: this.url, headers, protocols });
                // A native connect can finish after the caller closed during CONNECTING.
                if (this.#terminal) await plugin.wsClose({ socketId: this.#socketId });
            } catch {
                if (!this.#terminal) this.#fail();
            }
        }

        #message(event: NativeEvents['wsMessage']): void {
            const bytes = event.isBinary ? base64ToBytes(event.data) : undefined;
            const data = bytes ? (this.binaryType === 'arraybuffer' ? bytes.buffer : new Blob([bytes])) : event.data;
            this.#emit(new MessageEvent('message', { data, origin: new URL(this.url).origin }));
        }

        #fail(): void {
            if (this.#terminal) return;
            this.#emit(new Event('error'));
            void plugin.wsClose({ socketId: this.#socketId }).catch(() => undefined);
            this.#finish(1006, '', false);
        }

        #finish(code: number, reason: string, wasClean: boolean): void {
            if (this.#terminal) return;
            this.#terminal = true;
            this.readyState = this.CLOSED;
            this.#nativeBytes = 0;
            this.#early.length = 0;
            active.delete(this.#socketId);
            this.#emit(closeEvent(code, reason, wasClean));
        }

        send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
            if (this.readyState === this.CONNECTING)
                throw new DOMException('WebSocket is connecting', 'InvalidStateError');
            const size =
                typeof data === 'string'
                    ? new TextEncoder().encode(data).byteLength
                    : data instanceof Blob
                      ? data.size
                      : data.byteLength;
            if (this.readyState !== this.OPEN) return;
            // Copy caller-owned buffers now, before a queued native write can observe mutations.
            const value =
                typeof data === 'string' || data instanceof Blob
                    ? data
                    : ArrayBuffer.isView(data)
                      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice()
                      : new Uint8Array(data).slice();
            this.#queuedBytes += size;
            this.#sendQueue = this.#sendQueue.then(async () => {
                try {
                    if (this.#terminal) return;
                    const bytes = value instanceof Blob ? new Uint8Array(await value.arrayBuffer()) : value;
                    const bufferEventVersion = this.#bufferEventVersion;
                    const result = await plugin.wsSend({
                        socketId: this.#socketId,
                        data: typeof bytes === 'string' ? bytes : bytesToBase64(bytes),
                        isBinary: typeof bytes !== 'string',
                    });
                    if (!this.#terminal && bufferEventVersion === this.#bufferEventVersion) {
                        this.#nativeBytes = Math.max(0, result.bufferedAmount);
                    }
                } catch {
                    this.#fail();
                } finally {
                    this.#queuedBytes -= size;
                }
            });
        }

        close(code?: number, reason = ''): void {
            if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999))
                throw new DOMException('Invalid close code', 'InvalidAccessError');
            if (new TextEncoder().encode(reason).byteLength > 123)
                throw new DOMException('Close reason is too long', 'SyntaxError');
            if (this.readyState === this.CLOSED || this.readyState === this.CLOSING) return;
            const connecting = this.readyState === this.CONNECTING;
            this.readyState = this.CLOSING;
            if (connecting) {
                void plugin.wsClose({ socketId: this.#socketId, code, reason }).catch(() => undefined);
                this.#finish(1006, '', false);
            } else {
                // Preserve application send ordering before the native close handshake.
                void this.#sendQueue
                    .then(() => plugin.wsClose({ socketId: this.#socketId, code, reason }))
                    .catch(() => this.#fail());
            }
        }
    }
    return NativeSocket as unknown as typeof WebSocket;
}

export const NativeWebSocket = createNativeWebSocket(ClowdyNative);

export default NativeWebSocket;
