// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

import { base64ToBytes, bytesToBase64 } from './base64';
import { createNativeFetch } from './nativeFetch';

import type { ClowdyNativePlugin, NativeEvents } from './clowdyNative';

function nativeBoundary() {
    const listeners = new Map<string, (event: never) => void>();
    const plugin = {
        httpRequest: vi.fn(
            async (
                _options: Parameters<ClowdyNativePlugin['httpRequest']>[0]
            ): ReturnType<ClowdyNativePlugin['httpRequest']> => ({
                status: 200,
                statusText: 'OK',
                headers: {},
                bodyBase64: '',
            })
        ),
        httpCancel: vi.fn(async (_options: Parameters<ClowdyNativePlugin['httpCancel']>[0]) => undefined),
        httpStreamStart: vi.fn(async (_options: Parameters<ClowdyNativePlugin['httpStreamStart']>[0]) => ({
            status: 200,
            statusText: 'OK',
            headers: { 'content-type': 'text/event-stream' },
        })),
        httpStreamCancel: vi.fn(async (_options: Parameters<ClowdyNativePlugin['httpStreamCancel']>[0]) => undefined),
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
        fetch: createNativeFetch(plugin as unknown as ClowdyNativePlugin),
        emit<K extends keyof NativeEvents>(name: K, event: NativeEvents[K]) {
            listeners.get(name)?.(event as never);
        },
    };
}

const eventually = async () => {
    await vi.waitFor(() => undefined);
    await new Promise(resolve => setTimeout(resolve, 0));
};

