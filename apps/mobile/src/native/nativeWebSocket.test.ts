// @vitest-environment node
import { terminalTokenProtocol } from '@clowdy/protocol';
import { describe, expect, it, vi } from 'vitest';

import { bytesToBase64 } from './base64';
import { createNativeWebSocket } from './nativeWebSocket';

import type { ClowdyNativePlugin, NativeEvents } from './clowdyNative';

function nativeBoundary() {
    const listeners = new Map<string, (event: never) => void>();
    const plugin = {
        wsConnect: vi.fn(async (_options: Parameters<ClowdyNativePlugin['wsConnect']>[0]) => undefined),
        wsSend: vi.fn(async (_options: Parameters<ClowdyNativePlugin['wsSend']>[0]) => ({ bufferedAmount: 0 })),
        wsClose: vi.fn(async (_options: Parameters<ClowdyNativePlugin['wsClose']>[0]) => undefined),
        addListener: vi.fn(async (name: string, listener: (event: never) => void) => {
            listeners.set(name, listener);
            return {
                remove: async () => {
                    listeners.delete(name);
                },
            };
        }),
    };
    return {
        plugin,
        WebSocket: createNativeWebSocket(plugin as unknown as ClowdyNativePlugin),
        emit<K extends keyof NativeEvents>(name: K, event: Omit<NativeEvents[K], 'socketId'>) {
            const socketId = plugin.wsConnect.mock.calls[0]?.[0].socketId;
            listeners.get(name)?.({ ...event, socketId } as never);
        },
        async connected() {
            await vi.waitFor(() => expect(plugin.wsConnect).toHaveBeenCalled());
        },
    };
}

