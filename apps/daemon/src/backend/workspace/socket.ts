import { isTerminalSize, MAX_TERMINAL_INPUT_BYTES } from '@clowdy/protocol';

const DEFAULT_FRAME_LIMIT = 16 * 1024 * 1024;
const BUFFER_HIGH_WATER = 1024 * 1024;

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
export async function* tunnelFrames(stream: ReadableStream<Uint8Array>, limit = DEFAULT_FRAME_LIMIT) {
    const reader = stream.getReader();
    let buffered = new Uint8Array(0);
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) {
                if (buffered.length) throw new Error('Incomplete tunnel socket frame');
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
        await reader.cancel().catch(() => {});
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

export type TunnelSocketMode = 'terminal' | 'interactive' | 'fs-watch';

/** Backend-side WebSocket <-> tunnel byte stream bridge for interactive, terminal, and watch sockets. */
export class TunnelSocketBridge {
    readonly abort = new AbortController();
    readonly input: ReadableStream<Uint8Array>;
    #controller!: ReadableStreamDefaultController<Uint8Array>;
    #closed = false;
    #socket?: { close(code?: number, reason?: string): unknown };

    constructor(readonly mode: TunnelSocketMode) {
        this.input = new ReadableStream<Uint8Array>(
            {
                start: c => {
                    this.#controller = c;
                },
            },
            { highWaterMark: BUFFER_HIGH_WATER, size: chunk => chunk?.length ?? 0 }
        );
    }

    close(): void {
        if (this.#closed) return;
        this.#closed = true;
        this.abort.abort();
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
            if (this.mode === 'interactive' && (typeof raw !== 'string' || raw.length > 4 * 1024 * 1024))
                throw new Error();
            if (this.mode === 'fs-watch') throw new Error();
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
            for await (const data of tunnelFrames(response.body)) {
                if (this.#closed || socket.getBufferedAmount() > BUFFER_HIGH_WATER) break;
                socket.send(data);
            }
        } catch {
            // Revocation, expiry, or worker disconnect closes this socket cleanly.
        } finally {
            this.close();
            socket.close(1001);
        }
    }
}