describe('explicit native HTTP', () => {
    it.each([307, 308])('refuses status %s redirects before returning a response', async status => {
        const boundary = nativeBoundary();
        boundary.plugin.httpRequest.mockResolvedValue({ status, statusText: '', headers: {}, bodyBase64: '' });
        await expect(boundary.fetch('https://server.test/v1', { redirect: 'error' })).rejects.toBeInstanceOf(TypeError);
        expect(boundary.plugin.httpRequest.mock.calls[0]?.[0]).toMatchObject({ redirect: 'error' });
    });

    it('refuses redirects already followed by an incorrect native implementation', async () => {
        const boundary = nativeBoundary();
        boundary.plugin.httpRequest.mockResolvedValue({
            status: 200,
            statusText: '',
            headers: {},
            bodyBase64: '',
            redirected: true,
        } as never);
        await expect(boundary.fetch('https://server.test/v1')).rejects.toBeInstanceOf(TypeError);
    });

    it('cancels a pending native request immediately when its AbortSignal aborts', async () => {
        const boundary = nativeBoundary();
        boundary.plugin.httpRequest.mockImplementation(() => new Promise(() => undefined));
        const abort = new AbortController();
        const response = boundary.fetch('https://server.test/v1', { signal: abort.signal });
        await eventually();
        abort.abort();
        await expect(response).rejects.toMatchObject({ name: 'AbortError' });
        expect(boundary.plugin.httpCancel.mock.calls[0]?.[0]).toEqual({ requestId: expect.any(String) });
    });

    it('does not start a native request with an already aborted signal', async () => {
        const boundary = nativeBoundary();
        await expect(boundary.fetch('https://server.test/v1', { signal: AbortSignal.abort() })).rejects.toMatchObject({
            name: 'AbortError',
        });
        expect(boundary.plugin.httpRequest).not.toHaveBeenCalled();
    });

    it('returns JSON errors as exact bytes with response status and headers', async () => {
        const boundary = nativeBoundary();
        boundary.plugin.httpRequest.mockResolvedValue({
            status: 403,
            statusText: 'Forbidden',
            headers: { 'content-type': 'application/json', 'x-request-id': 'req' },
            bodyBase64: bytesToBase64(new TextEncoder().encode('{"error":"denied"}')),
        });
        const response = await boundary.fetch('https://server.test/v1');
        expect({
            status: response.status,
            contentType: response.headers.get('content-type'),
            requestId: response.headers.get('x-request-id'),
            body: await response.json(),
        }).toEqual({ status: 403, contentType: 'application/json', requestId: 'req', body: { error: 'denied' } });
    });

    it('constructs an empty 204 response with a null body', async () => {
        const boundary = nativeBoundary();
        boundary.plugin.httpRequest.mockResolvedValue({
            status: 204,
            statusText: 'No Content',
            headers: {},
            bodyBase64: '',
        });
        const response = await boundary.fetch('https://server.test/v1');
        expect({ body: response.body, text: await response.text(), status: response.status }).toEqual({
            body: null,
            text: '',
            status: 204,
        });
    });

    it('preserves byte slices during binary uploads and downloads', async () => {
        const boundary = nativeBoundary();
        boundary.plugin.httpRequest.mockResolvedValue({ status: 200, statusText: '', headers: {}, bodyBase64: 'AP+A' });
        const response = await boundary.fetch('https://server.test/v1', {
            method: 'POST',
            body: new Uint8Array([99, 0, 255, 128, 99]).subarray(1, 4),
        });
        expect(boundary.plugin.httpRequest.mock.calls[0]?.[0]).toMatchObject({ bodyBase64: 'AP+A', method: 'POST' });
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([0, 255, 128]));
    });

    it.each([
        ['text', 'hello', 'aGVsbG8=', 'text/plain;charset=UTF-8'],
        ['params', new URLSearchParams({ q: 'a b' }), 'cT1hK2I=', 'application/x-www-form-urlencoded;charset=UTF-8'],
        [
            'blob',
            new Blob([new Uint8Array([0, 255])], { type: 'application/octet-stream' }),
            'AP8=',
            'application/octet-stream',
        ],
        ['buffer', new Uint8Array([0, 255]).buffer, 'AP8=', null],
    ])('serializes %s request bodies through fetch semantics', async (_name, body, bodyBase64, contentType) => {
        const boundary = nativeBoundary();
        await boundary.fetch('https://server.test/v1', { method: 'POST', body: body as BodyInit });
        const options = boundary.plugin.httpRequest.mock.calls[0]?.[0] as unknown as {
            bodyBase64: string;
            headers: Record<string, string>;
        };
        expect({ bodyBase64: options.bodyBase64, contentType: options.headers['content-type'] ?? null }).toEqual({
            bodyBase64,
            contentType,
        });
    });

    it('round-trips a 25 MiB attachment without an argument-stack overflow', () => {
        const bytes = new Uint8Array(25 * 1024 * 1024);
        bytes.set([0, 127, 255]);
        bytes[bytes.length - 1] = 128;
        expect(base64ToBytes(bytesToBase64(bytes))).toEqual(bytes);
    });

    it('delivers live SSE chunks before the native stream ends', async () => {
        const boundary = nativeBoundary();
        const response = await boundary.fetch('https://server.test/v1/git/clone', {
            headers: { Accept: 'text/event-stream' },
        });
        const reader = response.body?.getReader();
        const requestId = (boundary.plugin.httpStreamStart.mock.calls[0]?.[0] as unknown as { requestId: string })
            .requestId;
        boundary.emit('httpStreamChunk', { requestId, chunkBase64: 'ZGF0YTogMQoK' });
        expect(await reader?.read()).toEqual({ done: false, value: new TextEncoder().encode('data: 1\n\n') });
        boundary.emit('httpStreamChunk', { requestId, chunkBase64: 'ZGF0YTogMgoK' });
        expect(await reader?.read()).toEqual({ done: false, value: new TextEncoder().encode('data: 2\n\n') });
        boundary.emit('httpStreamEnd', { requestId });
        expect(await reader?.read()).toEqual({ done: true, value: undefined });
    });

    it('cancels a live SSE response and errors its reader on abort', async () => {
        const boundary = nativeBoundary();
        const abort = new AbortController();
        const response = await boundary.fetch('https://server.test/v1/events', {
            signal: abort.signal,
            headers: { Accept: 'text/event-stream' },
        });
        const pending = response.body?.getReader().read();
        abort.abort();
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
        expect(boundary.plugin.httpStreamCancel.mock.calls[0]?.[0]).toEqual({ requestId: expect.any(String) });
    });

    it('queues chunks received before native response headers resolve', async () => {
        const boundary = nativeBoundary();
        boundary.plugin.httpStreamStart.mockImplementation(async options => {
            boundary.emit('httpStreamChunk', { requestId: options.requestId, chunkBase64: 'aGk=' });
            boundary.emit('httpStreamEnd', { requestId: options.requestId });
            return { status: 200, statusText: 'OK', headers: { 'content-type': 'text/event-stream' } };
        });
        const response = await boundary.fetch('https://server.test/v1/events', {
            headers: { Accept: 'text/event-stream' },
        });
        expect(await response.text()).toBe('hi');
    });

    it('cancels a native SSE start that has not returned headers yet', async () => {
        const boundary = nativeBoundary();
        boundary.plugin.httpStreamStart.mockImplementation(() => new Promise(() => undefined));
        const abort = new AbortController();
        const pending = boundary.fetch('https://server.test/v1/events', {
            signal: abort.signal,
            headers: { Accept: 'text/event-stream' },
        });
        await vi.waitFor(() => expect(boundary.plugin.httpStreamStart).toHaveBeenCalled());
        abort.abort();
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
        expect(boundary.plugin.httpStreamCancel.mock.calls[0]?.[0]).toEqual({ requestId: expect.any(String) });
    });

    it('cancels native streaming when a response reader is cancelled', async () => {
        const boundary = nativeBoundary();
        const response = await boundary.fetch('https://server.test/v1/events', {
            headers: { Accept: 'text/event-stream' },
        });
        await response.body?.getReader().cancel();
        expect(boundary.plugin.httpStreamCancel.mock.calls[0]?.[0]).toEqual({ requestId: expect.any(String) });
    });

    it('surfaces native streaming errors through the response reader', async () => {
        const boundary = nativeBoundary();
        const response = await boundary.fetch('https://server.test/v1/events', {
            headers: { Accept: 'text/event-stream' },
        });
        const requestId = boundary.plugin.httpStreamStart.mock.calls[0]?.[0].requestId as string;
        boundary.emit('httpStreamEnd', { requestId, error: 'Connection lost' });
        await expect(response.text()).rejects.toBeInstanceOf(TypeError);
    });

    it('returns a 304 conditional response without treating it as a redirect', async () => {
        const boundary = nativeBoundary();
        boundary.plugin.httpRequest.mockResolvedValue({
            status: 304,
            statusText: 'Not Modified',
            headers: { etag: 'version-1' },
            bodyBase64: '',
        });
        const response = await boundary.fetch('https://server.test/v1/data', { redirect: 'error' });
        expect({ status: response.status, body: response.body, etag: response.headers.get('etag') }).toEqual({
            status: 304,
            body: null,
            etag: 'version-1',
        });
    });

    it('returns a 304 conditional SSE response with no stream body', async () => {
        const boundary = nativeBoundary();
        boundary.plugin.httpStreamStart.mockResolvedValue({
            status: 304,
            statusText: 'Not Modified',
            headers: { 'content-type': 'text/event-stream' },
        });
        const response = await boundary.fetch('https://server.test/v1/events', {
            redirect: 'error',
            headers: { Accept: 'text/event-stream' },
        });
        expect({ status: response.status, body: response.body }).toEqual({ status: 304, body: null });
    });

    it('shares one native stream listener per event across concurrent SSE requests', async () => {
        const boundary = nativeBoundary();
        const first = await boundary.fetch('https://server.test/v1/events/1', {
            headers: { Accept: 'text/event-stream' },
        });
        const second = await boundary.fetch('https://server.test/v1/events/2', {
            headers: { Accept: 'text/event-stream' },
        });
        expect(boundary.plugin.addListener).toHaveBeenCalledTimes(2);
        const [firstId, secondId] = boundary.plugin.httpStreamStart.mock.calls.map(([options]) => options.requestId);
        boundary.emit('httpStreamChunk', { requestId: secondId!, chunkBase64: 'dHdv' });
        boundary.emit('httpStreamChunk', { requestId: firstId!, chunkBase64: 'b25l' });
        boundary.emit('httpStreamEnd', { requestId: firstId! });
        boundary.emit('httpStreamEnd', { requestId: secondId! });
        expect(await Promise.all([first.text(), second.text()])).toEqual(['one', 'two']);
    });

    it('cleans up partial stream listeners on setup failure so a retry does not duplicate chunks', async () => {
        const listeners = new Map<string, Set<(event: never) => void>>();
        let failOnce = true;
        const plugin = {
            httpRequest: vi.fn(),
            httpCancel: vi.fn(async () => undefined),
            httpStreamStart: vi.fn(async (_options: Parameters<ClowdyNativePlugin['httpStreamStart']>[0]) => ({
                status: 200,
                statusText: 'OK',
                headers: { 'content-type': 'text/event-stream' },
            })),
            httpStreamCancel: vi.fn(async () => undefined),
            addListener: vi.fn(async (name: string, listener: (event: never) => void) => {
                if (name === 'httpStreamEnd' && failOnce) {
                    failOnce = false;
                    throw new Error('Bridge temporarily unavailable');
                }
                const set = listeners.get(name) ?? new Set();
                set.add(listener);
                listeners.set(name, set);
                return { remove: async () => void set.delete(listener) };
            }),
        };
        const fetchFn = createNativeFetch(plugin as unknown as ClowdyNativePlugin);
        await expect(
            fetchFn('https://server.test/v1/events', { headers: { Accept: 'text/event-stream' } })
        ).rejects.toThrow('Bridge temporarily unavailable');
        await vi.waitFor(() => expect(listeners.get('httpStreamChunk')?.size ?? 0).toBe(0));

        const response = await fetchFn('https://server.test/v1/events', { headers: { Accept: 'text/event-stream' } });
        const requestId = plugin.httpStreamStart.mock.calls[0]![0].requestId;
        for (const listener of listeners.get('httpStreamChunk') ?? [])
            listener({ requestId, chunkBase64: 'aGk=' } as never);
        for (const listener of listeners.get('httpStreamEnd') ?? []) listener({ requestId } as never);
        expect(await response.text()).toBe('hi');
    });
});
