import { createServer } from 'node:http';
import { PROTOCOL_HEADER, PROTOCOL_VERSION, SSE_RESYNC_EVENT } from '@clowdy/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    COMMUNICATION_DELAY_MS,
    FEED_IDLE_MS,
    HttpTransport,
    monitorBody,
    RECONNECT_MAX_MS,
    RECONNECT_MIN_MS,
} from './httpTransport';
import { type CommunicationStatus, type FeedStatus, TransportError } from './transport';

import type { ClowdyEvent } from '@clowdy/protocol';

type FetchCall = { url: string; init: RequestInit };

describe('monitored response semantics', () => {
    it('clones an unread body without sharing consumption state or headers', async () => {
        const response = monitorBody(
            new Response('hello', { status: 201, headers: { 'content-type': 'text/plain', 'x-test': 'original' } }),
            () => undefined,
            () => undefined
        );
        const clone = response.clone();
        clone.headers.set('x-test', 'clone');
        expect({ status: clone.status, header: response.headers.get('x-test'), used: response.bodyUsed }).toEqual({
            status: 201,
            header: 'original',
            used: false,
        });
        expect(await clone.text()).toBe('hello');
        expect({ clone: clone.bodyUsed, original: response.bodyUsed }).toEqual({ clone: true, original: false });
        expect(await response.text()).toBe('hello');
        expect(() => response.clone()).toThrow(TypeError);
    });

    it('rejects cloning or consuming a locked body until the reader releases it', async () => {
        const response = monitorBody(
            new Response('hello'),
            () => undefined,
            () => undefined
        );
        const reader = response.body!.getReader();
        expect(() => response.clone()).toThrow(TypeError);
        await expect(response.text()).rejects.toThrow(TypeError);
        reader.releaseLock();
        expect(await response.text()).toBe('hello');
    });
});

const json = (value: unknown, status = 200) =>
    new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

/** A fetch that answers from a script, one entry per call, and records the calls. Past the script it never answers. */
function scriptedFetch(script: Array<Response | Error | ((call: FetchCall) => Response)>) {
    const calls: FetchCall[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const call = { url: String(input), init };
        const next = script[calls.length];

        calls.push(call);

        if (next === undefined) return new Promise<Response>(() => undefined);

        if (next instanceof Error) throw next;

        return typeof next === 'function' ? next(call) : next;
    }) as typeof fetch;

    return { fetchImpl, calls };
}

const eventFrame = (cursor: number) => {
    const event: ClowdyEvent = {
        cursor,
        at: 0,
        projectId: 'p',
        data: { type: 'notice', level: 'info', text: `n${cursor}` },
    };

    return `event: clowdy\nid: ${cursor}\ndata: ${JSON.stringify(event)}\n\n`;
};

/** An event stream that delivers `chunks` and then closes, like a connection the server dropped. */
function sseResponse(chunks: string[], status = 200) {
    const encoder = new TextEncoder();

    return new Response(
        new ReadableStream({
            start(controller) {
                chunks.forEach(chunk => controller.enqueue(encoder.encode(chunk)));
                controller.close();
            },
        }),
        { status, headers: { 'content-type': 'text/event-stream' } }
    );
}

/** An event stream that stays open: `send` writes to it, and `cancelled` says whether the reader let it go. */
function openSse() {
    const encoder = new TextEncoder();
    const state = { cancelled: false, send: (_text: string) => undefined as void };
    const response = new Response(
        new ReadableStream({
            start(controller) {
                state.send = text => controller.enqueue(encoder.encode(text));
            },
            cancel() {
                state.cancelled = true;
            },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } }
    );

    return { response, state };
}

const settled = () => new Promise(resolve => setTimeout(resolve, 0));

