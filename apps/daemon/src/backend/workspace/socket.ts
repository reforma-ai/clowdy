import {
    BROWSER_TUNNEL_MAX_FRAME_BYTES,
    INTERACTIVE_HIGH_WATER_BYTES,
    isTerminalSize,
    MAX_INTERACTIVE_BUFFERED_BYTES,
    MAX_TERMINAL_INPUT_BYTES,
    REMOTE_BROWSER_CONTROL_MAX_MESSAGE_BYTES,
    REMOTE_BROWSER_CONTROL_MAX_REQUEST_BYTES,
    SSH_RELAY_MAX_FRAME_BYTES,
} from '@clowdy/protocol';
import {
    HOSTED_BROWSER_STREAM_MAX_MESSAGE_BYTES,
    HOSTED_BROWSER_STREAM_MAX_PACKET_BYTES,
} from '@clowdy/protocol/hostedBrowserStream';

const DEFAULT_FRAME_LIMIT = 16 * 1024 * 1024;
const BUFFER_HIGH_WATER = 1024 * 1024;
const INTERACTIVE_MAX_FRAME_BYTES = 4 * 1024 * 1024 + 32 * 1024;
const INTERACTIVE_INPUT_HIGH_WATER = INTERACTIVE_MAX_FRAME_BYTES + 64 * 1024;
const REMOTE_BROWSER_CONTROL_INPUT_HIGH_WATER = REMOTE_BROWSER_CONTROL_MAX_MESSAGE_BYTES + 64 * 1024;

/** Encodes one WebSocket message (`string` = text frame 0, `Uint8Array` = binary frame 1) for tunnel byte transport. */
export function tunnelFrame(data: string | Uint8Array, limit = DEFAULT_FRAME_LIMIT): Uint8Array {
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    if (bytes.length > limit) throw new Error('Tunnel socket frame too large');
    const frame = new Uint8Array(5 + bytes.length);
    frame[0] = typeof data === 'string' ? 0 : 1;
    new DataView(frame.buffer).setUint32(1, bytes.length);
    frame.set(bytes, 5);
    return frame;
}

/** Decodes length-prefixed WebSocket frames from a tunnel stream. */
export async function* tunnelFrames(
    stream: ReadableStream<Uint8Array>,
    limit = DEFAULT_FRAME_LIMIT,
    signal?: AbortSignal,
    { preventCancel = false } = {}
) {
    const reader = stream.getReader();
    const onAbort = () => {
        if (preventCancel) reader.releaseLock();
        else void reader.cancel().catch(() => {});
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    let buffered = new Uint8Array(0);
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) {
                if (buffered.length && !signal?.aborted) throw new Error('Incomplete tunnel socket frame');
                return;
            }
            if (buffered.length + value.length > limit + 65541) throw new Error('Tunnel socket buffer too large');
            const joined = new Uint8Array(buffered.length + value.length);
            joined.set(buffered);
            joined.set(value, buffered.length);
            buffered = joined;
            while (buffered.length >= 5) {
                const size = new DataView(buffered.buffer, buffered.byteOffset).getUint32(1);
                if (size > limit || buffered[0]! > 1) throw new Error('Invalid tunnel socket frame');
                if (buffered.length < size + 5) break;
                const bytes = buffered.slice(5, size + 5);
                yield buffered[0] === 0 ? new TextDecoder('utf-8', { fatal: true }).decode(bytes) : bytes;
                buffered = buffered.slice(size + 5);
            }
        }
    } finally {
        signal?.removeEventListener('abort', onAbort);
        if (!preventCancel) await reader.cancel().catch(() => {});
        reader.releaseLock();
    }
}

export function isValidTerminalInput(data: string | Uint8Array): boolean {
    if (typeof data !== 'string') return data.length <= MAX_TERMINAL_INPUT_BYTES;
    if (data.length > 1024) return false;
    try {
        const msg = JSON.parse(data);
        return msg.type === 'resize' && Object.keys(msg).length === 3 && isTerminalSize(msg.cols, msg.rows);
    } catch {
        return false;
    }
}

export type TunnelSocketMode =
    | 'terminal'
    | 'interactive'
    | 'fs-watch'
    | 'browser-tunnel'
    | 'hosted-browser-stream'
    | 'remote-browser-control'
    | 'ssh-agent-relay';

/** Backend-side WebSocket <-> tunnel byte stream bridge for workspace sockets. */
export class TunnelSocketBridge {
    readonly abort = new AbortController();
    readonly input: ReadableStream<Uint8Array>;
    #controller!: ReadableStreamDefaultController<Uint8Array>;
    #closed = false;
    #backpressured = false;
    #drainWaiters = new Set<() => void>();
    #socket?: { close(code?: number, reason?: string): unknown };