describe('explicit native WebSocket', () => {
    it('moves bearer credentials into headers and exposes the negotiated application protocol', async () => {
        const boundary = nativeBoundary();
        const socket = new boundary.WebSocket('wss://server.test/v1/terminal', [
            'clowdy.terminal.v1',
            terminalTokenProtocol('secret'),
        ]);
        const opened = vi.fn();
        socket.onopen = opened;
        await boundary.connected();
        expect(boundary.plugin.wsConnect.mock.calls[0]?.[0]).toEqual({
            socketId: expect.any(String),
            url: 'wss://server.test/v1/terminal',
            headers: { Authorization: 'Bearer secret', 'x-clowdy-backend-protocol': '1' },
            protocols: ['clowdy.terminal.v1'],
        });
        boundary.emit('wsOpen', { protocol: 'clowdy.terminal.v1' });
        expect({ state: socket.readyState, protocol: socket.protocol, openEvents: opened.mock.calls.length }).toEqual({
            state: socket.OPEN,
            protocol: 'clowdy.terminal.v1',
            openEvents: 1,
        });
        socket.close();
    });

    it('preserves early text and binary frame ordering and both event APIs', async () => {
        const boundary = nativeBoundary();
        const socket = new boundary.WebSocket('wss://server.test/v1/socket');
        socket.binaryType = 'arraybuffer';
        const messages: unknown[] = [];
        const listenerMessages: unknown[] = [];
        socket.onmessage = event => messages.push(event.data);
        const listener = (event: MessageEvent) => listenerMessages.push(event.data);
        socket.addEventListener('message', listener);
        await boundary.connected();
        boundary.emit('wsMessage', { data: 'early', isBinary: false });
        boundary.emit('wsOpen', { protocol: '' });
        boundary.emit('wsMessage', { data: 'AP+A', isBinary: true });
        socket.removeEventListener('message', listener);
        boundary.emit('wsMessage', { data: 'last', isBinary: false });
        expect(messages).toEqual(['early', new Uint8Array([0, 255, 128]).buffer, 'last']);
        expect(listenerMessages).toEqual(['early', new Uint8Array([0, 255, 128]).buffer]);
        socket.close();
    });

    it('delivers binary frames as Blob by default', async () => {
        const boundary = nativeBoundary();
        const socket = new boundary.WebSocket('wss://server.test/v1/socket');
        let data: Blob | undefined;
        socket.onmessage = event => {
            data = event.data;
        };
        await boundary.connected();
        boundary.emit('wsOpen', { protocol: '' });
        boundary.emit('wsMessage', { data: 'AP8=', isBinary: true });
        expect(data).toBeInstanceOf(Blob);
        expect(new Uint8Array(data ? await data.arrayBuffer() : new ArrayBuffer(0))).toEqual(new Uint8Array([0, 255]));
        socket.close();
    });

    it('sends text, sliced views and buffers in order while tracking JS and native buffered bytes', async () => {
        const boundary = nativeBoundary();
        const socket = new boundary.WebSocket('wss://server.test/v1/socket');
        await boundary.connected();
        boundary.emit('wsOpen', { protocol: '' });
        let finish: ((value: { bufferedAmount: number }) => void) | undefined;
        boundary.plugin.wsSend.mockImplementationOnce(
            () =>
                new Promise(resolve => {
                    finish = resolve;
                })
        );
        socket.send('é');
        socket.send(new Uint8Array([42, 0, 255, 42]).subarray(1, 3));
        socket.send(new Uint8Array([128]).buffer);
        expect(socket.bufferedAmount).toBe(5);
        await vi.waitFor(() => expect(boundary.plugin.wsSend).toHaveBeenCalledTimes(1));
        finish?.({ bufferedAmount: 8 });
        await vi.waitFor(() => expect(boundary.plugin.wsSend).toHaveBeenCalledTimes(3));
        expect(
            boundary.plugin.wsSend.mock.calls.map(([options]) => ({ data: options.data, isBinary: options.isBinary }))
        ).toEqual([
            { data: 'é', isBinary: false },
            { data: 'AP8=', isBinary: true },
            { data: 'gA==', isBinary: true },
        ]);
        boundary.emit('wsBuffered', { bufferedAmount: 7 });
        expect(socket.bufferedAmount).toBe(7);
        boundary.emit('wsBuffered', { bufferedAmount: 0 });
        expect(socket.bufferedAmount).toBe(0);
        socket.close();
    });

    it('reports a single terminal close after a failed native open', async () => {
        const boundary = nativeBoundary();
        boundary.plugin.wsConnect.mockRejectedValue(new Error('Connection failed'));
        const socket = new boundary.WebSocket('wss://server.test/v1/socket');
        const closed = vi.fn();
        const errors = vi.fn();
        socket.onclose = closed;
        socket.onerror = errors;
        await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(1));
        boundary.emit('wsClose', { code: 1006, reason: '', wasClean: false });
        socket.close();
        expect({
            state: socket.readyState,
            closes: closed.mock.calls.length,
            errors: errors.mock.calls.length,
        }).toEqual({ state: socket.CLOSED, closes: 1, errors: 1 });
    });

    it('closes exactly once when the caller closes during CONNECTING', async () => {
        const boundary = nativeBoundary();
        let finishConnect: (() => void) | undefined;
        boundary.plugin.wsConnect.mockImplementation(
            () =>
                new Promise(resolve => {
                    finishConnect = () => resolve(undefined);
                })
        );
        const socket = new boundary.WebSocket('wss://server.test/v1/socket');
        const closed = vi.fn();
        socket.addEventListener('close', closed);
        await boundary.connected();
        socket.close();
        finishConnect?.();
        boundary.emit('wsOpen', { protocol: '' });
        boundary.emit('wsClose', { code: 1000, reason: '', wasClean: true });
        await vi.waitFor(() => expect(boundary.plugin.wsClose).toHaveBeenCalled());
        expect({ state: socket.readyState, closes: closed.mock.calls.length }).toEqual({
            state: socket.CLOSED,
            closes: 1,
        });
    });

    it('waits for the native close handshake after an open socket enters CLOSING', async () => {
        const boundary = nativeBoundary();
        const socket = new boundary.WebSocket('wss://server.test/v1/socket');
        const closed = vi.fn();
        socket.onclose = closed;
        await boundary.connected();
        boundary.emit('wsOpen', { protocol: '' });
        socket.close(3001, 'bye');
        expect(socket.readyState).toBe(socket.CLOSING);
        await vi.waitFor(() => expect(boundary.plugin.wsClose).toHaveBeenCalled());
        boundary.emit('wsClose', { code: 3001, reason: 'bye', wasClean: true });
        boundary.emit('wsClose', { code: 3001, reason: 'bye', wasClean: true });
        expect({
            state: socket.readyState,
            closes: closed.mock.calls.length,
            code: closed.mock.calls[0]?.[0].code,
        }).toEqual({ state: socket.CLOSED, closes: 1, code: 3001 });
    });

    it('rejects sends while CONNECTING without native writes', () => {
        const boundary = nativeBoundary();
        const socket = new boundary.WebSocket('wss://server.test/v1/socket');
        expect(() => socket.send(bytesToBase64(new Uint8Array([1])))).toThrow(
            expect.objectContaining({ name: 'InvalidStateError' })
        );
        expect(boundary.plugin.wsSend).not.toHaveBeenCalled();
        socket.close();
    });

    it('keeps a newer native buffer drain when an older send result arrives late', async () => {
        const boundary = nativeBoundary();
        const socket = new boundary.WebSocket('wss://server.test/v1/socket');
        await boundary.connected();
        boundary.emit('wsOpen', { protocol: '' });
        let finish: ((value: { bufferedAmount: number }) => void) | undefined;
        boundary.plugin.wsSend.mockImplementationOnce(
            () =>
                new Promise(resolve => {
                    finish = resolve;
                })
        );
        socket.send('hello');
        await vi.waitFor(() => expect(boundary.plugin.wsSend).toHaveBeenCalledTimes(1));
        boundary.emit('wsBuffered', { bufferedAmount: 0 });
        finish?.({ bufferedAmount: 5 });
        await vi.waitFor(() => expect(socket.bufferedAmount).toBe(0));
        socket.close();
    });

    it('shares one native listener per event across multiple sockets and routes events by socketId', async () => {
        const listeners = new Map<string, Set<(event: never) => void>>();
        const plugin = {
            wsConnect: vi.fn(async (_options: Parameters<ClowdyNativePlugin['wsConnect']>[0]) => undefined),
            wsSend: vi.fn(async () => ({ bufferedAmount: 0 })),
            wsClose: vi.fn(async () => undefined),
            addListener: vi.fn(async (name: string, listener: (event: never) => void) => {
                const set = listeners.get(name) ?? new Set();
                set.add(listener);
                listeners.set(name, set);
                return { remove: async () => void set.delete(listener) };
            }),
        };
        const NativeSocket = createNativeWebSocket(plugin as unknown as ClowdyNativePlugin);
        const first = new NativeSocket('wss://server.test/v1/one');
        const second = new NativeSocket('wss://server.test/v1/two');
        const firstMessages: unknown[] = [];
        const secondMessages: unknown[] = [];
        first.onmessage = event => firstMessages.push(event.data);
        second.onmessage = event => secondMessages.push(event.data);
        await vi.waitFor(() => expect(plugin.wsConnect).toHaveBeenCalledTimes(2));

        expect(plugin.addListener).toHaveBeenCalledTimes(5);
        const [firstId, secondId] = plugin.wsConnect.mock.calls.map(([options]) => options.socketId);
        const emit = <K extends keyof NativeEvents>(name: K, event: NativeEvents[K]) => {
            for (const listener of listeners.get(name) ?? []) listener(event as never);
        };
        emit('wsOpen', { socketId: firstId!, protocol: '' });
        emit('wsOpen', { socketId: secondId!, protocol: '' });
        emit('wsMessage', { socketId: firstId!, data: 'a', isBinary: false });
        emit('wsMessage', { socketId: secondId!, data: 'b', isBinary: false });
        emit('wsClose', { socketId: firstId!, code: 1000, reason: '', wasClean: true });
        emit('wsMessage', { socketId: secondId!, data: 'c', isBinary: false });

        expect({ firstMessages, secondMessages, secondState: second.readyState }).toEqual({
            firstMessages: ['a'],
            secondMessages: ['b', 'c'],
            secondState: second.OPEN,
        });
        second.close();
    });

    it('cleans up partial listeners on setup failure so a retry does not duplicate events', async () => {
        const listeners = new Map<string, Set<(event: never) => void>>();
        let failOnce = true;
        const plugin = {
            wsConnect: vi.fn(async (_options: Parameters<ClowdyNativePlugin['wsConnect']>[0]) => undefined),
            wsSend: vi.fn(async () => ({ bufferedAmount: 0 })),
            wsClose: vi.fn(async () => undefined),
            addListener: vi.fn(async (name: string, listener: (event: never) => void) => {
                if (name === 'wsBuffered' && failOnce) {
                    failOnce = false;
                    throw new Error('Bridge temporarily unavailable');
                }
                const set = listeners.get(name) ?? new Set();
                set.add(listener);
                listeners.set(name, set);
                return { remove: async () => void set.delete(listener) };
            }),
        };
        const NativeSocket = createNativeWebSocket(plugin as unknown as ClowdyNativePlugin);
        const failed = new NativeSocket('wss://server.test/v1/fail');
        const failedClose = vi.fn();
        failed.onclose = failedClose;
        await vi.waitFor(() => expect(failedClose).toHaveBeenCalledTimes(1));
        await vi.waitFor(() => expect(listeners.get('wsOpen')?.size ?? 0).toBe(0));
        expect(listeners.get('wsMessage')?.size ?? 0).toBe(0);

        const retried = new NativeSocket('wss://server.test/v1/ok');
        const messages: unknown[] = [];
        retried.onmessage = event => messages.push(event.data);
        await vi.waitFor(() => expect(plugin.wsConnect).toHaveBeenCalledTimes(1));
        const socketId = plugin.wsConnect.mock.calls[0]![0].socketId;
        for (const listener of listeners.get('wsOpen') ?? []) listener({ socketId, protocol: '' } as never);
        for (const listener of listeners.get('wsMessage') ?? [])
            listener({ socketId, data: 'once', isBinary: false } as never);
        expect(messages).toEqual(['once']);
        retried.close();
    });
});
