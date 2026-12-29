/**
 * The ephemeral workspace channel between a backend and one enrolled worker (`/v1/workspace-worker/connect`).
 * Control frames are JSON text; payload frames are binary: the 36-character request id, then at most `CHUNK` bytes.
 * Every byte stream is credit-based in both directions: a sender may have at most `requestWindow` unacknowledged bytes,
 * and the receiver returns `{ type: 'credit', id, bytes }` only as its consumer takes data. Nothing here is durable:
 * a dropped socket ends every request on it, and no request is replayed.
 */

export const WINDOW = 256 * 1024;
/**
 * The window of a request that carries a browser. Everything the page loads or shows shares it, so it bounds the
 * browser to this much per round trip between the relay and the machine.
 */
export const BROWSER_WINDOW = 4 * 1024 * 1024;
/** What a chunk of a browser takes of the window at least, so the window bounds the messages in a queue too. */
export const MIN_BROWSER_CHUNK = 4 * 1024;
const chargeOf = (chunk: number, window: number) =>
    window === BROWSER_WINDOW ? Math.max(chunk, MIN_BROWSER_CHUNK) : chunk;
const BROWSER_OPERATIONS: ReadonlySet<string> = new Set(['browser-tunnel', 'hosted-browser-stream']);
/** Both ends work the window out from the operation, so neither announces it. */
export const requestWindow = (operation: string): number =>
    BROWSER_OPERATIONS.has(operation) ? BROWSER_WINDOW : WINDOW;
export const CHUNK = 64 * 1024;
export const ID_LENGTH = 36;
/** Open requests one machine serves at once; per-actor quotas prevent one member from starving another. */
export const MAX_MACHINE_REQUESTS = 128;
export const MAX_ACTOR_REQUESTS = 16;
export const MAX_ACTOR_STREAMS = 12;
/** Open requests of one account over all its machines, well below what the whole tunnel serves at once. */
export const MAX_USER_REQUESTS = 128;
/** Open requests of the whole tunnel. */
export const MAX_TUNNEL_REQUESTS = 512;
/** The largest JSON control frame either side accepts for ordinary control messages. */
export const MAX_CONTROL = 16 * 1024;
/** The largest JSON control frame accepted after handshake for `space-ensure` / `space-ensure-result`. */
export const MAX_ENSURE_CONTROL = 1024 * 1024 + 64 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const isRequestId = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

/** Client request headers a worker forwards to the native daemon; anything else is dropped. */
export const REQUEST_HEADERS = ['if-match', 'if-none-match', 'content-type'] as const;
/** Native response headers a backend returns to the client; anything else (cookies, auth, length) is dropped. */
export const RESPONSE_HEADERS = [
    'content-type',
    'content-disposition',
    'cache-control',
    'x-clowdy-version',
    'x-content-type-options',
    'content-security-policy',
    'x-accel-buffering',
] as const;

export function pickHeaders(source: unknown, names: readonly string[]): Record<string, string> {
    const picked: Record<string, string> = {};
    if (!source || typeof source !== 'object') return picked;
    for (const name of names) {
        const value =
            source instanceof Headers ? source.get(name) : ((source as Record<string, unknown>)[name] ?? null);
        if (typeof value === 'string' && value.length <= 1024 && !/[\r\n]/.test(value)) picked[name] = value;
    }
    return picked;
}

export function encodeChunk(id: string, payload: Uint8Array): Uint8Array<ArrayBuffer> {
    const frame = new Uint8Array(ID_LENGTH + payload.length);
    frame.set(new TextEncoder().encode(id), 0);
    frame.set(payload, ID_LENGTH);
    return frame;
}

export function decodeChunk(frame: Uint8Array): { id: string; payload: Uint8Array } | null {
    if (frame.length <= ID_LENGTH || frame.length > ID_LENGTH + CHUNK) return null;
    const id = new TextDecoder().decode(frame.subarray(0, ID_LENGTH));
    return isRequestId(id) ? { id, payload: frame.slice(ID_LENGTH) } : null;
}

