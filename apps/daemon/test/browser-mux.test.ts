import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';

import { browserMux } from '../src/http/browserMux';
import { waitFor } from './helpers';

let token: string;
let mux: ReturnType<typeof browserMux>;
let lifetime: AbortController;
let server: ReturnType<typeof Bun.serve>;
let remote: Server;
let accepted: Socket[] = [];
let targetPort: number;
let clients: WebSocket[] = [];

beforeEach(async () => {
    mux = browserMux();
    lifetime = new AbortController();
    token = mux.issue({ generation: 1, signal: lifetime.signal }).capability;
    server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: (request, server) => mux.open(request, server, false),
        websocket: mux.handler,
    });
    remote = createServer(socket => {
        accepted.push(socket);
        socket.on('data', data => socket.write(data));
    });
    await new Promise<void>(resolve => remote.listen(0, '127.0.0.1', resolve));
    targetPort = (remote.address() as { port: number }).port;
});
afterEach(async () => {
    for (const socket of clients) socket.close();
    clients = [];
    for (const socket of accepted) socket.destroy();
    accepted = [];
    await new Promise<void>(resolve => remote.close(() => resolve()));
    server.stop(true);
});

async function client() {
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/`);
    socket.binaryType = 'arraybuffer';
    clients.push(socket);
    const messages: Array<string | ArrayBuffer> = [];
    socket.onmessage = event => messages.push(event.data as string | ArrayBuffer);
    await new Promise<void>((resolve, reject) => {
        socket.onopen = () => resolve();
        socket.onerror = () => reject(new Error('upgrade failed'));
    });
    return { socket, messages };
}
function mac(role: string, client: string, server: string) {
    return createHmac('sha256', token).update(`${role}\0${client}\0${server}`).digest('base64url');
}
async function ready() {
    const result = await client();
    const nonce = randomBytes(32).toString('base64url');
    result.socket.send(JSON.stringify({ type: 'hello', nonce }));
    await waitFor(() => result.messages.length > 0, 'challenge');
    const challenge = JSON.parse(result.messages.shift() as string);
    expect(challenge.proof).toBe(mac('server', nonce, challenge.nonce));
    const salt = Buffer.concat([Buffer.from(nonce, 'base64url'), Buffer.from(challenge.nonce, 'base64url')]);
    const incoming = Buffer.from(hkdfSync('sha256', token, salt, 'clowdy-browser-mux-v1/server', 32));
    const outgoing = Buffer.from(hkdfSync('sha256', token, salt, 'clowdy-browser-mux-v1/client', 32));
    const context = Buffer.from('clowdy-browser-mux-v1');
    let outputSequence = 0n;
    let inputSequence = 0n;
    let lastRecord: Buffer | undefined;
    result.socket.onmessage = event => {
        const record = Buffer.from(event.data as ArrayBuffer);
        const counter = record.subarray(0, 8);
        expect(counter.readBigUInt64BE()).toBe(inputSequence++);
        const decipher = createDecipheriv('aes-256-gcm', incoming, Buffer.concat([Buffer.alloc(4), counter]));
        decipher.setAAD(Buffer.concat([context, counter]));
        decipher.setAuthTag(record.subarray(-16));
        const plain = Buffer.concat([decipher.update(record.subarray(8, -16)), decipher.final()]);
        if (plain[0] === 0) result.messages.push(plain.subarray(1).toString());
        else result.messages.push(Uint8Array.from(plain.subarray(1)).buffer);
    };
    result.socket.send(JSON.stringify({ type: 'auth', proof: mac('client', nonce, challenge.nonce) }));
    await waitFor(() => result.messages.length > 0, 'ready');
    expect(JSON.parse(result.messages.shift() as string)).toEqual({ type: 'ready' });
    const socket = {
        send(value: string | Buffer) {
            const counter = Buffer.alloc(8);
            counter.writeBigUInt64BE(outputSequence++);
            const cipher = createCipheriv('aes-256-gcm', outgoing, Buffer.concat([Buffer.alloc(4), counter]));
            cipher.setAAD(Buffer.concat([context, counter]));
            const plain = Buffer.concat([Buffer.from([typeof value === 'string' ? 0 : 1]), Buffer.from(value)]);
            lastRecord = Buffer.concat([counter, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
            result.socket.send(Uint8Array.from(lastRecord));
        },
        get lastRecord() {
            return lastRecord;
        },
        close() {
            result.socket.close();
        },
        set onclose(listener: ((event: CloseEvent) => void) | null) {
            result.socket.onclose = listener;
        },
    };
    return { socket, messages: result.messages, raw: result.socket };
}

test('refuses direct and browser-origin upgrades', async () => {
    const mux = browserMux();
    const url = `http://127.0.0.1:${server.port}/`;
    expect((await fetch(url, { headers: { origin: 'http://example.test' } })).status).toBe(403);
    expect(mux.open(new Request(url), {} as never, true)?.status).toBe(403);
});

