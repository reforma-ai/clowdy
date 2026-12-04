import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { connect, isIP, type Socket } from 'node:net';

import { failure, forbidden } from './responses';

import type { Server, ServerWebSocket, WebSocketHandler } from 'bun';

const WINDOW = 65536;
const FRAME = 16384;
const RECORD = FRAME + 4 + 1 + 8 + 16;
const MAX_STREAMS = 32;
const SOCKET_BUFFER = 1048576;
const NONCE = /^[A-Za-z0-9_-]{43}$/;
const CONTEXT = Buffer.from('clowdy-browser-mux-v1');

/** Protocol state is owned by one private SSH channel. */
export interface BrowserMuxData {
    release: () => void;
    expired: () => boolean;
    claim: () => void;
}

function hostValid(value: unknown): value is string {
    if (typeof value !== 'string' || value.length < 1 || value.length > 253) return false;
    return !!isIP(value) || value.split('.').every(label => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label));
}

function validNonce(value: unknown): value is string {
    return (
        typeof value === 'string' &&
        NONCE.test(value) &&
        Buffer.from(value, 'base64url').toString('base64url') === value
    );
}

function proof(token: string, role: string, client: string, server: string): string {
    return createHmac('sha256', token).update(`${role}\0${client}\0${server}`).digest('base64url');
}

function equalProof(given: unknown, expected: string): boolean {
    if (!validNonce(given)) return false;
    return timingSafeEqual(Buffer.from(given, 'base64url'), Buffer.from(expected, 'base64url'));
}

interface Capability {
    secret: string;
    generation: number;
    expiresAt: number;
    redeemed: boolean;
    redeemedBy?: Owner;
    signal: AbortSignal;
    abort: () => void;
    timer?: ReturnType<typeof setTimeout>;
}

/**
 * One authenticated owner scope per registry, with one generation active at a time. A shared
 * daemon must route each independently authenticated owner to its own registry: issuing here
 * revokes every existing owner. The issuer must establish a private, verified SSH channel.
 */
export function browserMux() {
    const sockets = new Map<ServerWebSocket<BrowserMuxData>, Owner>();
    let reserved = 0;
    let current: Capability | undefined;
    let lastGeneration = -1;
    const revoke = (capability: Capability) => {
        if (current !== capability) return;
        current = undefined;
        clearTimeout(capability.timer);
        capability.signal.removeEventListener('abort', capability.abort);
        for (const owner of sockets.values()) owner.fail();
    };
    const issue = (options: { generation: number; signal: AbortSignal; ttlMs?: number }) => {
        const { generation, signal, ttlMs = 30000 } = options;
        if (
            !Number.isSafeInteger(generation) ||
            generation <= lastGeneration ||
            signal.aborted ||
            !Number.isSafeInteger(ttlMs) ||
            ttlMs < 1 ||
            ttlMs > 30000
        )
            throw new Error('Invalid browser capability');
        if (current) revoke(current);
        lastGeneration = generation;
        const capability: Capability = {
            secret: randomBytes(32).toString('base64url'),
            generation,
            expiresAt: Date.now() + ttlMs,
            redeemed: false,
            signal,
            abort: () => revoke(capability),
        };
        current = capability;
        capability.timer = setTimeout(() => {
            if (!capability.redeemed) revoke(capability);
        }, ttlMs);
        capability.timer.unref();
        signal.addEventListener('abort', capability.abort, { once: true });
        if (signal.aborted) revoke(capability);
        return { capability: capability.secret, generation, revoke: () => revoke(capability) };
    };
    function open(request: Request, server: Server<BrowserMuxData>, direct: boolean) {
        if (direct !== false || request.headers.has('origin')) return forbidden('Browser multiplexing requires SSH');
        if (request.method !== 'GET' || request.headers.get('upgrade')?.toLowerCase() !== 'websocket')
            return failure('invalid', 'This route is a WebSocket');
        if (reserved >= MAX_STREAMS) return failure('unavailable', 'Too many browser channels');
        reserved++;
        let released = false;
        let expired = false;
        const timer = setTimeout(() => {
            expired = true;
            release();
        }, 5000);
        function release() {
            if (released) return;
            released = true;
            clearTimeout(timer);
            reserved--;
        }
        try {
            if (
                server.upgrade(request, { data: { release, expired: () => expired, claim: () => clearTimeout(timer) } })
            )
                return;
        } catch (error) {
            release();
            throw error;
        }
        release();
        return failure('internal', 'The connection could not be upgraded');
    }
    const handler: WebSocketHandler<BrowserMuxData> = {
        maxPayloadLength: RECORD,
        backpressureLimit: SOCKET_BUFFER,
        closeOnBackpressureLimit: true,
        idleTimeout: 120,
        sendPings: true,
        open(ws) {
            if (ws.data.expired()) return ws.close(1008, 'Expired');
            ws.data.claim();
            const capability = current;
            if (!capability || capability.redeemed || capability.signal.aborted || Date.now() >= capability.expiresAt)
                return ws.close(1008, 'Channel unavailable');
            const owner = new Owner(
                ws,
                capability.secret,
                () => {
                    if (
                        current !== capability ||
                        capability.redeemed ||
                        capability.signal.aborted ||
                        Date.now() >= capability.expiresAt
                    )
                        return false;
                    capability.redeemed = true;
                    capability.redeemedBy = owner;
                    clearTimeout(capability.timer);
                    return true;
                },
                () => {
                    if (capability.redeemedBy === owner) revoke(capability);
                }
            );
            sockets.set(ws, owner);
        },
        message(ws, message) {
            sockets.get(ws)?.message(message);
        },
        drain(ws) {
            sockets.get(ws)?.drain();
        },
        close(ws) {
            sockets.get(ws)?.close();
            sockets.delete(ws);
            ws.data.release();
        },
    };
    return { open, handler, issue };
}