/** The sending side's view of a peer's window: `take` waits until the receiver has granted room. */
export class Credit {
    private waiters: (() => void)[] = [];
    private closed = false;
    private closeListeners = new Set<() => void>();
    private available: number;
    constructor(private readonly window = WINDOW) {
        this.available = window;
    }
    grant(bytes: number): boolean {
        if (!Number.isSafeInteger(bytes) || bytes <= 0 || this.available + bytes > this.window) return false;
        this.available += bytes;
        for (const wake of this.waiters.splice(0)) wake();
        return true;
    }
    /** Waits for room for a chunk of this size. */
    async take(chunk: number): Promise<boolean> {
        const bytes = chargeOf(chunk, this.window);
        while (!this.closed && this.available < bytes) await new Promise<void>(wake => this.waiters.push(wake));
        if (this.closed) return false;
        this.available -= bytes;
        return true;
    }
    onClose(listener: () => void): () => void {
        if (this.closed) listener();
        else this.closeListeners.add(listener);
        return () => this.closeListeners.delete(listener);
    }
    close(): void {
        if (this.closed) return;
        this.closed = true;
        for (const wake of this.waiters.splice(0)) wake();
        for (const listener of this.closeListeners) listener();
        this.closeListeners.clear();
    }
}

/**
 * The receiving side: a byte stream whose consumer's pace becomes credit for the peer. At most `window` bytes are
 * outstanding and the queue holds at most `window` more; a peer that sends past its credit is a protocol violation.
 */
export function creditedStream(grant: (bytes: number) => void, onCancel: () => void, window = WINDOW) {
    let allowed = window;
    let owed = 0;
    let done = false;
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const flush = () => {
        if (owed > 0 && !done && (controller.desiredSize ?? 0) > 0) {
            allowed += owed;
            grant(owed);
            owed = 0;
        }
    };
    const stream = new ReadableStream<Uint8Array>(
        {
            start: c => {
                controller = c;
            },
            pull: flush,
            cancel: () => {
                done = true;
                onCancel();
            },
        },
        new ByteLengthQueuingStrategy({ highWaterMark: window })
    );
    return {
        stream,
        /** False when the peer exceeded its credit. */
        push(chunk: Uint8Array): boolean {
            if (done) return true;
            const charge = chargeOf(chunk.length, window);
            allowed -= charge;
            if (allowed < 0) return false;
            controller.enqueue(chunk);
            owed += charge;
            flush();
            return true;
        },
        end(): void {
            if (done) return;
            done = true;
            controller.close();
        },
        fail(reason: Error): void {
            if (done) return;
            done = true;
            controller.error(reason);
        },
    };
}
export type CreditedStream = ReturnType<typeof creditedStream>;

/** Sends a byte stream as chunk frames, each after the peer granted room. */
export async function pump(
    source: ReadableStream<Uint8Array>,
    credit: Credit,
    send: (frame: Uint8Array<ArrayBuffer>) => boolean,
    id: string,
    limit = Number.POSITIVE_INFINITY
): Promise<'done' | 'stopped' | 'too_large'> {
    const reader = source.getReader();
    let closed = false;
    const removeClose = credit.onClose(() => {
        closed = true;
        void reader.cancel().catch(() => {});
    });
    let total = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) return closed ? 'stopped' : 'done';
            total += value.length;
            if (total > limit) return 'too_large';
            for (let at = 0; at < value.length; at += CHUNK) {
                const part = value.subarray(at, at + CHUNK);
                if (!(await credit.take(part.length)) || !send(encodeChunk(id, part))) return 'stopped';
            }
        }
    } catch {
        return 'stopped';
    } finally {
        removeClose();
        reader.cancel().catch(() => {});
    }
}

/** A whole body as text when it stays within `limit` bytes; past it the source is cancelled. */
export async function readCapped(
    source: ReadableStream<Uint8Array> | null,
    limit: number,
    signal?: AbortSignal
): Promise<{ text: string } | 'too_large' | 'failed'> {
    if (!source) return { text: '' };
    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = source.getReader();
    const abort = () => {
        void reader.cancel().catch(() => {});
    };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (signal?.aborted) return 'failed';
            if (done) break;
            total += value.length;
            if (total > limit) return 'too_large';
            chunks.push(value);
        }
    } catch {
        return 'failed';
    } finally {
        signal?.removeEventListener('abort', abort);
        reader.cancel().catch(() => {});
    }
    return { text: new TextDecoder().decode(Buffer.concat(chunks)) };
}