test('rejects replayed authenticated records and closes active streams', async () => {
    const { socket, messages, raw } = await ready();
    socket.send(JSON.stringify({ type: 'open', id: 1, host: '127.0.0.1', port: targetPort }));
    await waitFor(() => messages.length > 0, 'stream opened');
    const closed = new Promise<number>(resolve => {
        socket.onclose = event => resolve(event.code);
    });
    raw.send(Uint8Array.from(socket.lastRecord!));
    expect(await closed).toBe(1008);
    await waitFor(() => accepted[0]?.destroyed === true, 'remote socket revoked');
});

test('rejects a modified authenticated record after opening a stream', async () => {
    const { socket, messages, raw } = await ready();
    socket.send(JSON.stringify({ type: 'open', id: 1, host: '127.0.0.1', port: targetPort }));
    await waitFor(() => messages.length > 0, 'stream opened');
    const closed = new Promise<number>(resolve => {
        socket.onclose = event => resolve(event.code);
    });
    const forged = Buffer.from(socket.lastRecord!);
    forged.writeBigUInt64BE(1n);
    raw.send(forged);
    expect(await closed).toBe(1008);
    expect(accepted.length).toBe(1);
});

test('opens independent streams after mutual authentication and closes both on disconnect', async () => {
    const { socket, messages } = await ready();
    socket.send(JSON.stringify({ type: 'open', id: 1, host: '127.0.0.1', port: targetPort }));
    socket.send(JSON.stringify({ type: 'open', id: 2, host: 'localhost', port: targetPort }));
    await waitFor(() => messages.length === 2, 'both streams open');
    expect(messages.map(x => JSON.parse(x as string)).sort((a, b) => a.id - b.id)).toEqual([
        { type: 'opened', id: 1, credit: 65536 },
        { type: 'opened', id: 2, credit: 65536 },
    ]);
    socket.send(JSON.stringify({ type: 'credit', id: 2, bytes: 64 }));
    const frame = Buffer.alloc(10);
    frame.writeUInt32BE(2, 0);
    frame.write('marker', 4);
    socket.send(frame);
    await waitFor(() => messages.some(x => x instanceof ArrayBuffer), 'remote response');
    const response = Buffer.from(messages.find(x => x instanceof ArrayBuffer) as ArrayBuffer);
    expect([response.readUInt32BE(0), response.subarray(4).toString()]).toEqual([2, 'marker']);
    const closed = accepted.map(item => new Promise<void>(resolve => item.once('close', () => resolve())));
    socket.close();
    await Promise.all(closed);
});

test('rejects a wrong proof before making any TCP connection', async () => {
    const { socket, messages } = await client();
    socket.send(JSON.stringify({ type: 'hello', nonce: randomBytes(32).toString('base64url') }));
    await waitFor(() => messages.length > 0, 'challenge');
    const closed = new Promise<number>(resolve => {
        socket.onclose = event => resolve(event.code);
    });
    socket.send(JSON.stringify({ type: 'auth', proof: randomBytes(32).toString('base64url') }));
    expect(await closed).toBe(1008);
    expect(accepted.length).toBe(0);
    const legitimate = await ready();
    legitimate.socket.close();
});