class Owner {
    #phase: 'hello' | 'auth' | 'ready' = 'hello';
    #client = '';
    #server = '';
    #lastId = 0;
    #incomingKey?: Buffer;
    #outgoingKey?: Buffer;
    #incomingSequence = 0n;
    #outgoingSequence = 0n;
    #closed = false;
    #streams = new Map<number, Stream>();
    #timer: ReturnType<typeof setTimeout>;

    constructor(
        readonly ws: ServerWebSocket<BrowserMuxData>,
        readonly token: string,
        readonly redeem: () => boolean,
        readonly onClose: () => void
    ) {
        this.#timer = setTimeout(() => this.fail(), 5000);
    }

    message(message: string | Buffer) {
        if (this.#closed) return;
        if (this.#phase === 'ready') {
            if (typeof message === 'string' || message.length < 25 || message.length > RECORD) return this.fail();
            const sequence = message.readBigUInt64BE(0);
            if (sequence !== this.#incomingSequence) return this.fail();
            try {
                const counter = message.subarray(0, 8);
                const nonce = Buffer.concat([Buffer.alloc(4), counter]);
                const decipher = createDecipheriv('aes-256-gcm', this.#incomingKey!, nonce);
                decipher.setAAD(Buffer.concat([CONTEXT, counter]));
                decipher.setAuthTag(message.subarray(message.length - 16));
                const plain = Buffer.concat([decipher.update(message.subarray(8, -16)), decipher.final()]);
                this.#incomingSequence++;
                if (plain.length < 1 || (plain[0] !== 0 && plain[0] !== 1)) return this.fail();
                message = plain[0] === 0 ? plain.subarray(1).toString('utf8') : plain.subarray(1);
            } catch {
                return this.fail();
            }
        }
        if (typeof message !== 'string') {
            if (this.#phase !== 'ready' || message.length <= 4 || message.length > FRAME + 4) return this.fail();
            const stream = this.#streams.get(message.readUInt32BE(0));
            if (!stream) return this.fail();
            return stream.input(message.subarray(4));
        }
        if (Buffer.byteLength(message) > 1024) return this.fail();
        let value: unknown;
        try {
            value = JSON.parse(message);
        } catch {
            return this.fail();
        }
        if (!value || typeof value !== 'object' || Array.isArray(value)) return this.fail();
        const data = value as Record<string, unknown>;
        const keys = Object.keys(data).length;
        if (this.#phase === 'hello' && data.type === 'hello' && keys === 2 && validNonce(data.nonce)) {
            this.#client = data.nonce;
            this.#server = randomBytes(32).toString('base64url');
            this.#phase = 'auth';
            return this.send({
                type: 'challenge',
                nonce: this.#server,
                proof: proof(this.token, 'server', this.#client, this.#server),
            });
        }
        if (
            this.#phase === 'auth' &&
            data.type === 'auth' &&
            keys === 2 &&
            equalProof(data.proof, proof(this.token, 'client', this.#client, this.#server))
        ) {
            if (!this.redeem()) return this.fail();
            const salt = Buffer.concat([
                Buffer.from(this.#client, 'base64url'),
                Buffer.from(this.#server, 'base64url'),
            ]);
            this.#incomingKey = Buffer.from(hkdfSync('sha256', Buffer.from(this.token), salt, `${CONTEXT}/client`, 32));
            this.#outgoingKey = Buffer.from(hkdfSync('sha256', Buffer.from(this.token), salt, `${CONTEXT}/server`, 32));
            this.#phase = 'ready';
            clearTimeout(this.#timer);
            return this.send({ type: 'ready' });
        }
        if (
            this.#phase !== 'ready' ||
            !Number.isInteger(data.id) ||
            (data.id as number) < 1 ||
            (data.id as number) > 0xffffffff
        )
            return this.fail();
        const id = data.id as number;
        if (
            data.type === 'open' &&
            keys === 4 &&
            id > this.#lastId &&
            hostValid(data.host) &&
            Number.isInteger(data.port) &&
            (data.port as number) > 0 &&
            (data.port as number) <= 65535 &&
            this.#streams.size < MAX_STREAMS
        ) {
            this.#lastId = id;
            const stream = new Stream(this, id, data.host, data.port as number);
            this.#streams.set(id, stream);
            return;
        }
        const stream = this.#streams.get(id);
        if (!stream) return this.fail();
        if (data.type === 'credit' && keys === 3 && Number.isInteger(data.bytes))
            return stream.credit(data.bytes as number);
        if (data.type === 'end' && keys === 2) return stream.end();
        if (data.type === 'close' && keys === 2) return stream.cancel();
        this.fail();
    }
    send(value: object) {
        this.write(JSON.stringify(value));
    }
    write(value: string | Buffer) {
        if (this.#closed) return;
        if (this.#phase === 'ready') {
            if (this.#outgoingSequence > 0xffffffffffffffffn) return this.fail();
            const counter = Buffer.alloc(8);
            counter.writeBigUInt64BE(this.#outgoingSequence++);
            const nonce = Buffer.concat([Buffer.alloc(4), counter]);
            const cipher = createCipheriv('aes-256-gcm', this.#outgoingKey!, nonce);
            cipher.setAAD(Buffer.concat([CONTEXT, counter]));
            const plain = Buffer.concat([Buffer.from([typeof value === 'string' ? 0 : 1]), Buffer.from(value)]);
            value = Buffer.concat([counter, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
        }
        if (this.ws.getBufferedAmount() >= SOCKET_BUFFER || this.ws.send(value) === 0) this.fail();
    }
    drain() {
        for (const stream of this.#streams.values()) stream.pump();
    }
    remove(id: number) {
        this.#streams.delete(id);
    }
    fail() {
        if (!this.#closed) {
            this.close();
            this.ws.close(1008, 'Channel closed');
        }
    }
    close() {
        if (this.#closed) return;
        this.#closed = true;
        clearTimeout(this.#timer);
        this.#incomingKey?.fill(0);
        this.#outgoingKey?.fill(0);
        for (const stream of this.#streams.values()) stream.destroy();
        this.#streams.clear();
        this.onClose();
    }
}

class Stream {
    #socket: Socket;
    #connected = false;
    #ended = false;
    #closed = false;
    #closing = false;
    #sendCredit = 0;
    #receiveCredit = WINDOW;
    #timer: ReturnType<typeof setTimeout>;

    constructor(
        readonly owner: Owner,
        readonly id: number,
        host: string,
        port: number
    ) {
        this.#socket = connect({ host, port, allowHalfOpen: true });
        this.#timer = setTimeout(() => this.closeFromRemote(), 10000);
        this.#socket.setTimeout(120000, () => this.closeFromRemote());
        this.#socket.on('connect', () => {
            if (this.#closed) return;
            clearTimeout(this.#timer);
            this.#connected = true;
            owner.send({ type: 'opened', id, credit: WINDOW });
        });
        this.#socket.on('readable', () => this.pump());
        this.#socket.on('end', () => {
            if (!this.#closed && !this.#closing) owner.send({ type: 'end', id });
        });
        this.#socket.on('error', () => this.closeFromRemote());
        this.#socket.on('close', () => {
            if (!this.#closed) this.closeFromRemote();
        });
    }
    input(data: Buffer) {
        if (!this.#connected || this.#ended || data.length > this.#receiveCredit) return this.owner.fail();
        this.#receiveCredit -= data.length;
        if (this.#closing) return;
        this.#socket.write(data, error => {
            if (this.#closed || this.#closing) return;
            if (error) return this.closeFromRemote();
            this.#receiveCredit += data.length;
            this.owner.send({ type: 'credit', id: this.id, bytes: data.length });
        });
    }
    credit(bytes: number) {
        if (!this.#connected || bytes < 1 || bytes > WINDOW - this.#sendCredit) return this.owner.fail();
        this.#sendCredit += bytes;
        if (!this.#closing) this.pump();
    }
    end() {
        if (!this.#connected || this.#ended) return this.owner.fail();
        this.#ended = true;
        if (!this.#closing) this.#socket.end();
    }
    pump() {
        while (
            !this.#closed &&
            !this.#closing &&
            this.#connected &&
            this.#sendCredit > 0 &&
            this.owner.ws.getBufferedAmount() < SOCKET_BUFFER
        ) {
            const data: Buffer | null = this.#socket.read(
                Math.min(this.#sendCredit, FRAME, this.#socket.readableLength)
            );
            if (!data) break;
            this.#sendCredit -= data.length;
            const frame = Buffer.allocUnsafe(data.length + 4);
            frame.writeUInt32BE(this.id, 0);
            data.copy(frame, 4);
            this.owner.write(frame);
        }
    }
    cancel() {
        if (this.#closed) return;
        const acknowledge = !this.#closing;
        this.destroy();
        this.owner.remove(this.id);
        if (acknowledge) this.owner.send({ type: 'close', id: this.id });
    }
    private closeFromRemote() {
        if (this.#closed || this.#closing) return;
        this.#closing = true;
        clearTimeout(this.#timer);
        this.#socket.destroy();
        this.#timer = setTimeout(() => this.owner.fail(), 10000);
        this.owner.send({ type: 'close', id: this.id });
    }
    destroy() {
        if (!this.#closed) {
            this.#closed = true;
            clearTimeout(this.#timer);
            this.#socket.destroy();
        }
    }
}