describe('HttpTransport requests', () => {
    it('identifies a delayed tool image as a background download without exposing its identifiers', async () => {
        vi.useFakeTimers();
        try {
            let finish!: (value: Response) => void;
            const fetch = (() =>
                new Promise<Response>(resolve => {
                    finish = resolve;
                })) as typeof globalThis.fetch;
            const transport = new HttpTransport({ url: 'http://daemon', token: 'private-token', fetch });
            const statuses: CommunicationStatus[] = [];
            transport.subscribeCommunication(status => statuses.push(status));
            const pending = transport.getToolImage(
                'secret-run',
                'secret-item',
                'secret-image',
                new AbortController().signal
            );
            await vi.advanceTimersByTimeAsync(COMMUNICATION_DELAY_MS);
            expect(statuses.at(-1)?.requests).toEqual([
                expect.objectContaining({
                    operation: 'download',
                    method: 'GET',
                    phase: 'headers',
                    background: true,
                    elapsedMs: 10000,
                }),
            ]);
            expect(JSON.stringify(statuses)).not.toMatch(/secret|private/);
            finish(new Response('image'));
            await pending;
        } finally {
            vi.useRealTimers();
        }
    });
    it('registers a bridged read before a watch is synchronously cancelled', async () => {
        const calls: string[] = [];
        const request = vi.fn(async () => {
            calls.push('request');
            return { status: 200, version: null, body: new TextEncoder().encode('[]') };
        });
        const close = vi.fn(async () => {
            calls.push('close');
        });
        vi.stubGlobal('window', { desktop: { legacyWatch: { request, close } } });
        vi.stubGlobal(
            'WebSocket',
            class {
                onclose: (() => void) | null = null;
                close() {
                    this.onclose?.();
                }
            }
        );
        try {
            const files = new HttpTransport({ url: 'http://daemon', token: 'secret' }).fileSystem('project', 'folder');
            const stop = files.watch!(() => {});
            const listing = files.list();
            stop();
            await listing;
            expect(calls).toEqual(['request', 'close']);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('reports delayed bridged file reads without retrying and clears them on success or failure', async () => {
        vi.useFakeTimers();
        const pending: Array<{
            resolve: (value: { status: number; version: string | null; body: Uint8Array }) => void;
            reject: (reason: Error) => void;
        }> = [];
        const request = vi.fn(
            () =>
                new Promise<{ status: number; version: string | null; body: Uint8Array }>((resolve, reject) =>
                    pending.push({ resolve, reject })
                )
        );
        vi.stubGlobal('window', { desktop: { legacyWatch: { request } } });
        try {
            const transport = new HttpTransport({ url: 'http://daemon', token: 'secret' });
            const statuses: CommunicationStatus[] = [];
            transport.subscribeCommunication(status => statuses.push(status));
            const files = transport.fileSystem('private-project', 'private-folder');
            const listing = files.list('private-path');
            const reading = files.read('private-file').catch(error => error);
            await vi.advanceTimersByTimeAsync(COMMUNICATION_DELAY_MS);
            expect(statuses.at(-1)).toEqual({
                requests: [
                    {
                        kind: 'files',
                        method: 'GET',
                        operation: 'file-read',
                        phase: 'bridge',
                        elapsedMs: 10000,
                        background: false,
                    },
                    {
                        kind: 'files',
                        method: 'GET',
                        operation: 'file-read',
                        phase: 'bridge',
                        elapsedMs: 10000,
                        background: false,
                    },
                ],
                unavailableWatches: 0,
            });
            expect(JSON.stringify(statuses)).not.toMatch(/private|secret/);
            expect(request).toHaveBeenCalledTimes(2);
            pending[0]!.resolve({ status: 200, version: null, body: new TextEncoder().encode('[]') });
            expect(await listing).toEqual([]);
            expect(statuses.at(-1)?.requests).toEqual([
                expect.objectContaining({ kind: 'files', method: 'GET', operation: 'file-read', phase: 'bridge' }),
            ]);
            pending[1]!.reject(new Error('Connection closed'));
            expect(await reading).toMatchObject({ code: 'Unavailable' });
            expect(statuses.at(-1)).toMatchObject({
                requests: [],
                unavailableWatches: 0,
                resolved: [{ outcome: 'failed', operation: 'file-read' }],
            });
            expect(request).toHaveBeenCalledTimes(2);
        } finally {
            vi.unstubAllGlobals();
            vi.useRealTimers();
        }
    });

    it('resets bridged file-read warnings on body progress', async () => {
        vi.useFakeTimers();
        let progress!: () => void;
        let finish!: (result: { status: number; version: null; body: Uint8Array }) => void;
        const request = (_input: unknown, onProgress: () => void) => {
            progress = onProgress;
            return new Promise<{ status: number; version: null; body: Uint8Array }>(resolve => {
                finish = resolve;
            });
        };
        vi.stubGlobal('window', { desktop: { legacyWatch: { request } } });
        try {
            const transport = new HttpTransport({ url: 'http://daemon', token: 'secret' });
            const statuses: CommunicationStatus[] = [];
            transport.subscribeCommunication(status => statuses.push(status));
            const pending = transport.fileSystem('project', 'folder').list();
            await vi.advanceTimersByTimeAsync(6000);
            progress();
            await vi.advanceTimersByTimeAsync(6000);
            progress();
            await vi.advanceTimersByTimeAsync(6000);
            finish({ status: 200, version: null, body: new TextEncoder().encode('[]') });
            expect(await pending).toEqual([]);
            expect(statuses).toEqual([{ requests: [], unavailableWatches: 0 }]);
        } finally {
            vi.unstubAllGlobals();
            vi.useRealTimers();
        }
    });

    it('reports slow requests together and clears each only when it ends, without repeating mutations', async () => {
        vi.useFakeTimers();
        try {
            const pending: Array<(response: Response) => void> = [];
            const fetchImpl = vi.fn(
                () => new Promise<Response>(resolve => pending.push(resolve))
            ) as unknown as typeof fetch;
            const transport = new HttpTransport({ url: 'http://daemon', token: 'secret', fetch: fetchImpl });
            const statuses: CommunicationStatus[] = [];
            const stop = transport.subscribeCommunication(status => statuses.push(status));
            const first = transport.uploadAttachment('private-project', new File(['secret'], 'secret.txt'));
            const second = transport.getGitStatus('private-project', { folderId: 'private-folder' });
            await vi.advanceTimersByTimeAsync(COMMUNICATION_DELAY_MS);
            expect(statuses.at(-1)).toEqual({
                requests: [
                    {
                        kind: 'attachment',
                        method: 'POST',
                        operation: 'upload',
                        phase: 'headers',
                        elapsedMs: 10000,
                        background: false,
                    },
                    {
                        kind: 'git',
                        method: 'GET',
                        operation: 'git-status',
                        phase: 'headers',
                        elapsedMs: 10000,
                        background: false,
                    },
                ],
                unavailableWatches: 0,
            });
            expect(JSON.stringify(statuses)).not.toContain('private');
            expect(JSON.stringify(statuses)).not.toContain('secret');
            expect(fetchImpl).toHaveBeenCalledTimes(2);
            pending[0](json({ id: 'attachment' }));
            await first;
            expect(statuses.at(-1)).toMatchObject({
                requests: [{ kind: 'git', method: 'GET', phase: 'headers' }],
                unavailableWatches: 0,
                resolved: [{ outcome: 'progress', operation: 'upload' }],
            });
            pending[1](json({}));
            await second;
            expect(statuses.at(-1)).toMatchObject({
                requests: [],
                unavailableWatches: 0,
                resolved: [{ outcome: 'progress', operation: 'git-status' }],
            });
            stop();
        } finally {
            vi.useRealTimers();
        }
    });

    it('warns when an upload response body stalls, clears on progress and completion, and never repeats the upload', async () => {
        vi.useFakeTimers();
        try {
            let source!: ReadableStreamDefaultController<Uint8Array>;
            const response = new Response(
                new ReadableStream<Uint8Array>({
                    start(controller) {
                        source = controller;
                    },
                }),
                {
                    headers: { 'content-type': 'application/json' },
                }
            );
            const fetchImpl = vi.fn(async () => response) as unknown as typeof fetch;
            const transport = new HttpTransport({ url: 'http://daemon', token: 'secret', fetch: fetchImpl });
            const statuses: CommunicationStatus[] = [];
            transport.subscribeCommunication(status => statuses.push(status));
            const upload = transport.uploadAttachment('project', new File(['x'], 'a.txt'));
            await vi.advanceTimersByTimeAsync(COMMUNICATION_DELAY_MS + 500);
            expect(statuses.at(-1)?.requests).toEqual([
                expect.objectContaining({
                    kind: 'attachment',
                    method: 'POST',
                    operation: 'upload',
                    phase: 'body',
                    elapsedMs: 10000,
                }),
            ]);
            source.enqueue(new TextEncoder().encode('{"id":'));
            await vi.advanceTimersByTimeAsync(0);
            expect(statuses.at(-1)?.requests).toEqual([]);
            await vi.advanceTimersByTimeAsync(COMMUNICATION_DELAY_MS - 1);
            source.enqueue(new TextEncoder().encode('"a"}'));
            await vi.advanceTimersByTimeAsync(0);
            expect(statuses.at(-1)?.requests).toEqual([]);
            source.close();
            expect(await upload).toMatchObject({ id: 'a' });
            expect(statuses.at(-1)?.requests).toEqual([]);
            expect(fetchImpl).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it('does not warn about a response that keeps making progress', async () => {
        vi.useFakeTimers();
        try {
            let source!: ReadableStreamDefaultController<Uint8Array>;
            const response = new Response(
                new ReadableStream<Uint8Array>({
                    start(controller) {
                        source = controller;
                    },
                })
            );
            const transport = new HttpTransport({
                url: 'http://daemon',
                token: 'secret',
                fetch: scriptedFetch([response]).fetchImpl,
            });
            const statuses: CommunicationStatus[] = [];
            transport.subscribeCommunication(status => statuses.push(status));
            const pending = transport.getAttachment('project', 'attachment');
            await vi.advanceTimersByTimeAsync(6000);
            source.enqueue(new TextEncoder().encode('a'));
            await vi.advanceTimersByTimeAsync(6000);
            source.enqueue(new TextEncoder().encode('b'));
            await vi.advanceTimersByTimeAsync(6000);
            source.close();
            expect(await (await pending).text()).toBe('ab');
            expect(statuses).toEqual([{ requests: [], unavailableWatches: 0 }]);
        } finally {
            vi.useRealTimers();
        }
    });

    it('reports an inactive command response without sending the command again', async () => {
        vi.useFakeTimers();
        try {
            let body!: ReadableStreamDefaultController<Uint8Array>;
            const response = new Response(
                new ReadableStream<Uint8Array>({
                    start: controller => {
                        body = controller;
                    },
                })
            );
            const fetchImpl = vi.fn(async () => response) as unknown as typeof fetch;
            const transport = new HttpTransport({ url: 'http://daemon', token: 'secret', fetch: fetchImpl });
            const statuses: CommunicationStatus[] = [];
            transport.subscribeCommunication(status => statuses.push(status));
            const pending = transport.command({ type: 'chat.rename', chatId: 'c1', title: 'x', requestId: 'once' });
            await vi.advanceTimersByTimeAsync(COMMUNICATION_DELAY_MS);
            expect(statuses.at(-1)?.requests).toEqual([
                expect.objectContaining({
                    kind: 'message',
                    method: 'POST',
                    operation: 'command',
                    phase: 'body',
                    elapsedMs: 10000,
                }),
            ]);
            body.enqueue(new TextEncoder().encode('{"ok":true,"requestId":"once","data":{}}'));
            body.close();
            expect(await pending).toMatchObject({ ok: true, requestId: 'once' });
            expect(statuses.at(-1)?.requests).toEqual([]);
            expect(fetchImpl).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it('clears a stalled body warning when reading fails', async () => {
        vi.useFakeTimers();
        try {
            let source!: ReadableStreamDefaultController<Uint8Array>;
            const response = new Response(
                new ReadableStream<Uint8Array>({
                    start(controller) {
                        source = controller;
                    },
                })
            );
            const transport = new HttpTransport({
                url: 'http://daemon',
                token: 'secret',
                fetch: scriptedFetch([response]).fetchImpl,
            });
            const statuses: CommunicationStatus[] = [];
            transport.subscribeCommunication(status => statuses.push(status));
            const pending = transport.getAttachment('project', 'attachment');
            const rejected = expect(pending).rejects.toThrow('connection dropped');
            await vi.advanceTimersByTimeAsync(COMMUNICATION_DELAY_MS);
            expect(statuses.at(-1)?.requests).toEqual([
                expect.objectContaining({
                    kind: 'attachment',
                    method: 'GET',
                    operation: 'download',
                    phase: 'body',
                    elapsedMs: 10000,
                }),
            ]);
            source.error(new Error('connection dropped'));
            await rejected;
            expect(statuses.at(-1)?.requests).toEqual([]);
        } finally {
            vi.useRealTimers();
        }
    });

    it('reports a stalled refusal body and clears the warning when it arrives', async () => {
        vi.useFakeTimers();
        try {
            let source!: ReadableStreamDefaultController<Uint8Array>;
            const response = new Response(
                new ReadableStream<Uint8Array>({
                    start(controller) {
                        source = controller;
                    },
                }),
                { status: 409, headers: { 'content-type': 'text/event-stream' } }
            );
            const transport = new HttpTransport({
                url: 'http://daemon',
                token: 'secret',
                fetch: scriptedFetch([response]).fetchImpl,
            });
            const statuses: CommunicationStatus[] = [];
            transport.subscribeCommunication(status => statuses.push(status));
            const pending = transport.getGitStatus('project', { folderId: 'folder' });
            const rejected = expect(pending).rejects.toBeInstanceOf(TransportError);
            await vi.advanceTimersByTimeAsync(COMMUNICATION_DELAY_MS);
            expect(statuses.at(-1)?.requests).toEqual([
                expect.objectContaining({
                    kind: 'git',
                    method: 'GET',
                    operation: 'git-status',
                    phase: 'body',
                    elapsedMs: 10000,
                }),
            ]);
            source.enqueue(new TextEncoder().encode('{"error":{"message":"no"}}'));
            source.close();
            await rejected;
            expect(statuses.at(-1)?.requests).toEqual([]);
        } finally {
            vi.useRealTimers();
        }
    });

    it('clears a stalled body warning when the caller aborts a read', async () => {
        vi.useFakeTimers();
        try {
            const abort = new AbortController();
            const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) =>
                new Response(
                    new ReadableStream<Uint8Array>({
                        start(controller) {
                            init?.signal?.addEventListener('abort', () =>
                                controller.error(new DOMException('Aborted', 'AbortError'))
                            );
                        },
                    })
                )) as typeof fetch;
            const transport = new HttpTransport({ url: 'http://daemon', token: 'secret', fetch: fetchImpl });
            const statuses: CommunicationStatus[] = [];
            transport.subscribeCommunication(status => statuses.push(status));
            const pending = transport.resolvePath('project', { folderId: 'folder' }, 'a', abort.signal);
            const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
            await vi.advanceTimersByTimeAsync(COMMUNICATION_DELAY_MS);
            expect(statuses.at(-1)?.requests).toEqual([
                expect.objectContaining({
                    kind: 'other',
                    method: 'GET',
                    operation: 'other',
                    phase: 'body',
                    elapsedMs: 10000,
                }),
            ]);
            abort.abort();
            await rejected;
            expect(statuses.at(-1)?.requests).toEqual([]);
            expect(statuses.at(-1)?.resolved).toEqual([expect.objectContaining({ outcome: 'cancelled' })]);
        } finally {
            vi.useRealTimers();
        }
    });

    it('does not flag a long-lived event feed as a slow request', async () => {
        vi.useFakeTimers();
        try {
            const stream = openSse();
            const transport = new HttpTransport({
                url: 'http://daemon',
                token: 'secret',
                fetch: scriptedFetch([stream.response]).fetchImpl,
            });
            const statuses: CommunicationStatus[] = [];
            transport.subscribeCommunication(status => statuses.push(status));
            const stop = transport.subscribe(
                0,
                () => {},
                () => {}
            );
            await vi.advanceTimersByTimeAsync(COMMUNICATION_DELAY_MS + 1);
            expect(statuses).toEqual([{ requests: [], unavailableWatches: 0 }]);
            stop();
        } finally {
            vi.useRealTimers();
        }
    });

    it('reports unavailable watches separately until each is stopped', async () => {
        vi.useFakeTimers();
        vi.stubGlobal(
            'WebSocket',
            class {
                constructor() {
                    throw new Error('No connection');
                }
            }
        );
        try {
            const transport = new HttpTransport({
                url: 'http://daemon',
                token: 'secret',
                sleep: () => new Promise(() => {}),
            });
            const statuses: CommunicationStatus[] = [];
            transport.subscribeCommunication(status => statuses.push(status));
            const files = transport.fileSystem('project', 'folder');
            const stopFirst = files.watch!(() => {});
            const stopSecond = files.watch!(() => {});
            await vi.advanceTimersByTimeAsync(COMMUNICATION_DELAY_MS - 1);
            expect(statuses.at(-1)?.unavailableWatches).toBe(0);
            await vi.advanceTimersByTimeAsync(1);
            expect(statuses.at(-1)).toEqual({ requests: [], unavailableWatches: 2 });
            stopFirst();
            expect(statuses.at(-1)?.unavailableWatches).toBe(1);
            stopSecond();
            expect(statuses.at(-1)?.unavailableWatches).toBe(0);
        } finally {
            vi.unstubAllGlobals();
            vi.useRealTimers();
        }
    });
    it('keeps the warning until file resync completes even when the stream is healthy', async () => {
        vi.useFakeTimers();
        try {
            const transport = new HttpTransport({ url: 'http://daemon', token: 'secret' });
            const statuses: CommunicationStatus[] = [];
            transport.subscribeCommunication(status => statuses.push(status));
            const files = transport.fileSystem('project', 'folder');
            files.reportResyncStatus?.('pending');
            await vi.advanceTimersByTimeAsync(COMMUNICATION_DELAY_MS);
            expect(statuses.at(-1)?.unavailableWatches).toBe(1);
            files.reportResyncStatus?.('complete');
            expect(statuses.at(-1)?.unavailableWatches).toBe(0);
        } finally {
            vi.useRealTimers();
        }
    });
    it('does not forward the bearer to a redirect destination', async () => {
        let received = false;
        let authorization: string | undefined;
        const destination = createServer((_request, response) => {
            received = true;
            response.end('{}');
        });
        await new Promise<void>(resolve => destination.listen(0, '127.0.0.1', resolve));
        const target = destination.address();
        if (!target || typeof target === 'string') throw new Error('No destination port');
        const daemon = createServer((request, response) => {
            authorization = request.headers.authorization;
            response.writeHead(302, { location: `http://127.0.0.1:${target.port}/stolen` });
            response.end();
        });
        await new Promise<void>(resolve => daemon.listen(0, '127.0.0.1', resolve));
        const address = daemon.address();
        if (!address || typeof address === 'string') throw new Error('No daemon port');

        try {
            const transport = new HttpTransport({ url: `http://127.0.0.1:${address.port}`, token: 'secret' });

            await expect(transport.getRootSnapshot()).rejects.toThrow();
            expect(authorization).toBe('Bearer secret');
            expect(received).toBe(false);
        } finally {
            await Promise.all([
                new Promise<void>(resolve => daemon.close(() => resolve())),
                new Promise<void>(resolve => destination.close(() => resolve())),
            ]);
        }
    });

    it('sends the bearer token and the protocol version, and reads JSON', async () => {
        const { fetchImpl, calls } = scriptedFetch([json({ cursor: 3, projects: [] })]);
        const transport = new HttpTransport({ url: 'http://127.0.0.1:4310/', token: 'secret', fetch: fetchImpl });

        expect(await transport.getRootSnapshot()).toEqual({ cursor: 3, projects: [] });
        expect(calls[0].url).toBe('http://127.0.0.1:4310/v1/snapshot');
        expect(calls[0].init.headers).toMatchObject({
            authorization: 'Bearer secret',
            [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
        });
    });

    it('builds the routes for items, a chat, a task and documents', async () => {
        const { fetchImpl, calls } = scriptedFetch(Array.from({ length: 5 }, () => json([])));
        const transport = new HttpTransport({ url: 'http://d', token: 't', fetch: fetchImpl });

        await transport.getItems({ runId: 'r 1' }, 12);
        await transport.getItems({ chatId: 'c1' });
        await transport.getTaskDetail('t1');
        await transport.getDocsTree('p1');
        await transport.getProjectSnapshot('p/1');

        expect(calls.map(call => call.url)).toEqual([
            'http://d/v1/runs/r%201/items?after=12',
            'http://d/v1/chats/c1/items?after=0',
            'http://d/v1/tasks/t1/detail',
            'http://d/v1/projects/p1/docs',
            'http://d/v1/projects/p%2F1/snapshot',
        ]);
    });

    it("reads a task by its key from its project's route, with both ids made safe for a path", async () => {
        const detail = { taskId: 't1', task: { id: 't1', key: 'CAR-12' }, chatIds: [], runIds: [], artifacts: [] };
        const { fetchImpl, calls } = scriptedFetch([json(detail), json(detail)]);
        const transport = new HttpTransport({ url: 'http://d', token: 't', fetch: fetchImpl });

        expect(await transport.getTaskDetailByKey('p1', 'CAR-12')).toEqual(detail);
        await transport.getTaskDetailByKey('p/1', 'a b?');

        expect(calls.map(call => call.url)).toEqual([
            'http://d/v1/projects/p1/tasks/CAR-12/detail',
            'http://d/v1/projects/p%2F1/tasks/a%20b%3F/detail',
        ]);
    });

    it('rejects a key the daemon has no task for with the 404 the store reads as no such task', async () => {
        const { fetchImpl } = scriptedFetch([
            json({ ok: false, error: { code: 'not_found', message: 'No such task' } }, 404),
        ]);
        const transport = new HttpTransport({ url: 'http://d', token: 't', fetch: fetchImpl });

        await expect(transport.getTaskDetailByKey('p1', 'CAR-999')).rejects.toMatchObject({
            name: 'TransportError',
            status: 404,
        });
    });

    it('throws a TransportError with the status when the daemon refuses', async () => {
        const { fetchImpl } = scriptedFetch([json({ error: 'nope' }, 401)]);
        const transport = new HttpTransport({ url: 'http://d', token: 'bad', fetch: fetchImpl });

        await expect(transport.getRootSnapshot()).rejects.toMatchObject({ name: 'TransportError', status: 401 });
    });
});

describe('HttpTransport commands', () => {
    const rename = { type: 'chat.rename', chatId: 'c1', title: 'x' } as const;

    it('posts the command with a request id', async () => {
        const { fetchImpl, calls } = scriptedFetch([
            call => json({ ok: true, requestId: JSON.parse(String(call.init.body)).requestId, data: {} }),
        ]);
        const transport = new HttpTransport({
            url: 'http://d',
            token: 't',
            fetch: fetchImpl,
            sleep: async () => undefined,
        });
        const result = await transport.command(rename);
        const body = JSON.parse(String(calls[0].init.body));

        expect(calls[0].init.method).toBe('POST');
        expect(body).toMatchObject({ type: 'chat.rename', chatId: 'c1', title: 'x' });
        expect(body.requestId.length).toBeGreaterThanOrEqual(8);
        expect(result).toMatchObject({ ok: true, requestId: body.requestId });
    });

    it('keeps the request id across retries after a dropped connection, so the daemon acts once', async () => {
        const { fetchImpl, calls } = scriptedFetch([
            new TypeError('fetch failed'),
            new TypeError('fetch failed'),
            call => json({ ok: true, requestId: JSON.parse(String(call.init.body)).requestId, data: {} }),
        ]);
        const sleeps: number[] = [];
        const transport = new HttpTransport({
            url: 'http://d',
            token: 't',
            fetch: fetchImpl,
            sleep: async ms => void sleeps.push(ms),
        });

        const result = await transport.command(rename);
        const ids = calls.map(call => JSON.parse(String(call.init.body)).requestId);

        expect(result.ok).toBe(true);
        expect(new Set(ids).size).toBe(1);
        expect(calls).toHaveLength(3);
        expect(sleeps).toEqual([500, 1000]);
    });

    it('reuses a caller-supplied request id after the caller restarts', async () => {
        const answer = (call: FetchCall) =>
            json({ ok: true, requestId: JSON.parse(String(call.init.body)).requestId, data: {} });
        const { fetchImpl, calls } = scriptedFetch([answer, answer]);
        const command = { ...rename, requestId: 'persisted-request-1' };
        await new HttpTransport({ url: 'http://d', token: 't', fetch: fetchImpl }).command(command);
        await new HttpTransport({ url: 'http://d', token: 't', fetch: fetchImpl }).command(command);
        expect(calls.map(call => JSON.parse(String(call.init.body)).requestId)).toEqual([
            'persisted-request-1',
            'persisted-request-1',
        ]);
    });

    it('uses a new request id for a new command', async () => {
        const answer = (call: FetchCall) =>
            json({ ok: true, requestId: JSON.parse(String(call.init.body)).requestId, data: {} });
        const { fetchImpl, calls } = scriptedFetch([answer, answer]);
        const transport = new HttpTransport({ url: 'http://d', token: 't', fetch: fetchImpl });

        await transport.command(rename);
        await transport.command(rename);

        expect(new Set(calls.map(call => JSON.parse(String(call.init.body)).requestId)).size).toBe(2);
    });

    it('returns a refusal as a result and does not retry it', async () => {
        const refusal = { ok: false, requestId: 'x', error: { code: 'conflict', message: 'The file changed on disk' } };
        const { fetchImpl, calls } = scriptedFetch([json(refusal, 409)]);
        const transport = new HttpTransport({ url: 'http://d', token: 't', fetch: fetchImpl });

        expect(await transport.command(rename)).toEqual(refusal);
        expect(calls).toHaveLength(1);
    });

    it('gives up after three attempts when the daemon stays unreachable, and when it answers something else', async () => {
        const down = scriptedFetch([new TypeError('a'), new TypeError('b'), new TypeError('c')]);
        const html = scriptedFetch([
            new Response('<html>bad gateway</html>', { status: 502 }),
            new Response('bad', { status: 502 }),
            new Response('bad', { status: 502 }),
        ]);
        const sleep = async () => undefined;

        await expect(
            new HttpTransport({ url: 'http://d', token: 't', fetch: down.fetchImpl, sleep }).command(rename)
        ).rejects.toThrow('c');
        await expect(
            new HttpTransport({ url: 'http://d', token: 't', fetch: html.fetchImpl, sleep }).command(rename)
        ).rejects.toBeInstanceOf(TransportError);
        expect(down.calls).toHaveLength(3);
        expect(html.calls).toHaveLength(3);
    });
});

describe('HttpTransport event feed', () => {
    it('delivers events from the stream, however the chunks are cut, and reports the connection', async () => {
        const frame = eventFrame(11);
        const { fetchImpl, calls } = scriptedFetch([
            sseResponse([frame.slice(0, 20), frame.slice(20), eventFrame(12)]),
        ]);
        const events: number[] = [];
        const statuses: FeedStatus[] = [];
        const transport = new HttpTransport({
            url: 'http://d',
            token: 'tok',
            fetch: fetchImpl,
            sleep: () => new Promise(() => undefined),
        });
        const stop = transport.subscribe(
            10,
            event => events.push(event.cursor),
            status => statuses.push(status)
        );

        await settled();
        stop();

        expect(events).toEqual([11, 12]);
        expect(statuses).toEqual(['connected', 'reconnecting']);
        expect(calls[0].url).toBe('http://d/v1/events?cursor=10');
        expect(calls[0].init.headers).toMatchObject({ authorization: 'Bearer tok', accept: 'text/event-stream' });
    });

    it('reconnects after a drop and resumes from the last cursor it saw, backing off up to the cap', async () => {
        const failures = Array.from({ length: 6 }, () => new TypeError('network down'));
        const { fetchImpl, calls } = scriptedFetch([
            sseResponse([eventFrame(21)]),
            ...failures,
            sseResponse([eventFrame(22)]),
        ]);
        const sleeps: number[] = [];
        const events: number[] = [];
        const transport = new HttpTransport({
            url: 'http://d',
            token: 't',
            fetch: fetchImpl,
            sleep: async ms => void sleeps.push(ms),
        });
        const stop = transport.subscribe(
            20,
            event => events.push(event.cursor),
            () => undefined
        );

        await settled();
        stop();

        expect(events).toEqual([21, 22]);
        // Every attempt after the first event asks for the events after it; the last one, after 22.
        expect(calls.map(call => new URL(call.url).searchParams.get('cursor'))).toEqual([
            '20',
            ...Array(7).fill('21'),
            '22',
        ]);
        // 0.5 s, doubling up to the cap, and back to 0.5 s once a connection held.
        expect(sleeps).toEqual([
            RECONNECT_MIN_MS,
            1000,
            2000,
            4000,
            8000,
            RECONNECT_MAX_MS,
            RECONNECT_MAX_MS,
            RECONNECT_MIN_MS,
        ]);
    });

    it('starts the backoff over once a connection holds', async () => {
        const { fetchImpl } = scriptedFetch([
            new TypeError('down'),
            new TypeError('down'),
            sseResponse([eventFrame(1)]),
            new TypeError('down'),
            new TypeError('down'),
        ]);
        const sleeps: number[] = [];
        const transport = new HttpTransport({
            url: 'http://d',
            token: 't',
            fetch: fetchImpl,
            sleep: async ms => void sleeps.push(ms),
        });
        const stop = transport.subscribe(
            0,
            () => undefined,
            () => undefined
        );

        await settled();
        stop();

        expect(sleeps.slice(0, 5)).toEqual([500, 1000, 500, 1000, 2000]);
    });

    it('goes on with the next event when a handler throws, on the same connection', async () => {
        const feed = openSse();
        const { fetchImpl, calls } = scriptedFetch([feed.response]);
        const events: number[] = [];
        const statuses: FeedStatus[] = [];
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const transport = new HttpTransport({
            url: 'http://d',
            token: 't',
            fetch: fetchImpl,
            sleep: async () => undefined,
        });
        const stop = transport.subscribe(
            0,
            event => {
                events.push(event.cursor);

                if (event.cursor === 2) throw new Error('A store action that fails');
            },
            status => statuses.push(status)
        );

        await settled();
        feed.state.send(eventFrame(1) + eventFrame(2) + 'event: clowdy\ndata: not json\n\n' + eventFrame(3));
        await settled();
        stop();

        const logged = error.mock.calls.length;

        error.mockRestore();

        expect({ events, statuses, calls: calls.length, logged }).toEqual({
            events: [1, 2, 3],
            statuses: ['connected'],
            calls: 1,
            logged: 2,
        });
    });

    describe('a silent feed', () => {
        afterEach(() => {
            vi.useRealTimers();
        });

        it('is let go and connected again from its cursor once nothing came for twice the heartbeat', async () => {
            vi.useFakeTimers();

            const feed = openSse();
            const { fetchImpl, calls } = scriptedFetch([feed.response]);
            const statuses: FeedStatus[] = [];
            const transport = new HttpTransport({
                url: 'http://d',
                token: 't',
                fetch: fetchImpl,
                sleep: async () => undefined,
            });
            const stop = transport.subscribe(
                0,
                () => undefined,
                status => statuses.push(status)
            );

            await vi.advanceTimersByTimeAsync(0);
            feed.state.send(eventFrame(4));
            await vi.advanceTimersByTimeAsync(FEED_IDLE_MS);
            stop();

            expect({ cancelled: feed.state.cancelled, statuses, cursors: calls.map(call => call.url) }).toEqual({
                cancelled: true,
                statuses: ['connected', 'reconnecting'],
                cursors: ['http://d/v1/events?cursor=0', 'http://d/v1/events?cursor=4'],
            });
        });

        it('is kept while the heartbeats come', async () => {
            vi.useFakeTimers();

            const feed = openSse();
            const { fetchImpl, calls } = scriptedFetch([feed.response]);
            const statuses: FeedStatus[] = [];
            const transport = new HttpTransport({
                url: 'http://d',
                token: 't',
                fetch: fetchImpl,
                sleep: async () => undefined,
            });
            const stop = transport.subscribe(
                0,
                () => undefined,
                status => statuses.push(status)
            );

            for (let beat = 0; beat < 4; beat++) {
                await vi.advanceTimersByTimeAsync(15_000);
                feed.state.send(': heartbeat\n\n');
            }
            await vi.advanceTimersByTimeAsync(0);
            stop();

            expect({ cancelled: feed.state.cancelled, statuses, calls: calls.length }).toEqual({
                cancelled: false,
                statuses: ['connected'],
                calls: 1,
            });
        });
    });

    it('asks for a full resync, and stops, when the daemon answers 410', async () => {
        const { fetchImpl, calls } = scriptedFetch([new Response(null, { status: 410 })]);
        const statuses: FeedStatus[] = [];
        const transport = new HttpTransport({
            url: 'http://d',
            token: 't',
            fetch: fetchImpl,
            sleep: async () => undefined,
        });

        transport.subscribe(
            5,
            () => undefined,
            status => statuses.push(status)
        );
        await settled();

        expect(statuses).toEqual(['resync']);
        expect(calls).toHaveLength(1);
    });

    it('turns a stream the daemon ends with a resync frame into a resync: the reconnect from the last cursor gets 410', async () => {
        // The pruner passed the stream while it replayed: the daemon sends what was read, a `resync` frame, and ends the stream. The cursor the client has is
        // then older than the log, so the request that follows is the 410 above.
        const gone = `event: ${SSE_RESYNC_EVENT}\ndata: {"reason":"pruned","cursor":12,"head":900,"oldest":500}\n\n`;
        const { fetchImpl, calls } = scriptedFetch([
            sseResponse([eventFrame(11), eventFrame(12), gone]),
            new Response(null, { status: 410 }),
        ]);
        const events: number[] = [];
        const statuses: FeedStatus[] = [];
        const transport = new HttpTransport({
            url: 'http://d',
            token: 't',
            fetch: fetchImpl,
            sleep: async () => undefined,
        });

        transport.subscribe(
            10,
            event => events.push(event.cursor),
            status => statuses.push(status)
        );
        await vi.waitFor(() => expect(statuses.at(-1)).toBe('resync'));

        expect(events).toEqual([11, 12]);
        expect(statuses).toEqual(['connected', 'reconnecting', 'resync']);
        expect(calls.map(call => call.url)).toEqual(['http://d/v1/events?cursor=10', 'http://d/v1/events?cursor=12']);
    });

    it('stops without a further request once unsubscribed', async () => {
        const { fetchImpl, calls } = scriptedFetch([new TypeError('down'), sseResponse([])]);
        const transport = new HttpTransport({
            url: 'http://d',
            token: 't',
            fetch: fetchImpl,
            sleep: () => new Promise(resolve => setTimeout(resolve, 20)),
        });
        const stop = transport.subscribe(
            0,
            () => undefined,
            () => undefined
        );

        await settled();
        stop();
        await new Promise(resolve => setTimeout(resolve, 60));

        expect(calls).toHaveLength(1);
    });
});

describe('history page compatibility', () => {
    it('accepts a legacy complete array without hiding earlier history', async () => {
        const { fetchImpl } = scriptedFetch([json([{ id: 'old', seq: 1 }])]);
        const transport = new HttpTransport({ url: 'http://daemon', token: 'secret', fetch: fetchImpl });
        expect(await transport.getHistory('run')).toEqual({ items: [{ id: 'old', seq: 1 }] });
    });

    it('passes the exclusive older boundary and preserves the server page', async () => {
        const { fetchImpl, calls } = scriptedFetch([json({ items: [], before: 20 })]);
        const transport = new HttpTransport({ url: 'http://daemon', token: 'secret', fetch: fetchImpl });
        expect(await transport.getHistory('run', 40)).toEqual({ items: [], before: 20 });
        expect(calls[0].url).toBe('http://daemon/v1/runs/run/items?history=page&before=40');
    });
});