test('redeems only one of two concurrently authenticated owners', async () => {
    const first = await client();
    const second = await client();
    const a = randomBytes(32).toString('base64url');
    const b = randomBytes(32).toString('base64url');
    first.socket.send(JSON.stringify({ type: 'hello', nonce: a }));
    second.socket.send(JSON.stringify({ type: 'hello', nonce: b }));
    await waitFor(() => first.messages.length === 1 && second.messages.length === 1, 'both challenges');
    const challengeA = JSON.parse(first.messages.shift() as string);
    const challengeB = JSON.parse(second.messages.shift() as string);
    const secondClosed = new Promise<number>(resolve => {
        second.socket.onclose = event => resolve(event.code);
    });
    first.socket.send(JSON.stringify({ type: 'auth', proof: mac('client', a, challengeA.nonce) }));
    second.socket.send(JSON.stringify({ type: 'auth', proof: mac('client', b, challengeB.nonce) }));
    await waitFor(() => first.messages.length === 1, 'first owner ready');
    expect(await secondClosed).toBe(1008);
    expect(first.socket.readyState).toBe(WebSocket.OPEN);
    first.socket.close();
});

test('does not permit reuse after owner disconnect', async () => {
    const owner = await ready();
    const closed = new Promise<void>(resolve => {
        owner.socket.onclose = () => resolve();
    });
    owner.socket.close();
    await closed;
    const stale = await client();
    const rejected = new Promise<number>(resolve => {
        stale.socket.onclose = event => resolve(event.code);
    });
    expect(await rejected).toBe(1008);
});

test('revocation immediately closes active owner and rejects stale generation', async () => {
    const owner = await ready();
    const closed = new Promise<number>(resolve => {
        owner.socket.onclose = event => resolve(event.code);
    });
    lifetime.abort();
    expect(await closed).toBe(1008);
    expect(() => mux.issue({ generation: 1, signal: new AbortController().signal })).toThrow();
});

test('expired capability cannot authenticate', async () => {
    token = mux.issue({ generation: 2, signal: new AbortController().signal, ttlMs: 1 }).capability;
    await new Promise(resolve => setTimeout(resolve, 5));
    const stale = await client();
    const closed = new Promise<number>(resolve => {
        stale.socket.onclose = event => resolve(event.code);
    });
    expect(await closed).toBe(1008);
});

test('expiry during a challenge closes the owner before it can redeem', async () => {
    token = mux.issue({ generation: 2, signal: new AbortController().signal, ttlMs: 100 }).capability;
    const { socket, messages } = await client();
    const closed = new Promise<number>(resolve => {
        socket.onclose = event => resolve(event.code);
    });
    const nonce = randomBytes(32).toString('base64url');
    socket.send(JSON.stringify({ type: 'hello', nonce }));
    await waitFor(() => messages.length === 1, 'challenge before expiry');
    expect(await closed).toBe(1008);
    expect(accepted).toHaveLength(0);
});

test('replacing the generation revokes an active owner', async () => {
    const owner = await ready();
    const closed = new Promise<number>(resolve => {
        owner.socket.onclose = event => resolve(event.code);
    });
    const previous = token;
    token = mux.issue({ generation: 2, signal: new AbortController().signal }).capability;
    expect(await closed).toBe(1008);
    expect(token).not.toBe(previous);
    const stale = await client();
    const nonce = randomBytes(32).toString('base64url');
    stale.socket.send(JSON.stringify({ type: 'hello', nonce }));
    await waitFor(() => stale.messages.length === 1, 'new generation challenge');
    const challenge = JSON.parse(stale.messages.shift() as string);
    const staleClosed = new Promise<number>(resolve => {
        stale.socket.onclose = event => resolve(event.code);
    });
    const staleProof = createHmac('sha256', previous)
        .update(`client\0${nonce}\0${challenge.nonce}`)
        .digest('base64url');
    stale.socket.send(JSON.stringify({ type: 'auth', proof: staleProof }));
    expect(await staleClosed).toBe(1008);
    const next = await ready();
    next.socket.close();
});

