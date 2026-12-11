import { isTerminalSize, MAX_TERMINAL_INPUT_BYTES } from '@clowdy/protocol';

/** Typed native terminal frames inside the existing credited workspace byte channel. */
const LIMIT = 2 * 1024 * 1024;
export function terminalFrame(data: string | Uint8Array): Uint8Array {
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    if (bytes.length > LIMIT) throw new Error('Terminal frame too large');
    const frame = new Uint8Array(5 + bytes.length);
    frame[0] = typeof data === 'string' ? 0 : 1;
    new DataView(frame.buffer).setUint32(1, bytes.length);
    frame.set(bytes, 5);
    return frame;
}
export async function* terminalFrames(stream: ReadableStream<Uint8Array>) {
    const reader = stream.getReader();
    let buffered = new Uint8Array(0);
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) {
                if (buffered.length) throw new Error('Incomplete terminal frame');
                return;
            }
            if (buffered.length + value.length > LIMIT + 65541) throw new Error('Terminal buffer too large');
            const joined = new Uint8Array(buffered.length + value.length);
            joined.set(buffered);
            joined.set(value, buffered.length);
            buffered = joined;
            while (buffered.length >= 5) {
                const size = new DataView(buffered.buffer, buffered.byteOffset).getUint32(1);
                if (size > LIMIT || buffered[0]! > 1) throw new Error('Invalid terminal frame');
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
export function terminalInput(data: string | Uint8Array): boolean {
    if (typeof data !== 'string') return data.length <= MAX_TERMINAL_INPUT_BYTES;
    if (data.length > 1024) return false;
    try {
        const msg = JSON.parse(data);
        return msg.type === 'resize' && Object.keys(msg).length === 3 && isTerminalSize(msg.cols, msg.rows);
    } catch {
        return false;
    }
}

/** Fixed native loopback target supplied only by the owning daemon, never by the remote caller. */
export function nativeTerminal(
    url: string,
    token: string,
    input: ReadableStream<Uint8Array>,
    signal: AbortSignal
): Promise<Response> {
    return new Promise((resolve, reject) => {
        const socket = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } } as unknown as string[]);
        socket.binaryType = 'arraybuffer';
        let controller: ReadableStreamDefaultController<Uint8Array>;
        let ended = false;
        const close = () => {
            if (ended) return;
            ended = true;
            signal.removeEventListener('abort', abort);
            socket.close();
            controller.error(new Error('Terminal stream closed'));
            reject(new Error('Terminal stream closed'));
        };
        const abort = () => close();
        const output = new ReadableStream<Uint8Array>(
            {
                start(c) {
                    controller = c;
                },
                cancel: close,
            },
            { highWaterMark: LIMIT, size: chunk => chunk?.length ?? 0 }
        );
        socket.onmessage = event => {
            try {
                const frame = terminalFrame(
                    typeof event.data === 'string' ? event.data : new Uint8Array(event.data as ArrayBuffer)
                );
                if ((controller.desiredSize ?? 0) < frame.length) return close();
                controller.enqueue(frame);
            } catch {
                close();
            }
        };
        socket.onclose = close;
        socket.onerror = close;
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) close();
        socket.onopen = () => {
            if (ended) return;
            resolve(new Response(output));
            void (async () => {
                try {
                    for await (const data of terminalFrames(input)) {
                        if (
                            !terminalInput(data) ||
                            signal.aborted ||
                            socket.readyState !== WebSocket.OPEN ||
                            socket.bufferedAmount > 256 * 1024
                        )
                            throw new Error();
                        socket.send(data);
                    }
                } catch {
                    /* Invalid input and cancellation close only this attachment */
                } finally {
                    close();
                }
            })();
        };
    });
}

/** One browser attachment. Congestion disconnects it; reconnect obtains a fresh native screen. */
export class WorkspaceTerminal {
    readonly abort = new AbortController();
    readonly input: ReadableStream<Uint8Array>;
    #controller!: ReadableStreamDefaultController<Uint8Array>;
    #closed = false;
    constructor() {
        this.input = new ReadableStream<Uint8Array>(
            {
                start: c => {
                    this.#controller = c;
                },
            },
            {
                highWaterMark: 256 * 1024,
                size: chunk => chunk?.length ?? 0,
            }
        );
    }
    close() {
        if (this.#closed) return;
        this.#closed = true;
        this.abort.abort();
        try {
            this.#controller.close();
        } catch {
            /* Session cancellation may already have canceled the upload */
        }
    }
    message(raw: string | Uint8Array) {
        try {
            if (this.#closed || !terminalInput(raw)) throw new Error();
            const frame = terminalFrame(raw);
            if ((this.#controller.desiredSize ?? 0) < frame.length) throw new Error();
            this.#controller.enqueue(frame);
        } catch {
            this.close();
        }
    }
    async open(
        socket: {
            send(data: string | Uint8Array): unknown;
            close(code?: number): unknown;
            getBufferedAmount(): number;
        },
        response: Response
    ) {
        const closed = () => socket.close(1001);
        this.abort.signal.addEventListener('abort', closed, { once: true });
        try {
            if (this.#closed || !response.body) return;
            for await (const data of terminalFrames(response.body)) {
                if (this.#closed || socket.getBufferedAmount() > 256 * 1024) break;
                socket.send(data);
            }
        } catch {
            /* Revocation, expiry and worker loss end this attachment */
        } finally {
            this.close();
            socket.close(1001);
        }
    }
}
