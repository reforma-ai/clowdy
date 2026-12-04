import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { Duplex } from 'node:stream';

import type { BrowserStreamChannel } from './browserStream';

const WINDOW = 65536;
const FRAME = 16384;
const MAX_STREAMS = 32;
const MAX_QUEUED = 1024 * 1024;
const NONCE = /^[A-Za-z0-9_-]{43}$/;
const AAD = Buffer.from('clowdy-browser-mux-v1');
const MAX_SEQUENCE = 0xffffffffffffffffn;
const validNonce = (value: unknown): value is string =>
    typeof value === 'string' && NONCE.test(value) && Buffer.from(value, 'base64url').toString('base64url') === value;

interface Entry {
    id: number;
    stream: Duplex;
    opened: boolean;
    peerClosed: boolean;
    closeSent: boolean;
    remoteEnded: boolean;
    sendCredit: number;
    receiveCredit: number;
    pending?: { data: Buffer; offset: number; callback: (error?: Error | null) => void };
    sending: boolean;
    resolve: (stream: Duplex) => void;
    reject: (error: Error) => void;
    settled: boolean;
    signal: AbortSignal;
    abort: () => void;
    timer: ReturnType<typeof setTimeout>;
}

/** Experimental and unwired: the caller must establish a high-entropy daemon secret and verified SSH peer. */
export async function openBrowserMux(
    channel: BrowserStreamChannel,
    token: string,
    signal: AbortSignal
): Promise<{
    open: (host: string, port: number, signal: AbortSignal) => Promise<Duplex>;
    close: () => void;
}> {
    if (!/^[\x21-\x7e]{1,512}$/.test(token) || signal.aborted) {
        channel.close();
        throw new Error('Mux unavailable');
    }
    return new Promise((resolve, reject) => {
        const clientNonce = randomBytes(32).toString('base64url');
        let phase: 'challenge' | 'ready' | 'active' | 'closed' = 'challenge';
        let nextId = 1;
        let settled = false;
        let sendKey: Buffer | undefined;
        let receiveKey: Buffer | undefined;
        let sendSequence = 0n;
        let receiveSequence = 0n;
        const entries = new Map<number, Entry>();
        const queue: { data: string | Uint8Array; size: number; done?: () => void }[] = [];
        let queued = 0;
        let writing = false;
        const handshakeTimer = setTimeout(() => fail(), 10000);
        const mac = (label: string, serverNonce: string) =>
            createHmac('sha256', token).update(`${label}\0${clientNonce}\0${serverNonce}`).digest();
        const fail = () => {
            if (phase === 'closed') return;
            phase = 'closed';
            clearTimeout(handshakeTimer);
            signal.removeEventListener('abort', fail);
            channel.close();
            queue.length = 0;
            queued = 0;
            for (const entry of entries.values()) {
                clearTimeout(entry.timer);
                entry.signal.removeEventListener('abort', entry.abort);
                entry.peerClosed = true;
                if (!entry.settled) {
                    entry.settled = true;
                    entry.reject(new Error('Mux closed'));
                }
                entry.stream.destroy(new Error('Mux closed'));
            }
            entries.clear();
            if (!settled) {
                settled = true;
                reject(new Error('Mux authentication failed'));
            }
        };
        const flush = () => {
            if (writing || phase === 'closed') return;
            const item = queue.shift();
            if (!item) return;
            writing = true;
            try {
                channel.send(item.data, error => {
                    writing = false;
                    queued -= item.size;
                    if (error) return fail();
                    item.done?.();
                    flush();
                });
            } catch {
                fail();
            }
        };
        const send = (data: string | Uint8Array, done?: () => void) => {
            if (phase === 'closed') return;
            const size = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
            if (size > MAX_QUEUED - queued) return fail();
            queued += size;
            queue.push({ data, size, done });
            flush();
        };
        const secureSend = (data: string | Uint8Array, done?: () => void) => {
            if (!sendKey || sendSequence > MAX_SEQUENCE) return fail();
            const sequence = Buffer.alloc(8);
            sequence.writeBigUInt64BE(sendSequence++);
            const iv = Buffer.concat([Buffer.alloc(4), sequence]);
            const plain = Buffer.concat([
                Buffer.from([typeof data === 'string' ? 0 : 1]),
                typeof data === 'string' ? Buffer.from(data) : Buffer.from(data),
            ]);
            const cipher = createCipheriv('aes-256-gcm', sendKey, iv);
            cipher.setAAD(Buffer.concat([AAD, sequence]));
            const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
            send(Buffer.concat([sequence, encrypted, cipher.getAuthTag()]), done);
        };
        const control = (data: object) => {
            const json = JSON.stringify(data);
            if (phase === 'active') secureSend(json);
            else send(json);
        };
        const remove = (entry: Entry) => {
            clearTimeout(entry.timer);
            entry.signal.removeEventListener('abort', entry.abort);
            entries.delete(entry.id);
        };
        const closeEntry = (entry: Entry) => {
            if (entry.peerClosed || entry.closeSent || phase === 'closed') return;
            entry.closeSent = true;
            clearTimeout(entry.timer);
            entry.timer = setTimeout(fail, 10000);
            control({ type: 'close', id: entry.id });
        };
        const grant = (entry: Entry) => {
            if (!entry.opened || entry.remoteEnded || entry.closeSent || entry.peerClosed || entry.stream.destroyed)
                return;
            const available = WINDOW - entry.stream.readableLength - entry.receiveCredit;
            if (available > 0) {
                entry.receiveCredit += available;
                control({ type: 'credit', id: entry.id, bytes: available });
            }
        };
        const pump = (entry: Entry) => {
            const pending = entry.pending;
            if (!pending || entry.sending || entry.sendCredit <= 0 || entry.stream.destroyed || entry.peerClosed)
                return;
            const size = Math.min(FRAME, entry.sendCredit, pending.data.length - pending.offset);
            const frame = Buffer.allocUnsafe(size + 4);
            frame.writeUInt32BE(entry.id);
            pending.data.copy(frame, 4, pending.offset, pending.offset + size);
            entry.sendCredit -= size;
            pending.offset += size;
            entry.sending = true;
            secureSend(frame, () => {
                entry.sending = false;
                if (entry.pending === pending && pending.offset === pending.data.length) {
                    entry.pending = undefined;
                    pending.callback();
                }
                pump(entry);
            });
        };
        const open = (host: string, port: number, requestSignal: AbortSignal): Promise<Duplex> => {
            if (
                phase !== 'active' ||
                requestSignal.aborted ||
                entries.size >= MAX_STREAMS ||
                nextId > 0xffffffff ||
                !host ||
                host.length > 253 ||
                !Number.isInteger(port) ||
                port < 1 ||
                port > 65535
            )
                return Promise.reject(new Error('Mux stream unavailable'));
            return new Promise((resolveStream, rejectStream) => {
                const id = nextId++;
                let entry: Entry;
                const stream = new Duplex({
                    readableHighWaterMark: WINDOW,
                    writableHighWaterMark: WINDOW,
                    allowHalfOpen: true,
                    read: () => queueMicrotask(() => grant(entry)),
                    write(chunk: Buffer, _encoding, callback) {
                        if (!chunk.length) return callback();
                        entry.pending = { data: chunk, offset: 0, callback };
                        pump(entry);
                    },
                    final(callback) {
                        if (!entry.peerClosed && !entry.closeSent) control({ type: 'end', id });
                        callback();
                    },
                    destroy(error, callback) {
                        if (entry.pending) {
                            const pending = entry.pending;
                            entry.pending = undefined;
                            pending.callback(error ?? new Error('Stream closed'));
                        }
                        if (!entry.settled) {
                            entry.settled = true;
                            entry.reject(error ?? new Error('Stream closed'));
                        }
                        closeEntry(entry);
                        callback(error);
                    },
                });
                stream.on('error', () => undefined);
                const abort = () => stream.destroy(new Error('Stream cancelled'));
                entry = {
                    id,
                    stream,
                    opened: false,
                    peerClosed: false,
                    closeSent: false,
                    remoteEnded: false,
                    sendCredit: 0,
                    receiveCredit: 0,
                    sending: false,
                    resolve: resolveStream,
                    reject: rejectStream,
                    settled: false,
                    signal: requestSignal,
                    abort,
                    timer: setTimeout(() => stream.destroy(new Error('Stream open timed out')), 10000),
                };
                entries.set(id, entry);
                requestSignal.addEventListener('abort', abort, { once: true });
                if (requestSignal.aborted) return abort();
                control({ type: 'open', id, host, port });
            });
        };
        channel.on('close', fail);
        channel.on('error', fail);
        channel.on('message', (data, binary) => {
            if (phase === 'closed') return;
            if (phase === 'ready' || phase === 'active') {
                if (!binary || data.length < 25 || data.length > FRAME + 29 || !receiveKey) return fail();
                const sequence = data.subarray(0, 8);
                if (receiveSequence > MAX_SEQUENCE || sequence.readBigUInt64BE() !== receiveSequence) return fail();
                try {
                    const decipher = createDecipheriv(
                        'aes-256-gcm',
                        receiveKey,
                        Buffer.concat([Buffer.alloc(4), sequence])
                    );
                    decipher.setAAD(Buffer.concat([AAD, sequence]));
                    decipher.setAuthTag(data.subarray(-16));
                    const plain = Buffer.concat([decipher.update(data.subarray(8, -16)), decipher.final()]);
                    if (plain.length === 0 || (plain[0] !== 0 && plain[0] !== 1)) return fail();
                    receiveSequence++;
                    binary = plain[0] === 1;
                    data = plain.subarray(1);
                } catch {
                    return fail();
                }
            }
            if (binary) {
                if (phase !== 'active' || data.length <= 4 || data.length > FRAME + 4) return fail();
                const entry = entries.get(data.readUInt32BE(0));
                const body = data.subarray(4);
                if (!entry || !entry.opened || entry.remoteEnded || body.length > entry.receiveCredit) return fail();
                entry.receiveCredit -= body.length;
                if (!entry.closeSent) entry.stream.push(body);
                return;
            }
            if (data.length > 1024) return fail();
            let value: Record<string, unknown>;
            try {
                const parsed: unknown = JSON.parse(data.toString('utf8'));
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fail();
                value = parsed as Record<string, unknown>;
            } catch {
                return fail();
            }
            if (phase === 'challenge') {
                if (
                    value.type !== 'challenge' ||
                    Object.keys(value).length !== 3 ||
                    !validNonce(value.nonce) ||
                    !validNonce(value.proof)
                )
                    return fail();
                const proof = Buffer.from(value.proof, 'base64url');
                if (proof.length !== 32 || !timingSafeEqual(proof, mac('server', value.nonce))) return fail();
                const salt = Buffer.concat([
                    Buffer.from(clientNonce, 'base64url'),
                    Buffer.from(value.nonce, 'base64url'),
                ]);
                sendKey = Buffer.from(
                    hkdfSync('sha256', Buffer.from(token), salt, Buffer.from('clowdy-browser-mux-v1/client'), 32)
                );
                receiveKey = Buffer.from(
                    hkdfSync('sha256', Buffer.from(token), salt, Buffer.from('clowdy-browser-mux-v1/server'), 32)
                );
                phase = 'ready';
                control({ type: 'auth', proof: mac('client', value.nonce).toString('base64url') });
                return;
            }
            if (phase === 'ready') {
                if (value.type !== 'ready' || Object.keys(value).length !== 1) return fail();
                phase = 'active';
                clearTimeout(handshakeTimer);
                settled = true;
                resolve({ open, close: fail });
                return;
            }
            if (phase !== 'active' || !Number.isInteger(value.id) || (value.id as number) < 1) return fail();
            const entry = entries.get(value.id as number);
            if (!entry) return fail();
            if (
                value.type === 'opened' &&
                Object.keys(value).length === 3 &&
                value.credit === WINDOW &&
                !entry.opened
            ) {
                entry.opened = true;
                entry.sendCredit = WINDOW;
                if (!entry.closeSent) {
                    clearTimeout(entry.timer);
                    entry.settled = true;
                    entry.resolve(entry.stream);
                    grant(entry);
                }
            } else if (
                value.type === 'credit' &&
                Object.keys(value).length === 3 &&
                entry.opened &&
                Number.isInteger(value.bytes) &&
                (value.bytes as number) > 0 &&
                (value.bytes as number) <= WINDOW - entry.sendCredit
            ) {
                entry.sendCredit += value.bytes as number;
                pump(entry);
            } else if (value.type === 'end' && Object.keys(value).length === 2 && entry.opened && !entry.remoteEnded) {
                entry.remoteEnded = true;
                if (!entry.closeSent) entry.stream.push(null);
            } else if (value.type === 'close' && Object.keys(value).length === 2) {
                if (!entry.closeSent) control({ type: 'close', id: entry.id });
                entry.peerClosed = true;
                remove(entry);
                if (!entry.opened || !entry.remoteEnded || !entry.stream.writableFinished)
                    entry.stream.destroy(new Error('Remote stream closed'));
            } else fail();
        });
        signal.addEventListener('abort', fail, { once: true });
        if (signal.aborted) fail();
        else control({ type: 'hello', nonce: clientNonce });
    });
}