test('rejects a captured client proof on a new channel', async () => {
    const nonce = randomBytes(32).toString('base64url');
    const first = await client();
    first.socket.send(JSON.stringify({ type: 'hello', nonce }));
    await waitFor(() => first.messages.length > 0, 'first challenge');
    const firstChallenge = JSON.parse(first.messages.shift() as string);
    const captured = mac('client', nonce, firstChallenge.nonce);
    const second = await client();
    second.socket.send(JSON.stringify({ type: 'hello', nonce }));
    await waitFor(() => second.messages.length > 0, 'second challenge');
    const secondChallenge = JSON.parse(second.messages.shift() as string);
    expect(secondChallenge.nonce).not.toBe(firstChallenge.nonce);
    const closed = new Promise<number>(resolve => {
        second.socket.onclose = event => resolve(event.code);
    });
    second.socket.send(JSON.stringify({ type: 'auth', proof: captured }));
    expect(await closed).toBe(1008);
    expect(accepted.length).toBe(0);
});

test('rejects TCP data before authentication', async () => {
    const { socket } = await client();
    const closed = new Promise<number>(resolve => {
        socket.onclose = event => resolve(event.code);
    });
    socket.send(new Uint8Array([0, 0, 0, 1, 42]));
    expect(await closed).toBe(1008);
    expect(accepted.length).toBe(0);
});

test('rejects excessive stream credit and revokes the owner', async () => {
    const { socket, messages } = await ready();
    socket.send(JSON.stringify({ type: 'open', id: 1, host: '127.0.0.1', port: targetPort }));
    await waitFor(() => messages.length > 0, 'stream opened');
    const closed = new Promise<number>(resolve => {
        socket.onclose = event => resolve(event.code);
    });
    socket.send(JSON.stringify({ type: 'credit', id: 1, bytes: 65537 }));
    expect(await closed).toBe(1008);
    await waitFor(() => accepted[0]?.destroyed === true, 'remote socket revoked');
});

test('rejects a reused stream identifier after cancellation', async () => {
    const { socket, messages } = await ready();
    socket.send(JSON.stringify({ type: 'open', id: 1, host: '127.0.0.1', port: targetPort }));
    await waitFor(() => messages.length > 0, 'stream opened');
    messages.length = 0;
    socket.send(JSON.stringify({ type: 'close', id: 1 }));
    await waitFor(() => messages.length > 0, 'stream closed');
    const closed = new Promise<number>(resolve => {
        socket.onclose = event => resolve(event.code);
    });
    socket.send(JSON.stringify({ type: 'open', id: 1, host: '127.0.0.1', port: targetPort }));
    expect(await closed).toBe(1008);
});

test('drains in-flight frames after remote close until acknowledgement without losing another stream', async () => {
    const { socket, messages } = await ready();
    socket.send(JSON.stringify({ type: 'open', id: 1, host: '127.0.0.1', port: targetPort }));
    await waitFor(() => messages.length === 1, 'first stream');
    socket.send(JSON.stringify({ type: 'open', id: 2, host: '127.0.0.1', port: targetPort }));
    await waitFor(() => messages.length === 2, 'second stream');
    accepted[0].resetAndDestroy();
    await waitFor(() => messages.some(x => typeof x === 'string' && JSON.parse(x).type === 'close'), 'remote close');
    socket.send(JSON.stringify({ type: 'credit', id: 1, bytes: 64 }));
    const late = Buffer.alloc(5);
    late.writeUInt32BE(1);
    late[4] = 7;
    socket.send(late);
    socket.send(JSON.stringify({ type: 'end', id: 1 }));
    socket.send(JSON.stringify({ type: 'close', id: 1 }));
    socket.send(JSON.stringify({ type: 'credit', id: 2, bytes: 64 }));
    const marker = Buffer.alloc(10);
    marker.writeUInt32BE(2);
    marker.write('marker', 4);
    socket.send(marker);
    await waitFor(() => messages.some(x => x instanceof ArrayBuffer), 'remaining stream response');
    const reply = Buffer.from(messages.find(x => x instanceof ArrayBuffer) as ArrayBuffer);
    expect([reply.readUInt32BE(), reply.subarray(4).toString()]).toEqual([2, 'marker']);
});