    constructor(readonly mode: TunnelSocketMode) {
        const highWaterMark =
            mode === 'interactive'
                ? INTERACTIVE_INPUT_HIGH_WATER
                : mode === 'remote-browser-control'
                  ? REMOTE_BROWSER_CONTROL_INPUT_HIGH_WATER
                  : BUFFER_HIGH_WATER;
        this.input = new ReadableStream<Uint8Array>(
            {
                start: c => {
                    this.#controller = c;
                },
            },
            { highWaterMark, size: chunk => chunk?.length ?? 0 }
        );
    }

    drain(): void {
        this.#backpressured = false;
        for (const wake of [...this.#drainWaiters]) wake();
    }

    #waitForDrain(): Promise<void> {
        if (this.#closed || this.abort.signal.aborted) return Promise.resolve();
        return new Promise(resolve => {
            const wake = () => {
                this.#drainWaiters.delete(wake);
                this.abort.signal.removeEventListener('abort', wake);
                resolve();
            };
            this.#drainWaiters.add(wake);
            this.abort.signal.addEventListener('abort', wake, { once: true });
        });
    }

    close(): void {
        if (this.#closed) return;
        this.#closed = true;
        this.abort.abort();
        for (const wake of [...this.#drainWaiters]) wake();
        try {
            this.#controller.close();
        } catch {
            // Stream may already be canceled or errored.
        }
        try {
            this.#socket?.close(1001);
        } catch {
            // Socket may already be closing.
        }
    }

    message(raw: string | Uint8Array): void {
        try {
            if (this.#closed) throw new Error();
            if (this.mode === 'terminal' && !isValidTerminalInput(raw)) throw new Error();
            if (
                this.mode === 'interactive' &&
                (typeof raw !== 'string' || Buffer.byteLength(raw) > INTERACTIVE_MAX_FRAME_BYTES)
            )
                throw new Error();
            if (this.mode === 'fs-watch') throw new Error();
            if (
                this.mode === 'browser-tunnel' &&
                (typeof raw === 'string' || raw.byteLength > BROWSER_TUNNEL_MAX_FRAME_BYTES)
            )
                throw new Error();
            if (
                this.mode === 'hosted-browser-stream' &&
                (typeof raw !== 'string' || Buffer.byteLength(raw) > HOSTED_BROWSER_STREAM_MAX_MESSAGE_BYTES)
            )
                throw new Error();
            if (
                this.mode === 'remote-browser-control' &&
                (typeof raw !== 'string' || Buffer.byteLength(raw) > REMOTE_BROWSER_CONTROL_MAX_MESSAGE_BYTES)
            )
                throw new Error();
            if (
                this.mode === 'ssh-agent-relay' &&
                (typeof raw !== 'string' || Buffer.byteLength(raw) > SSH_RELAY_MAX_FRAME_BYTES)
            )
                throw new Error();
            const frame = tunnelFrame(raw);
            if ((this.#controller.desiredSize ?? 0) < frame.length) throw new Error();
            this.#controller.enqueue(frame);
        } catch {
            this.close();
        }
    }

    async open(
        socket: {
            send(data: string | Uint8Array): unknown;
            close(code?: number, reason?: string): unknown;
            getBufferedAmount(): number;
        },
        response: Response
    ): Promise<void> {
        this.#socket = socket;
        const closed = () => socket.close(1001);
        this.abort.signal.addEventListener('abort', closed, { once: true });
        try {
            if (this.#closed || !response.body) return;
            const limit =
                this.mode === 'hosted-browser-stream'
                    ? HOSTED_BROWSER_STREAM_MAX_PACKET_BYTES
                    : this.mode === 'remote-browser-control'
                      ? REMOTE_BROWSER_CONTROL_MAX_REQUEST_BYTES
                      : this.mode === 'ssh-agent-relay'
                        ? SSH_RELAY_MAX_FRAME_BYTES
                        : undefined;
            for await (const data of tunnelFrames(response.body, limit)) {
                if (this.#closed) break;
                if (
                    (this.mode === 'remote-browser-control' || this.mode === 'ssh-agent-relay') &&
                    typeof data !== 'string'
                )
                    break;
                while (
                    !this.#closed &&
                    (this.#backpressured || socket.getBufferedAmount() > INTERACTIVE_HIGH_WATER_BYTES)
                ) {
                    if (socket.getBufferedAmount() > MAX_INTERACTIVE_BUFFERED_BYTES) return;
                    await this.#waitForDrain();
                }
                if (this.#closed) break;
                const sent = socket.send(data);
                if (sent === 0) break;
                if (sent === -1) this.#backpressured = true;
                if (socket.getBufferedAmount() > MAX_INTERACTIVE_BUFFERED_BYTES) break;
            }
        } catch {
            // Revocation, expiry, or worker disconnect closes this socket cleanly.
        } finally {
            this.close();
            socket.close(1001);
        }
    }
}
