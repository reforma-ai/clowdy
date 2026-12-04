import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { afterEach, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';

import { openBrowserMux } from './browserMux';

import type { BrowserStreamChannel } from './browserStream';

const servers: WebSocketServer[] = [];
afterEach(async () => {
    for (const server of servers.splice(0)) {
        for (const client of server.clients) client.terminate();
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
});

async function fixture() {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    servers.push(server);
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No test listener');
    const accepted = once(server, 'connection');
    const client = new WebSocket(`ws://127.0.0.1:${address.port}`);
    await once(client, 'open');
    const [wire] = (await accepted) as [WebSocket];
    let clientNonce = '';
    let serverNonce = '';
    let serverKey: Buffer | undefined;
    let clientKey: Buffer | undefined;
    let outgoing = 0n;
    let incoming = 0n;
    let lastWire: Buffer | undefined;
    const marker = Buffer.from('clowdy-browser-mux-v1');
    const peer = {
        send(data: string | Buffer, corrupt = false) {
            if (typeof data === 'string' && !serverKey) {
                const value = JSON.parse(data);
                if (value.type === 'challenge') serverNonce = value.nonce;
                wire.send(data);
                return;
            }
            if (!serverKey) throw new Error('Fixture has no keys');
            const sequence = Buffer.alloc(8);
            sequence.writeBigUInt64BE(outgoing++);
            const cipher = createCipheriv('aes-256-gcm', serverKey, Buffer.concat([Buffer.alloc(4), sequence]));
            cipher.setAAD(Buffer.concat([marker, sequence]));
            const plain = Buffer.concat([Buffer.from([typeof data === 'string' ? 0 : 1]), Buffer.from(data)]);
            lastWire = Buffer.concat([sequence, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
            if (corrupt) lastWire[lastWire.length - 1] ^= 1;
            wire.send(lastWire);
        },
        on(_event: 'message', callback: (data: Buffer, binary: boolean) => void) {
            wire.on('message', (raw, binary) => {
                if (!Buffer.isBuffer(raw)) throw new Error('Unexpected fixture data');
                let data = raw;
                if (clientKey) {
                    const sequence = data.subarray(0, 8);
                    expect(sequence.readBigUInt64BE()).toBe(incoming++);
                    const decipher = createDecipheriv(
                        'aes-256-gcm',
                        clientKey,
                        Buffer.concat([Buffer.alloc(4), sequence])
                    );
                    decipher.setAAD(Buffer.concat([marker, sequence]));
                    decipher.setAuthTag(data.subarray(-16));
                    const plain = Buffer.concat([decipher.update(data.subarray(8, -16)), decipher.final()]);
                    binary = plain[0] === 1;
                    data = plain.subarray(1);
                } else {
                    const value = JSON.parse(data.toString());
                    if (value.type === 'hello') clientNonce = value.nonce;
                    if (value.type === 'auth') {
                        const salt = Buffer.concat([
                            Buffer.from(clientNonce, 'base64url'),
                            Buffer.from(serverNonce, 'base64url'),
                        ]);
                        serverKey = Buffer.from(
                            hkdfSync(
                                'sha256',
                                Buffer.from('synthetic-token'),
                                salt,
                                Buffer.from('clowdy-browser-mux-v1/server'),
                                32
                            )
                        );
                        clientKey = Buffer.from(
                            hkdfSync(
                                'sha256',
                                Buffer.from('synthetic-token'),
                                salt,
                                Buffer.from('clowdy-browser-mux-v1/client'),
                                32
                            )
                        );
                    }
                }
                callback(data, binary);
            });
        },
        replay() {
            if (!lastWire) throw new Error('No record');
            wire.send(lastWire);
        },
    };
    return { client, peer };
}

function hmac(key: string, label: string, clientNonce: string, serverNonce: string) {
    return createHmac('sha256', key).update(`${label}\0${clientNonce}\0${serverNonce}`).digest('base64url');
}

it('authenticates the daemon and multiplexes independent TCP streams', async () => {
    const { client, peer } = await fixture();
    const token = 'synthetic-token';
    const serverNonce = randomBytes(32).toString('base64url');
    let nonce = '';
    const received: number[] = [];
    peer.on('message', (data, binary) => {
        if (binary) {
            if (!Buffer.isBuffer(data)) throw new Error('Invalid fixture');
            const id = data.readUInt32BE(0);
            received.push(id);
            peer.send(data);
            peer.send(JSON.stringify({ type: 'credit', id, bytes: data.length - 4 }));
            return;
        }
        const value = JSON.parse(data.toString());
        if (value.type === 'hello') {
            nonce = value.nonce;
            peer.send(
                JSON.stringify({
                    type: 'challenge',
                    nonce: serverNonce,
                    proof: hmac(token, 'server', nonce, serverNonce),
                })
            );
        } else if (value.type === 'auth') {
            expect(value.proof).toBe(hmac(token, 'client', nonce, serverNonce));
            peer.send(JSON.stringify({ type: 'ready' }));
        } else if (value.type === 'open') peer.send(JSON.stringify({ type: 'opened', id: value.id, credit: 65536 }));
        else if (value.type === 'close') peer.send(JSON.stringify({ type: 'close', id: value.id }));
    });
    const mux = await openBrowserMux(client as unknown as BrowserStreamChannel, token, new AbortController().signal);
    const a = await mux.open('first.test', 80, new AbortController().signal);
    const b = await mux.open('second.test', 443, new AbortController().signal);
    const aData = once(a, 'data');
    const bData = once(b, 'data');
    a.write('one');
    b.write('two');
    expect([(await aData)[0].toString(), (await bData)[0].toString(), received]).toEqual(['one', 'two', [1, 2]]);
    mux.close();
    expect([a.destroyed, b.destroyed]).toEqual([true, true]);
});

it('sends no authentication proof to a daemon with an invalid proof', async () => {
    const { client, peer } = await fixture();
    const messages: string[] = [];
    peer.on('message', data => {
        const message = JSON.parse(data.toString());
        messages.push(message.type);
        if (message.type === 'hello')
            peer.send(JSON.stringify({ type: 'challenge', nonce: 'A'.repeat(43), proof: 'B'.repeat(43) }));
    });
    await expect(
        openBrowserMux(client as unknown as BrowserStreamChannel, 'synthetic-token', new AbortController().signal)
    ).rejects.toThrow();
    expect(messages).toEqual(['hello']);
});

it('closes its channel if called with an already cancelled owner', async () => {
    const { client } = await fixture();
    const closed = once(client, 'close');
    const controller = new AbortController();
    controller.abort();
    await expect(
        openBrowserMux(client as unknown as BrowserStreamChannel, 'synthetic-token', controller.signal)
    ).rejects.toThrow();
    await closed;
    expect(client.readyState).toBe(WebSocket.CLOSED);
});

it('keeps another stream alive when a cancelled open is acknowledged late', async () => {
    const { client, peer } = await fixture();
    const token = 'synthetic-token';
    const serverNonce = randomBytes(32).toString('base64url');
    peer.on('message', (data, binary) => {
        if (binary) return;
        const value = JSON.parse(data.toString());
        if (value.type === 'hello')
            peer.send(
                JSON.stringify({
                    type: 'challenge',
                    nonce: serverNonce,
                    proof: hmac(token, 'server', value.nonce, serverNonce),
                })
            );
        else if (value.type === 'auth') peer.send(JSON.stringify({ type: 'ready' }));
        else if (value.type === 'open' && value.id === 2)
            peer.send(JSON.stringify({ type: 'opened', id: 2, credit: 65536 }));
        else if (value.type === 'close') {
            peer.send(JSON.stringify({ type: 'opened', id: 1, credit: 65536 }));
            peer.send(JSON.stringify({ type: 'close', id: 1 }));
        }
    });
    const mux = await openBrowserMux(client as unknown as BrowserStreamChannel, token, new AbortController().signal);
    const controller = new AbortController();
    const first = mux.open('first.test', 80, controller.signal);
    const second = await mux.open('second.test', 443, new AbortController().signal);
    controller.abort();
    await expect(first).rejects.toThrow();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect([second.destroyed, client.readyState]).toEqual([false, WebSocket.OPEN]);
    mux.close();
});

it('stops sending at the remote credit window until more credit arrives', async () => {
    const { client, peer } = await fixture();
    const token = 'synthetic-token';
    const serverNonce = randomBytes(32).toString('base64url');
    let received = 0;
    let initial!: () => void;
    const windowReceived = new Promise<void>(resolve => {
        initial = resolve;
    });
    peer.on('message', (data, binary) => {
        if (binary) {
            if (!Buffer.isBuffer(data)) throw new Error('Invalid fixture');
            received += data.length - 4;
            if (received === 65536) initial();
            if (received > 65536) peer.send(JSON.stringify({ type: 'credit', id: 1, bytes: data.length - 4 }));
        } else {
            const value = JSON.parse(data.toString());
            if (value.type === 'hello')
                peer.send(
                    JSON.stringify({
                        type: 'challenge',
                        nonce: serverNonce,
                        proof: hmac(token, 'server', value.nonce, serverNonce),
                    })
                );
            else if (value.type === 'auth') peer.send(JSON.stringify({ type: 'ready' }));
            else if (value.type === 'open') peer.send(JSON.stringify({ type: 'opened', id: 1, credit: 65536 }));
        }
    });
    const mux = await openBrowserMux(client as unknown as BrowserStreamChannel, token, new AbortController().signal);
    const stream = await mux.open('remote.test', 80, new AbortController().signal);
    const completed = new Promise<void>((resolve, reject) =>
        stream.write(Buffer.alloc(100000), error => (error ? reject(error) : resolve()))
    );
    await windowReceived;
    expect(received).toBe(65536);
    peer.send(JSON.stringify({ type: 'credit', id: 1, bytes: 65536 }));
    await completed;
    // Wait for the last bytes to reach the remote peer, not just the WebSocket's write callback.
    while (received < 100000) await new Promise(resolve => setTimeout(resolve, 1));
    expect(received).toBe(100000);
    mux.close();
});

it('closes all streams when the daemon sends data for an unknown ID', async () => {
    const { client, peer } = await fixture();
    const token = 'synthetic-token';
    const serverNonce = randomBytes(32).toString('base64url');
    peer.on('message', (data, binary) => {
        if (binary) return;
        const value = JSON.parse(data.toString());
        if (value.type === 'hello')
            peer.send(
                JSON.stringify({
                    type: 'challenge',
                    nonce: serverNonce,
                    proof: hmac(token, 'server', value.nonce, serverNonce),
                })
            );
        else if (value.type === 'auth') peer.send(JSON.stringify({ type: 'ready' }));
        else if (value.type === 'open') peer.send(JSON.stringify({ type: 'opened', id: value.id, credit: 65536 }));
    });
    const mux = await openBrowserMux(client as unknown as BrowserStreamChannel, token, new AbortController().signal);
    const stream = await mux.open('remote.test', 80, new AbortController().signal);
    const closed = new Promise<void>(resolve => stream.once('close', resolve));
    peer.send(Buffer.from([0, 0, 0, 2, 1]));
    await closed;
    expect(stream.destroyed).toBe(true);
    await expect(mux.open('remote.test', 80, new AbortController().signal)).rejects.toThrow();
});

it('acknowledges a remote stream failure without closing another stream', async () => {
    const { client, peer } = await fixture();
    const token = 'synthetic-token';
    const serverNonce = randomBytes(32).toString('base64url');
    let acknowledged!: () => void;
    const ack = new Promise<void>(resolve => {
        acknowledged = resolve;
    });
    peer.on('message', (data, binary) => {
        if (binary) return;
        const value = JSON.parse(data.toString());
        if (value.type === 'hello')
            peer.send(
                JSON.stringify({
                    type: 'challenge',
                    nonce: serverNonce,
                    proof: hmac(token, 'server', value.nonce, serverNonce),
                })
            );
        else if (value.type === 'auth') peer.send(JSON.stringify({ type: 'ready' }));
        else if (value.type === 'open') peer.send(JSON.stringify({ type: 'opened', id: value.id, credit: 65536 }));
        else if (value.type === 'close' && value.id === 1) acknowledged();
    });
    const mux = await openBrowserMux(client as unknown as BrowserStreamChannel, token, new AbortController().signal);
    const first = await mux.open('first.test', 80, new AbortController().signal);
    const second = await mux.open('second.test', 80, new AbortController().signal);
    const closed = new Promise<void>(resolve => first.once('close', resolve));
    peer.send(JSON.stringify({ type: 'close', id: 1 }));
    await Promise.all([closed, ack]);
    expect([first.destroyed, second.destroyed, client.readyState]).toEqual([true, false, WebSocket.OPEN]);
    mux.close();
});

it.each(['replay', 'corrupt'] as const)('revokes streams on an encrypted %s record', async attack => {
    const { client, peer } = await fixture();
    const token = 'synthetic-token';
    const serverNonce = randomBytes(32).toString('base64url');
    peer.on('message', (data, binary) => {
        if (binary) return;
        const value = JSON.parse(data.toString());
        if (value.type === 'hello')
            peer.send(
                JSON.stringify({
                    type: 'challenge',
                    nonce: serverNonce,
                    proof: hmac(token, 'server', value.nonce, serverNonce),
                })
            );
        else if (value.type === 'auth') peer.send(JSON.stringify({ type: 'ready' }));
        else if (value.type === 'open') peer.send(JSON.stringify({ type: 'opened', id: value.id, credit: 65536 }));
    });
    const mux = await openBrowserMux(client as unknown as BrowserStreamChannel, token, new AbortController().signal);
    const stream = await mux.open('remote.test', 80, new AbortController().signal);
    const closed = new Promise<void>(resolve => stream.once('close', resolve));
    if (attack === 'replay') peer.replay();
    else peer.send(JSON.stringify({ type: 'end', id: 1 }), true);
    await closed;
    expect(stream.destroyed).toBe(true);
    await expect(mux.open('remote.test', 80, new AbortController().signal)).rejects.toThrow();
});
