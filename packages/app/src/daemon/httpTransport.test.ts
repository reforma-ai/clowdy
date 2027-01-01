import { createServer } from 'node:http';
import { defaultAutopilotPolicy, PROTOCOL_HEADER, PROTOCOL_VERSION, terminalTokenProtocol } from '@clowdy/protocol';
import { describe, expect, it, vi } from 'vitest';

import {
    COMMUNICATION_DELAY_MS,
    HTTP_SNAPSHOT_STALL_MS,
    HTTP_SNAPSHOTS_AT_ONCE,
    HttpTransport,
    monitorBody,
} from './httpTransport';
import { type ScriptedSocket, scriptedSockets, TestHttpTransport } from './testing';
import { type CommunicationStatus, type FeedStatus, isUnknownRequest, TransportError } from './transport';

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

describe('HttpTransport requests', () => {
    it('warns until admission, distinguishes a server queue and clears on execution without replay', async () => {
        vi.useFakeTimers();
        const { open, sockets } = scriptedSockets();
        const transport = new TestHttpTransport({ url: 'http://daemon', token: 'fixture', openSocket: open });
        const statuses: CommunicationStatus[] = [];
        transport.subscribeCommunication(status => statuses.push(status));
        try {
            const pending = transport.pushGit('prj_fixture', { folderId: 'fld_fixture' });
            const socket = sockets[0];
            socket.ready();
            const request = socket.sent.find(frame => frame.type === 'request')!;
            const ackedProbes = new Set<string>();
            const ackProbes = () => {
                for (const probe of socket.sent.filter(frame => frame.type === 'subscribe')) {
                    if (ackedProbes.has(probe.id)) continue;
                    ackedProbes.add(probe.id);
                    socket.reply({ type: 'subscribed', id: probe.id, cursor: 0 });
                }
            };
            await vi.advanceTimersByTimeAsync(COMMUNICATION_DELAY_MS);
            expect(statuses.at(-1)?.requests[0]?.phase).toBe('admission');
            ackProbes();
            socket.reply({ type: 'request-state', id: request.id, state: 'queued' });
            await vi.advanceTimersByTimeAsync(COMMUNICATION_DELAY_MS);
            expect(statuses.at(-1)?.requests[0]?.phase).toBe('server-queue');
            ackProbes();
            socket.reply({ type: 'request-state', id: request.id, state: 'started' });
            await vi.advanceTimersByTimeAsync(COMMUNICATION_DELAY_MS + 1);
            expect(statuses.at(-1)?.requests).toEqual([]);
            socket.reply({ type: 'response', id: request.id, status: 200, body: { ok: true } });
            await pending;
            expect(socket.sent.filter(frame => frame.type === 'request')).toHaveLength(1);
        } finally {
            transport.close();
            vi.useRealTimers();
        }
    });
    it('identifies a delayed tool image as a background download without exposing its identifiers', async () => {
        vi.useFakeTimers();
        try {
            let finish!: (value: Response) => void;
            const fetch = (() =>
                new Promise<Response>(resolve => {
                    finish = resolve;
                })) as typeof globalThis.fetch;
            const transport = new TestHttpTransport({ url: 'http://daemon', token: 'private-token', fetch });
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
    it('reports slow requests together and clears each only when it ends, without repeating mutations', async () => {
        vi.useFakeTimers();
        try {
            const pending = new Map<string, (response: Response) => void>();
            const fetchImpl = vi.fn(
                (input: RequestInfo | URL) =>
                    new Promise<Response>(resolve => pending.set(new URL(String(input)).pathname, resolve))
            ) as unknown as typeof fetch;
            const transport = new TestHttpTransport({ url: 'http://daemon', token: 'secret', fetch: fetchImpl });
            const statuses: CommunicationStatus[] = [];
            const stop = transport.subscribeCommunication(status => statuses.push(status));
            const first = transport.uploadAttachment('private-project', new File(['secret'], 'secret.txt'));
            const second = transport.getGitStatus('private-project', { folderId: 'private-folder' });
            await vi.advanceTimersByTimeAsync(COMMUNICATION_DELAY_MS);
            expect(statuses.at(-1)).toEqual({
                // The read goes over the interactive socket, the upload over HTTP; both are reported the same way.
                requests: expect.arrayContaining([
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
                        phase: 'admission',
                        elapsedMs: 10000,
                        background: false,
                    },
                ]),
                unavailableWatches: 0,
            });
            expect(statuses.at(-1)?.requests).toHaveLength(2);
            expect(JSON.stringify(statuses)).not.toContain('private');
            expect(JSON.stringify(statuses)).not.toContain('secret');
            expect(fetchImpl).toHaveBeenCalledTimes(2);
            pending.get('/v1/projects/private-project/attachments')!(json({ id: 'attachment' }));
            await first;
            expect(statuses.at(-1)).toMatchObject({
                requests: [{ kind: 'git', method: 'GET', phase: 'admission' }],
                unavailableWatches: 0,
                resolved: [{ outcome: 'progress', operation: 'upload' }],
            });
            pending.get('/v1/projects/private-project/git/status')!(json({}));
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
            const transport = new TestHttpTransport({ url: 'http://daemon', token: 'secret', fetch: fetchImpl });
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
            const transport = new TestHttpTransport({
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
            const transport = new TestHttpTransport({ url: 'http://daemon', token: 'secret', fetch: fetchImpl });
            const statuses: CommunicationStatus[] = [];
            transport.subscribeCommunication(status => statuses.push(status));
            const pending = transport.command({ type: 'chat.rename', chatId: 'c1', title: 'x', requestId: 'once' });
            await vi.advanceTimersByTimeAsync(COMMUNICATION_DELAY_MS);
            expect(statuses.at(-1)?.requests).toEqual([
                expect.objectContaining({
                    kind: 'message',
                    method: 'POST',
                    operation: 'command',
                    // A socket answer arrives whole: until it does, the command waits for its answer, not for a body.
                    phase: 'admission',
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
            const transport = new TestHttpTransport({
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
            const transport = new TestHttpTransport({
                url: 'http://daemon',
                token: 'secret',
                fetch: scriptedFetch([response]).fetchImpl,
            });
            const statuses: CommunicationStatus[] = [];
            transport.subscribeCommunication(status => statuses.push(status));
            // A download stays on HTTP, where a body can stall after the headers.
            const pending = transport.getAttachment('project', 'attachment');
            const rejected = expect(pending).rejects.toBeInstanceOf(TransportError);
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
            const transport = new TestHttpTransport({ url: 'http://daemon', token: 'secret', fetch: fetchImpl });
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
                    phase: 'admission',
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
            const transport = new TestHttpTransport({
                url: 'http://daemon',
                token: 'secret',
                fetch: scriptedFetch([]).fetchImpl,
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
            const transport = new TestHttpTransport({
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
            const transport = new TestHttpTransport({ url: 'http://daemon', token: 'secret' });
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
            const transport = new TestHttpTransport({ url: `http://127.0.0.1:${address.port}`, token: 'secret' });

            // Over HTTP (a download); the interactive socket follows no redirect at all.
            await expect(transport.getAttachment('project', 'attachment')).rejects.toThrow();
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
        const transport = new TestHttpTransport({ url: 'http://127.0.0.1:4310/', token: 'secret', fetch: fetchImpl });

        expect(await transport.getRootSnapshot()).toEqual({ cursor: 3, projects: [] });
        expect(calls[0].url).toBe('http://127.0.0.1:4310/v1/snapshot');
        expect(calls[0].init.headers).toMatchObject({
            authorization: 'Bearer secret',
            [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
        });
    });

    it('builds the routes for items, a chat and documents', async () => {
        const { fetchImpl, calls } = scriptedFetch(Array.from({ length: 4 }, () => json([])));
        const transport = new TestHttpTransport({ url: 'http://d', token: 't', fetch: fetchImpl });

        await transport.getItems({ runId: 'r 1' }, 12);
        await transport.getItems({ chatId: 'c1' });
        await transport.getDocsTree('p1');
        await transport.getProjectSnapshot('p/1');

        expect(calls.map(call => call.url)).toEqual([
            'http://d/v1/runs/r%201/items?after=12',
            'http://d/v1/chats/c1/items?after=0',
            'http://d/v1/projects/p1/docs',
            'http://d/v1/projects/p%2F1/snapshot',
        ]);
    });

    it('throws a TransportError with the status when the daemon refuses', async () => {
        const { fetchImpl } = scriptedFetch([json({ error: 'nope' }, 401)]);
        const transport = new TestHttpTransport({ url: 'http://d', token: 'bad', fetch: fetchImpl });

        await expect(transport.getRootSnapshot()).rejects.toMatchObject({ name: 'TransportError', status: 401 });
    });
});

describe('HttpTransport commands', () => {
    const rename = { type: 'chat.rename', chatId: 'c1', title: 'x' } as const;

    it('posts the command with a request id', async () => {
        const { fetchImpl, calls } = scriptedFetch([
            call => json({ ok: true, requestId: JSON.parse(String(call.init.body)).requestId, data: {} }),
        ]);
        const transport = new TestHttpTransport({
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
        const transport = new TestHttpTransport({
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

    it('reports a session handoff refused before reaching an older remote machine', async () => {
        const { fetchImpl, calls } = scriptedFetch([
            json({ error: 'invalid', message: 'This daemon request body is not supported' }, 400),
        ]);
        const transport = new TestHttpTransport({ url: 'http://d', token: 't', fetch: fetchImpl });
        const result = await transport.command({
            type: 'chat.send',
            chatId: 'c1',
            text: 'Continue',
            requestId: 'session-handoff-1',
            mode: 'handoff',
            sessionHandoff: { engine: 'antigravity' },
        });

        expect(result).toMatchObject({ ok: false, requestId: 'session-handoff-1', error: { code: 'unavailable' } });
        expect(calls).toHaveLength(1);
    });

    it('creates a chat with the equivalent policy when an older daemon rejects the new Copilot fields', async () => {
        const { continueTasks, ciWake, ...legacy } = defaultAutopilotPolicy('safe');
        const command = { type: 'chat.create', projectId: 'p1', requestId: 'create-1', mode: 'autopilot' } as const;
        const accepted = { ok: true, requestId: command.requestId, data: { chat: { id: 'c1' } } };
        const { fetchImpl, calls } = scriptedFetch([
            json(
                {
                    ok: false,
                    requestId: command.requestId,
                    error: {
                        code: 'invalid',
                        message: 'The command is not valid',
                        details: [{ path: 'autopilotPolicy', message: 'Unrecognized keys: "continueTasks", "ciWake"' }],
                    },
                },
                400
            ),
            json(accepted),
        ]);
        const transport = new TestHttpTransport({ url: 'http://d', token: 't', fetch: fetchImpl });

        await expect(
            transport.command({ ...command, autopilotPolicy: { ...legacy, continueTasks, ciWake } })
        ).resolves.toEqual(accepted);
        expect(calls.map(call => JSON.parse(String(call.init.body)))).toEqual([
            { ...command, autopilotPolicy: { ...legacy, continueTasks, ciWake } },
            { ...command, autopilotPolicy: legacy },
        ]);
    });

    it.each([
        {
            name: 'task continuation disabled',
            policy: { ...defaultAutopilotPolicy('safe'), continueTasks: false },
            mode: 'autopilot',
        },
        {
            name: 'CI failures only',
            policy: { ...defaultAutopilotPolicy('safe'), ciWake: 'failures' },
            mode: 'autopilot',
        },
        { name: 'Manual defaults', policy: defaultAutopilotPolicy('off'), mode: 'default' },
        {
            name: 'implicit Manual CI default',
            policy: { ...defaultAutopilotPolicy('off'), ciWake: undefined },
            mode: 'default',
        },
    ] as const)(
        'keeps the selected Agent mode restrictions when the daemon needs an update ($name)',
        async ({ policy, mode }) => {
            const { fetchImpl, calls } = scriptedFetch([
                json(
                    {
                        ok: false,
                        requestId: 'create-2',
                        error: {
                            code: 'invalid',
                            message: 'The command is not valid',
                            details: [
                                {
                                    path: 'autopilotPolicy',
                                    message:
                                        policy.ciWake === undefined
                                            ? 'Unrecognized key: "continueTasks"'
                                            : 'Unrecognized keys: "continueTasks", "ciWake"',
                                },
                            ],
                        },
                    },
                    400
                ),
            ]);
            const transport = new TestHttpTransport({ url: 'http://d', token: 't', fetch: fetchImpl });

            const result = await transport.command({
                type: 'chat.create',
                projectId: 'p1',
                requestId: 'create-2',
                mode,
                autopilotPolicy: policy,
            });

            expect({ result, attempts: calls.length }).toMatchObject({
                result: {
                    ok: false,
                    requestId: 'create-2',
                    error: { code: 'unavailable', details: { reason: 'unsupported' } },
                },
                attempts: 1,
            });
        }
    );

    it('returns the original refusal when a new chat has another invalid field', async () => {
        const requestId = 'create-3';
        const refused = {
            ok: false,
            requestId,
            error: {
                code: 'invalid',
                message: 'The command is not valid',
                details: [
                    { path: 'projectId', message: 'Invalid project ID' },
                    { path: 'autopilotPolicy', message: 'Unrecognized keys: "continueTasks", "ciWake"' },
                ],
            },
        };
        const { fetchImpl, calls } = scriptedFetch([json(refused, 400)]);
        const transport = new TestHttpTransport({ url: 'http://d', token: 't', fetch: fetchImpl });

        const result = await transport.command({
            type: 'chat.create',
            requestId,
            projectId: '',
            autopilotPolicy: defaultAutopilotPolicy('safe'),
        });

        expect({ result, attempts: calls.length }).toEqual({ result: refused, attempts: 1 });
    });

    it.each([
        { error: 'invalid', message: 'This daemon request body is not supported' },
        { ok: false, error: { code: 'invalid', message: 'This daemon request body is not supported' } },
    ])('sends normally when an older remote tunnel refuses the optional idle threshold (%j)', async refusal => {
        const command = { type: 'chat.send', chatId: 'c1', text: 'Continue', requestId: 'idle-refresh-1' } as const;
        const accepted = { ok: true, requestId: command.requestId, data: {} };
        const { fetchImpl, calls } = scriptedFetch([json(refusal, 400), json(accepted)]);
        const transport = new TestHttpTransport({ url: 'http://d', token: 't', fetch: fetchImpl });

        await expect(transport.command({ ...command, idleContextThreshold: 200_000 })).resolves.toEqual(accepted);
        expect(calls.map(call => JSON.parse(String(call.init.body)))).toEqual([
            { ...command, idleContextThreshold: 200_000 },
            command,
        ]);
    });

    it('sends an edited message to the end of the queue when an older remote tunnel refuses its place', async () => {
        const command = { type: 'chat.send', chatId: 'c1', text: 'Edited', requestId: 'edit-1' } as const;
        const refusal = { error: 'invalid', message: 'This daemon request body is not supported' };
        const accepted = { ok: true, requestId: command.requestId, data: {} };
        const { fetchImpl, calls } = scriptedFetch([json(refusal, 400), json(refusal, 400), json(accepted)]);
        const transport = new TestHttpTransport({ url: 'http://d', token: 't', fetch: fetchImpl });

        await expect(
            transport.command({ ...command, queueAfter: ['q1'], idleContextThreshold: 200_000 })
        ).resolves.toEqual(accepted);
        expect(calls.map(call => JSON.parse(String(call.init.body)))).toEqual([
            { ...command, queueAfter: ['q1'], idleContextThreshold: 200_000 },
            { ...command, idleContextThreshold: 200_000 },
            command,
        ]);
    });

    it('reuses a caller-supplied request id after the caller restarts', async () => {
        const answer = (call: FetchCall) =>
            json({ ok: true, requestId: JSON.parse(String(call.init.body)).requestId, data: {} });
        const { fetchImpl, calls } = scriptedFetch([answer, answer]);
        const command = { ...rename, requestId: 'persisted-request-1' };
        await new TestHttpTransport({ url: 'http://d', token: 't', fetch: fetchImpl }).command(command);
        await new TestHttpTransport({ url: 'http://d', token: 't', fetch: fetchImpl }).command(command);
        expect(calls.map(call => JSON.parse(String(call.init.body)).requestId)).toEqual([
            'persisted-request-1',
            'persisted-request-1',
        ]);
    });

    it('uses a new request id for a new command', async () => {
        const answer = (call: FetchCall) =>
            json({ ok: true, requestId: JSON.parse(String(call.init.body)).requestId, data: {} });
        const { fetchImpl, calls } = scriptedFetch([answer, answer]);
        const transport = new TestHttpTransport({ url: 'http://d', token: 't', fetch: fetchImpl });

        await transport.command(rename);
        await transport.command(rename);

        expect(new Set(calls.map(call => JSON.parse(String(call.init.body)).requestId)).size).toBe(2);
    });

    it('sends project.add with backend over HTTP instead of the interactive socket for fresh Space authorization', async () => {
        const { open, sockets } = scriptedSockets();
        const { fetchImpl, calls } = scriptedFetch([
            call => json({ ok: true, requestId: JSON.parse(String(call.init.body)).requestId, data: {} }),
        ]);
        const transport = new HttpTransport({
            url: 'http://daemon',
            token: 'secret',
            isLocal: false,
            fetch: fetchImpl,
            openSocket: open,
        });
        try {
            const result = await transport.command({
                type: 'project.add',
                name: 'Linked',
                backend: { backendId: 'b_1', spaceId: 'spc_1' },
                requestId: 'dr1-http-1',
            });
            expect(result).toMatchObject({ ok: true, requestId: 'dr1-http-1' });
            expect(calls).toHaveLength(1);
            expect(calls[0]!.url).toBe('http://daemon/v1/commands');
            expect(sockets).toHaveLength(0);
        } finally {
            transport.close();
        }
    });

    it('routes desktop-proxy turn launches over HTTP only when workspaceTurnPinning is enabled, keeping older shells, local, cloud-web, and other commands on the interactive socket', async () => {
        const proxySockets = scriptedSockets();
        const proxyHttp = scriptedFetch([
            call => json({ ok: true, requestId: JSON.parse(String(call.init.body)).requestId, data: {} }),
            call => json({ ok: true, requestId: JSON.parse(String(call.init.body)).requestId, data: {} }),
            call => json({ ok: true, requestId: JSON.parse(String(call.init.body)).requestId, data: {} }),
        ]);
        const desktopProxy = new HttpTransport({
            url: 'http://127.0.0.1:4310',
            token: 'secret',
            isLocal: false,
            workspaceTurnPinning: true,
            fetch: proxyHttp.fetchImpl,
            openSocket: proxySockets.open,
        });
        try {
            await expect(
                desktopProxy.command({ type: 'chat.send', chatId: 'cht_1', text: 'hello', requestId: 'req_send' })
            ).resolves.toMatchObject({ ok: true, requestId: 'req_send' });
            await expect(
                desktopProxy.command({
                    type: 'chat.edit',
                    chatId: 'cht_1',
                    itemId: 'itm_1',
                    text: 'edited',
                    requestId: 'req_edit',
                })
            ).resolves.toMatchObject({ ok: true, requestId: 'req_edit' });
            await expect(
                desktopProxy.command({
                    type: 'chat.sendQueued',
                    chatId: 'cht_1',
                    itemId: 'itm_2',
                    requestId: 'req_queued',
                })
            ).resolves.toMatchObject({ ok: true, requestId: 'req_queued' });
            expect(proxyHttp.calls.map(c => c.url)).toEqual([
                'http://127.0.0.1:4310/v1/commands',
                'http://127.0.0.1:4310/v1/commands',
                'http://127.0.0.1:4310/v1/commands',
            ]);
            expect(proxySockets.sockets).toHaveLength(0);

            // Non-turn commands on desktop-proxy stay on the interactive socket.
            const renamePending = desktopProxy.command({
                type: 'chat.rename',
                chatId: 'cht_1',
                title: 'New',
                requestId: 'req_rename',
            });
            await vi.waitFor(() => expect(proxySockets.sockets).toHaveLength(1));
            proxySockets.sockets[0]!.ready();
            const frame = proxySockets.sockets[0]!.sent.find(f => f.type === 'request')!;
            expect(frame.path).toBe('/v1/commands');
            proxySockets.sockets[0]!.reply({
                type: 'response',
                id: frame.id,
                status: 200,
                body: { ok: true, requestId: 'req_rename', data: {} },
            });
            await expect(renamePending).resolves.toMatchObject({ ok: true, requestId: 'req_rename' });
            expect(proxyHttp.calls).toHaveLength(3);
        } finally {
            desktopProxy.close();
        }

        // Omitted workspaceTurnPinning (older shell / legacy desktop-proxy), local, and cloud-web keep chat.send on the interactive socket.
        for (const mode of [
            { isLocal: false },
            { isLocal: true, workspaceTurnPinning: true },
            { isLocal: false, backendTunnel: true, workspaceTurnPinning: true },
        ] as const) {
            const { open, sockets } = scriptedSockets();
            const { fetchImpl, calls } = scriptedFetch([]);
            const transport = new HttpTransport({
                url: 'http://daemon',
                token: 'secret',
                ...mode,
                fetch: fetchImpl,
                openSocket: open,
            });
            try {
                const pending = transport.command({
                    type: 'chat.send',
                    chatId: 'cht_1',
                    text: 'hello',
                    requestId: 'req_ws',
                });
                await vi.waitFor(() => expect(sockets).toHaveLength(1));
                sockets[0]!.ready();
                const frame = sockets[0]!.sent.find(f => f.type === 'request')!;
                expect(frame.path).toBe('/v1/commands');
                sockets[0]!.reply({
                    type: 'response',
                    id: frame.id,
                    status: 200,
                    body: { ok: true, requestId: 'req_ws', data: {} },
                });
                await expect(pending).resolves.toMatchObject({ ok: true, requestId: 'req_ws' });
                expect(calls).toHaveLength(0);
            } finally {
                transport.close();
            }
        }
    });

    it('offers the developer tools on a direct connection, and elsewhere only where the device lists them', () => {
        const all = ['tools-get', 'tools-install', 'tools-ignore'];
        const address = { url: 'http://127.0.0.1:4311', token: 'secret' };
        const offers = (options: Partial<ConstructorParameters<typeof HttpTransport>[0]>) => {
            const transport = new HttpTransport({ ...address, ...options });
            const before = transport.capabilities.deviceTools;
            const { url: _url, token: _token, ...kept } = options;
            transport.setAddress({ url: 'http://127.0.0.1:4312', token: 'next', ...kept });
            const after = transport.capabilities.deviceTools;
            transport.close();
            return [before, after];
        };

        expect(offers({})).toEqual([true, true]);
        expect(offers({ isLocal: false })).toEqual([true, true]);
        expect(offers({ isLocal: false, workspaceOperations: all })).toEqual([true, true]);
        expect(offers({ isLocal: false, workspaceOperations: all.slice(1) })).toEqual([false, false]);
        expect(offers({ isLocal: false, backendTunnel: true })).toEqual([false, false]);
    });

    it('negotiates workspace commands again when a relay address changes', () => {
        const address = { url: 'http://127.0.0.1:4311', token: 'secret' };
        const direct = new HttpTransport(address);
        const relay = new HttpTransport({ ...address, backendTunnel: true });
        try {
            expect(direct.capabilities.runConcurrencySettings).toBeUndefined();
            expect(relay.capabilities.runConcurrencySettings).toBe(false);
            expect(direct.capabilities.ciDismiss).toBeUndefined();
            expect(relay.capabilities.ciDismiss).toBe(false);

            relay.setAddress({ ...address, workspaceRevision: 11 });
            expect(relay.capabilities.ciDismiss).toBe(true);
            relay.setAddress({ ...address, workspaceRevision: 10 });
            expect(relay.capabilities.ciDismiss).toBe(false);
            expect(relay.capabilities.runConcurrencySettings).toBe(true);
            relay.setAddress({ ...address, workspaceRevision: 9 });
            expect(relay.capabilities.runConcurrencySettings).toBe(false);
            relay.setAddress({ ...address, workspaceRevision: 10 });
            relay.setAddress(address);
            expect(relay.capabilities.runConcurrencySettings).toBe(false);
        } finally {
            direct.close();
            relay.close();
        }
    });

    it('attaches x-clowdy-turn-attempt only when workspaceTurnPinning is enabled, refreshes it via setAddress, and keeps omitted-feature retries and explicit fallbacks clean', async () => {
        const retryHttp = scriptedFetch([
            new Response('bad gateway', { status: 502 }),
            new Response('bad gateway', { status: 502 }),
            call => json({ ok: true, requestId: JSON.parse(String(call.init.body)).requestId, data: {} }),
            new Response('bad gateway', { status: 502 }),
            call => json({ ok: true, requestId: JSON.parse(String(call.init.body)).requestId, data: {} }),
        ]);
        const proxySockets = scriptedSockets();
        const proxy = new HttpTransport({
            url: 'http://127.0.0.1:4310',
            token: 'secret',
            isLocal: false,
            workspaceTurnPinning: true,
            fetch: retryHttp.fetchImpl,
            openSocket: proxySockets.open,
            sleep: async () => undefined,
        });
        try {
            await expect(
                proxy.command({ type: 'chat.send', chatId: 'cht_1', text: 'retry me', requestId: 'req_retry' })
            ).resolves.toMatchObject({ ok: true, requestId: 'req_retry' });
            expect(retryHttp.calls.map(c => new Headers(c.init.headers).get('x-clowdy-turn-attempt'))).toEqual([
                null,
                '2',
                '3',
            ]);
            expect(retryHttp.calls.map(c => JSON.parse(String(c.init.body)).requestId)).toEqual([
                'req_retry',
                'req_retry',
                'req_retry',
            ]);

            // setAddress without workspaceTurnPinning preserves the existing setting.
            proxy.setAddress({ url: 'http://127.0.0.1:4311', token: 'secret-2' });
            await expect(
                proxy.command({ type: 'chat.send', chatId: 'cht_1', text: 'still pinned', requestId: 'req_kept' })
            ).resolves.toMatchObject({ ok: true, requestId: 'req_kept' });
            expect(retryHttp.calls.slice(3).map(c => new Headers(c.init.headers).get('x-clowdy-turn-attempt'))).toEqual(
                [null, '2']
            );
            expect(proxySockets.sockets).toHaveLength(0);

            // setAddress({ workspaceTurnPinning: false }) returns to the original interactive socket path.
            proxy.setAddress({ url: 'http://127.0.0.1:4312', token: 'secret-3', workspaceTurnPinning: false });
            const socketPending = proxy.command({
                type: 'chat.send',
                chatId: 'cht_1',
                text: 'legacy again',
                requestId: 'req_off',
            });
            await vi.waitFor(() => expect(proxySockets.sockets).toHaveLength(1));
            proxySockets.sockets[0]!.ready();
            const frame = proxySockets.sockets[0]!.sent.find(f => f.type === 'request')!;
            proxySockets.sockets[0]!.reply({
                type: 'response',
                id: frame.id,
                status: 200,
                body: { ok: true, requestId: 'req_off', data: {} },
            });
            await expect(socketPending).resolves.toMatchObject({ ok: true, requestId: 'req_off' });
            expect(retryHttp.calls).toHaveLength(5);
        } finally {
            proxy.close();
        }

        // Omitted workspaceTurnPinning on an HTTP-routed desktop-proxy retry (e.g. older shell) never sends x-clowdy-turn-attempt.
        const legacyHttp = scriptedFetch([
            new Response('bad gateway', { status: 502 }),
            call => json({ ok: true, requestId: JSON.parse(String(call.init.body)).requestId, data: {} }),
            new Response('bad gateway', { status: 502 }),
            call => json({ ok: true, requestId: JSON.parse(String(call.init.body)).requestId, data: {} }),
        ]);
        const legacy = new TestHttpTransport({
            url: 'http://127.0.0.1:4310',
            token: 'secret',
            isLocal: false,
            fetch: legacyHttp.fetchImpl,
            sleep: async () => undefined,
        });
        try {
            await expect(
                legacy.command({ type: 'chat.send', chatId: 'cht_1', text: 'older shell', requestId: 'req_legacy' })
            ).resolves.toMatchObject({ ok: true, requestId: 'req_legacy' });
            expect(legacyHttp.calls.map(c => new Headers(c.init.headers).get('x-clowdy-turn-attempt'))).toEqual([
                null,
                null,
            ]);

            // setAddress({ workspaceTurnPinning: true }) enables the retry header on subsequent turns.
            legacy.setAddress({ url: 'http://127.0.0.1:4311', token: 'secret-2', workspaceTurnPinning: true });
            await expect(
                legacy.command({ type: 'chat.send', chatId: 'cht_1', text: 'upgraded', requestId: 'req_upgraded' })
            ).resolves.toMatchObject({ ok: true, requestId: 'req_upgraded' });
            expect(
                legacyHttp.calls.slice(2).map(c => new Headers(c.init.headers).get('x-clowdy-turn-attempt'))
            ).toEqual([null, '2']);
        } finally {
            legacy.close();
        }

        // Explicit fallback after structured unsupported 400 keeps the same requestId without marking it as an automatic retry.
        const fallbackHttp = scriptedFetch([
            json({ error: 'invalid', message: 'This daemon request body is not supported' }, 400),
            call => json({ ok: true, requestId: JSON.parse(String(call.init.body)).requestId, data: {} }),
        ]);
        const proxyFallback = new HttpTransport({
            url: 'http://127.0.0.1:4310',
            token: 'secret',
            isLocal: false,
            workspaceTurnPinning: true,
            fetch: fallbackHttp.fetchImpl,
            sleep: async () => undefined,
        });
        try {
            await expect(
                proxyFallback.command({
                    type: 'chat.send',
                    chatId: 'cht_1',
                    text: 'fallback',
                    requestId: 'req_fallback',
                    idleContextThreshold: 200_000,
                })
            ).resolves.toMatchObject({ ok: true, requestId: 'req_fallback' });
            expect(fallbackHttp.calls.map(c => new Headers(c.init.headers).get('x-clowdy-turn-attempt'))).toEqual([
                null,
                null,
            ]);
            expect(fallbackHttp.calls.map(c => JSON.parse(String(c.init.body)).requestId)).toEqual([
                'req_fallback',
                'req_fallback',
            ]);
        } finally {
            proxyFallback.close();
        }
    });

    it('returns a refusal as a result and does not retry it', async () => {
        const refusal = { ok: false, requestId: 'x', error: { code: 'conflict', message: 'The file changed on disk' } };
        const { fetchImpl, calls } = scriptedFetch([json(refusal, 409)]);
        const transport = new TestHttpTransport({ url: 'http://d', token: 't', fetch: fetchImpl });

        expect(await transport.command(rename)).toEqual(refusal);
        expect(calls).toHaveLength(1);
    });

    it('turns an older remote device refusal into an update message without retrying', async () => {
        const { fetchImpl, calls } = scriptedFetch([
            json({ error: 'invalid', message: 'This daemon request body is not supported' }, 400),
        ]);
        const transport = new TestHttpTransport({
            url: 'http://d',
            token: 't',
            isLocal: false,
            fetch: fetchImpl,
            sleep: async () => undefined,
        });

        const result = await transport.command({ type: 'chat.compact', chatId: 'c1', requestId: 'compact-1' });
        expect(result).toEqual({
            ok: false,
            requestId: 'compact-1',
            error: {
                code: 'unavailable',
                message: 'Update Clowdy on this device to use this feature',
                details: { reason: 'unsupported' },
            },
        });
        expect(calls).toHaveLength(1);
    });

    it('says that a device from before members could push needs an update, and leaves a real refusal alone', async () => {
        const refusal = {
            ok: false,
            error: { code: 'unauthorized', message: 'Only the machine owner can access this endpoint' },
        };
        const failure = async (workspaceRevision: number, act: (transport: HttpTransport) => Promise<unknown>) => {
            const { fetchImpl } = scriptedFetch([json(refusal, 403)]);
            const transport = new TestHttpTransport({
                url: 'http://d',
                token: 't',
                isLocal: false,
                workspaceRevision,
                fetch: fetchImpl,
            });
            return act(transport).then(
                () => undefined,
                (error: TransportError) => error
            );
        };
        const push = (transport: HttpTransport) => transport.pushGit('p1', { folderId: 'f1' });

        const old = await failure(5, push);
        expect(old?.message).toBe('Update Clowdy on this device to use this feature');
        expect(isUnknownRequest(old)).toBe(true);
        expect((await failure(6, push))?.message).toBe(refusal.error.message);
        // Never open to a member: an update would not help.
        const access = await failure(5, transport => transport.getGitHubRepositoryAccess('p1', { folderId: 'f1' }));
        expect(access?.message).toBe(refusal.error.message);
    });

    it('translates an unsupported remote route refusal into an update message while preserving isUnknownRequest', async () => {
        const { fetchImpl } = scriptedFetch([
            json({ error: 'invalid', message: 'This machine does not support this daemon request' }, 400),
        ]);
        const transport = new TestHttpTransport({ url: 'http://d', token: 't', isLocal: false, fetch: fetchImpl });

        let caught: unknown;
        try {
            await transport.getPowerSettings();
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(TransportError);
        expect((caught as TransportError).message).toBe('Update Clowdy on this device to use this feature');
        expect(isUnknownRequest(caught)).toBe(true);
    });

    it('does not resend a 4xx relay refusal that omits requestId', async () => {
        const { fetchImpl, calls } = scriptedFetch([
            json({ error: 'forbidden', message: 'Only the machine owner can run this command' }, 403),
        ]);
        const transport = new TestHttpTransport({
            url: 'http://d',
            token: 't',
            isLocal: false,
            fetch: fetchImpl,
            sleep: async () => undefined,
        });

        const result = await transport.command({
            type: 'project.add',
            name: 'Space',
            requestId: 'add-no-id-1',
        });
        expect(result).toEqual({
            ok: false,
            requestId: 'add-no-id-1',
            error: { code: 'unauthorized', message: 'Only the machine owner can run this command' },
        });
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
            new TestHttpTransport({ url: 'http://d', token: 't', fetch: down.fetchImpl, sleep }).command(rename)
        ).rejects.toThrow('c');
        await expect(
            new TestHttpTransport({ url: 'http://d', token: 't', fetch: html.fetchImpl, sleep }).command(rename)
        ).rejects.toBeInstanceOf(TransportError);
        expect(down.calls).toHaveLength(3);
        expect(html.calls).toHaveLength(3);
    });
});

describe('HttpTransport event feed', () => {
    const event = (cursor: number): ClowdyEvent => ({
        cursor,
        at: 0,
        projectId: 'p',
        data: { type: 'notice', level: 'info', text: `n${cursor}` },
    });

    it('follows the feed on the background socket from the cursor, and resumes from the last applied one after a drop', async () => {
        vi.useFakeTimers();
        try {
            const { open, sockets } = scriptedSockets();
            const transport = new HttpTransport({ url: 'http://daemon', token: 'secret', openSocket: open });
            const cursors: number[] = [];
            const statuses: FeedStatus[] = [];
            const stop = transport.subscribe(
                10,
                received => cursors.push(received.cursor),
                status => statuses.push(status)
            );

            expect(sockets).toHaveLength(1);
            expect(sockets[0]!.url).toBe('ws://daemon/v1/interactive?protocol=2');
            sockets[0]!.ready();
            const subscribe = sockets[0]!.sent[0]!;
            expect(subscribe).toMatchObject({ type: 'subscribe', cursor: 10, id: expect.stringMatching(/^bg\./) });
            sockets[0]!.reply({ type: 'subscribed', id: subscribe.id, cursor: 10 });
            sockets[0]!.reply({ type: 'event', id: subscribe.id, event: event(11) });
            sockets[0]!.reply({ type: 'event', id: subscribe.id, event: event(12) });
            sockets[0]!.drop();
            expect(statuses).toEqual(['connected', 'reconnecting']);

            await vi.advanceTimersByTimeAsync(500);
            expect(sockets).toHaveLength(2);
            sockets[1]!.ready();
            expect(sockets[1]!.sent[0]).toMatchObject({ type: 'subscribe', cursor: 12 });
            sockets[1]!.reply({ type: 'subscribed', id: sockets[1]!.sent[0]!.id, cursor: 12 });
            // A repeat of an applied event is skipped.
            sockets[1]!.reply({ type: 'event', id: sockets[1]!.sent[0]!.id, event: event(12) });
            sockets[1]!.reply({ type: 'event', id: sockets[1]!.sent[0]!.id, event: event(13) });
            expect(cursors).toEqual([11, 12, 13]);
            expect(statuses).toEqual(['connected', 'reconnecting', 'connected']);

            stop();
            expect(sockets[1]!.sent.at(-1)).toMatchObject({ type: 'unsubscribe', id: sockets[1]!.sent[0]!.id });
        } finally {
            vi.useRealTimers();
        }
    });

    it('asks for a full resync, and ends the subscription, when the daemon cannot go on from the cursor', () => {
        const { open, sockets } = scriptedSockets();
        const transport = new HttpTransport({ url: 'http://daemon', token: 'secret', openSocket: open });
        const statuses: FeedStatus[] = [];
        transport.subscribe(
            5,
            () => undefined,
            status => statuses.push(status)
        );
        sockets[0]!.ready();
        sockets[0]!.reply({
            type: 'resync',
            id: sockets[0]!.sent[0]!.id,
            details: { reason: 'pruned', cursor: 5, head: 90, oldest: 40 },
        });
        sockets[0]!.drop();

        expect(statuses).toEqual(['resync']);
    });

    it('goes on with the next event when a handler throws', () => {
        const { open, sockets } = scriptedSockets();
        const transport = new HttpTransport({ url: 'http://daemon', token: 'secret', openSocket: open });
        const seen: number[] = [];
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            transport.subscribe(
                0,
                received => {
                    seen.push(received.cursor);
                    if (received.cursor === 2) throw new Error('bug in a handler');
                },
                () => undefined
            );
            sockets[0]!.ready();
            const id = sockets[0]!.sent[0]!.id;
            for (const cursor of [1, 2, 3]) sockets[0]!.reply({ type: 'event', id, event: event(cursor) });

            expect(seen).toEqual([1, 2, 3]);
            expect(error).toHaveBeenCalledTimes(1);
        } finally {
            error.mockRestore();
        }
    });

    it('reopens the Git socket at a replaced daemon and does not share a read from its previous address', async () => {
        const { open, sockets } = scriptedSockets();
        const transport = new HttpTransport({ url: 'http://daemon', token: 'secret', openSocket: open });
        const place = { folderId: 'f', workspaceId: 'w' };
        const previous = transport.getGitStatus('p', place);
        const previousRejected = expect(previous).rejects.toMatchObject({ outcome: 'unknown' });
        try {
            sockets[0]!.ready();
            transport.setAddress({ url: 'http://new-daemon', token: 'new-secret' });
            const refreshed = transport.getGitStatus('p', place);
            expect(sockets[0]!.readyState).toBe(3);
            expect(sockets).toHaveLength(2);
            const git = sockets[1]!;
            expect(git.url).toBe('ws://new-daemon/v1/interactive?protocol=2');
            git.ready();
            expect(git.sent[0]).toMatchObject({
                lane: 'interactive',
                path: '/v1/projects/p/git/status?folderId=f&workspaceId=w',
            });
            git.reply({ type: 'response', id: git.sent[0]!.id, status: 200, body: { isRepository: false } });
            expect(await refreshed).toEqual({ isRepository: false });
            await previousRejected;
        } finally {
            transport.close();
        }
        expect(sockets[1]!.readyState).toBe(3);
    });

    it('loads commands, files, chat and local Git while pull request reads wait', async () => {
        const { open, sockets } = scriptedSockets();
        const transport = new HttpTransport({ url: 'http://daemon', token: 'secret', openSocket: open });
        const place = { folderId: 'f', workspaceId: 'w' };
        transport.subscribe(
            0,
            () => undefined,
            () => undefined
        );
        const servers = transport.listServers('p', place);
        const files = transport.fileSystem('p', place.folderId, place.workspaceId).list('.clowdy', 1);
        const snapshot = transport.getRootSnapshot();
        const access = transport.getGitHubRepositoryAccess('p', place);
        const pullRequests = transport.getGitBranchPullRequests('p', place.folderId, 'feature');
        const currentPullRequest = transport.getGitPullRequest('p', place);
        const status = transport.getGitStatus('p', place);
        const changes = transport.getGitChanges('p', place, 'all');

        try {
            expect(sockets).toHaveLength(2);
            for (const socket of sockets) socket.ready();
            const [background, foreground] = sockets as [ScriptedSocket, ScriptedSocket];
            const git = {
                sent: background.sent.filter(frame => frame.path?.includes('/git/')),
                reply: background.reply.bind(background),
            };
            expect(
                background.sent
                    .filter(frame => !frame.path?.includes('/git/'))
                    .map(frame => [frame.type, frame.lane, frame.path])
            ).toEqual([
                ['subscribe', undefined, undefined],
                ['request', 'background', '/v1/servers?folderId=f&workspaceId=w&projectId=p'],
                ['request', 'background', '/v1/projects/p/fs/list?folderId=f&workspaceId=w&path=.clowdy&depth=1'],
            ]);
            expect(foreground.sent.map(frame => [frame.type, frame.lane, frame.path])).toEqual([
                ['request', 'interactive', '/v1/snapshot'],
            ]);
            expect(git.sent.map(frame => [frame.lane, frame.path, frame.timeoutMs])).toEqual([
                ['interactive', '/v1/projects/p/git/status?folderId=f&workspaceId=w', 30000],
                ['interactive', '/v1/projects/p/git/changes?folderId=f&workspaceId=w&scope=all', 30000],
                ['background', '/v1/projects/p/git/github-access?folderId=f&workspaceId=w', 30000],
                ['background', '/v1/projects/p/git/pull-requests?folderId=f&branch=feature', 180000],
                ['background', '/v1/projects/p/git/pull-request?folderId=f&workspaceId=w', 180000],
            ]);
            // The provider requests are still pending while the other reads finish.
            foreground.reply({
                type: 'response',
                id: foreground.sent[0]!.id,
                status: 200,
                body: { cursor: 3, projects: [] },
            });
            git.reply({ type: 'response', id: git.sent[0]!.id, status: 200, body: { isRepository: false } });
            git.reply({ type: 'response', id: git.sent[1]!.id, status: 200, body: { isRepository: false } });
            background.reply({
                type: 'response',
                id: background.sent.find(frame => frame.path?.startsWith('/v1/servers?'))!.id,
                status: 200,
                body: { servers: [], problems: [] },
            });
            background.reply({
                type: 'response',
                id: background.sent.find(frame => frame.path?.includes('/fs/list?'))!.id,
                status: 200,
                body: [],
            });
            expect(await Promise.all([snapshot, status, changes, servers, files])).toEqual([
                { cursor: 3, projects: [] },
                { isRepository: false },
                { isRepository: false },
                { servers: [], problems: [] },
                [],
            ]);
            git.reply({ type: 'response', id: git.sent[2]!.id, status: 200, body: { state: 'not_github' } });
            git.reply({
                type: 'response',
                id: git.sent[3]!.id,
                status: 200,
                body: { branch: 'feature', access: { state: 'not_github' }, pullRequests: [] },
            });
            git.reply({ type: 'response', id: git.sent[4]!.id, status: 200, body: { isRepository: false } });
            expect(await Promise.all([access, pullRequests, currentPullRequest])).toEqual([
                { state: 'not_github' },
                { branch: 'feature', access: { state: 'not_github' }, pullRequests: [] },
                { isRepository: false },
            ]);
        } finally {
            void Promise.allSettled([
                servers,
                files,
                snapshot,
                access,
                pullRequests,
                currentPullRequest,
                status,
                changes,
            ]);
            transport.close();
        }
    });
});

describe('history recovery', () => {
    it('passes the opaque history cursor and preserves journal reset responses', async () => {
        const result = { changes: [], cursor: 'epoch:5', more: false, reset: [] };
        const { fetchImpl, calls } = scriptedFetch([json(result)]);
        const transport = new TestHttpTransport({ url: 'http://daemon', token: 'secret', fetch: fetchImpl });
        expect(await transport.getHistoryChanges('run', 'epoch:4')).toEqual(result);
        expect(calls[0].url).toBe('http://daemon/v1/runs/run/items?history=changes&cursor=epoch%3A4');
    });

    it('passes the exclusive older boundary and preserves the server page', async () => {
        const { fetchImpl, calls } = scriptedFetch([json({ items: [], before: 20 })]);
        const transport = new TestHttpTransport({ url: 'http://daemon', token: 'secret', fetch: fetchImpl });
        expect(await transport.getHistory('run', 40)).toEqual({ items: [], before: 20 });
        expect(calls[0].url).toBe('http://daemon/v1/runs/run/items?history=page&before=40');
    });
});

describe('HttpTransport over the interactive socket', () => {
    function setup() {
        const { open, sockets } = scriptedSockets();
        const http: FetchCall[] = [];
        const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
            http.push({ url: String(input), init });
            return json({ over: 'http' });
        }) as typeof fetch;
        const transport = new HttpTransport({
            url: 'http://daemon',
            token: 'secret',
            fetch: fetchImpl,
            openSocket: open,
            sleep: async () => undefined,
        });
        return { transport, sockets, http };
    }

    it('lets GitLab setup and account reads wait for the remote host', async () => {
        const { transport, sockets } = setup();
        const setupRead = transport.getGitLabSetup();
        const accountRead = transport.getGitLabAccount('git.example.org');
        try {
            for (const socket of sockets) socket.ready();
            const sent = sockets.flatMap(socket => socket.sent.map(frame => ({ socket, frame })));
            expect(sent.map(({ frame }) => [frame.path, frame.timeoutMs])).toEqual([
                ['/v1/gitlab', 180000],
                ['/v1/git/gitlab/account?host=git.example.org', 180000],
            ]);
            for (const { socket, frame } of sent) {
                socket.reply({ type: 'response', id: frame.id, status: 200, body: {} });
            }
            await Promise.all([setupRead, accountRead]);
        } finally {
            void Promise.allSettled([setupRead, accountRead]);
            transport.close();
        }
    });

    it('lets a new chat pull request read bypass an in-flight older snapshot', async () => {
        const { transport, sockets } = setup();
        const older = transport.getChatPullRequests('p', 'c');
        const newer = transport.getChatPullRequests('p', 'c');
        try {
            for (const socket of sockets) socket.ready();
            const sent = sockets.flatMap(socket => socket.sent.map(frame => ({ socket, frame })));
            expect(sent.map(({ frame }) => [frame.path, frame.timeoutMs])).toEqual([
                ['/v1/projects/p/chats/c/pull-requests', 180000],
                ['/v1/projects/p/chats/c/pull-requests', 180000],
            ]);
            for (const { socket, frame } of sent) {
                socket.reply({ type: 'response', id: frame.id, status: 200, body: { items: [] } });
            }
            await Promise.all([older, newer]);
        } finally {
            void Promise.allSettled([older, newer]);
            transport.close();
        }
    });

    it('sends a write once: a socket that closes before the answer leaves it unknown', async () => {
        const { transport, sockets, http } = setup();
        const commit = transport.commitGit('p', { folderId: 'f' }, ['a.ts'], 'x');
        sockets[0]!.ready();
        expect(sockets[0]!.sent).toHaveLength(1);
        sockets[0]!.drop(1006);

        await expect(commit).rejects.toMatchObject({ code: 'disconnected', outcome: 'unknown' });
        expect(sockets).toHaveLength(1);
        expect(http).toEqual([]);
    });

    it('retries a command after a lost answer with the same request id, which the daemon deduplicates', async () => {
        const { transport, sockets } = setup();
        const result = transport.command({ type: 'chat.rename', chatId: 'c1', title: 'x' });
        sockets[0]!.ready();
        const first = sockets[0]!.sent[0]!;
        sockets[0]!.drop(1006);
        await vi.waitFor(() => expect(sockets).toHaveLength(2));
        sockets[1]!.ready();
        const second = sockets[1]!.sent[0]!;
        expect(second.body.requestId).toBe(first.body.requestId);
        expect(second.lane).toBe('control');
        sockets[1]!.reply({
            type: 'response',
            id: second.id,
            status: 200,
            body: { ok: true, requestId: first.body.requestId, data: {} },
        });

        expect(await result).toMatchObject({ ok: true, requestId: first.body.requestId });
    });

    it('repeats a read over HTTP when its answer was too large for the socket', async () => {
        const { transport, sockets, http } = setup();
        const snapshot = transport.getRootSnapshot();
        sockets[0]!.ready();
        sockets[0]!.reply({
            type: 'error',
            id: sockets[0]!.sent[0]!.id,
            code: 'response_too_large',
            message: 'The answer is too large for the socket',
            outcome: 'completed',
        });

        expect(await snapshot).toEqual({ over: 'http' });
        expect(http.map(call => call.url)).toEqual(['http://daemon/v1/snapshot']);
        expect(new Headers(http[0]!.init.headers).get('authorization')).toBe('Bearer secret');
    });

    it('sends a body too large for one frame over HTTP, as the contract says', async () => {
        const { transport, sockets, http } = setup();
        const query = 'x'.repeat(1024 * 1024);

        await transport.replaceAnnotationDraftState('p', 'd', { revision: 1, annotations: [{ note: query } as never] });
        expect(sockets).toHaveLength(0);
        expect(http.map(call => [call.url, call.init.method])).toEqual([
            ['http://daemon/v1/projects/p/annotation-draft-state?draftId=d', 'PUT'],
        ]);
    });

    it('keeps the health probe, downloads and backend pairing on HTTP', async () => {
        const { transport, sockets, http } = setup();
        await transport.getHealth();
        await transport.getAttachment('p', 'a');
        await transport.getBackendWorker();

        expect(sockets).toHaveLength(0);
        expect(http.map(call => new URL(call.url).pathname)).toEqual([
            '/v1/health',
            '/v1/projects/p/attachments/a',
            '/v1/backend-worker',
        ]);
    });

    it('sends physical confirmation requests directly over the local daemon HTTP connection', async () => {
        const { transport, sockets, http } = setup();
        await transport.listPhysicalClientTrustRequests('backend/test');
        await transport.showPhysicalClientTrustCode('backend/test', 'request-test', true);

        expect(sockets).toHaveLength(0);
        expect(http.map(call => new URL(call.url).pathname)).toEqual([
            '/v1/backend-worker/client-trust/backend%2Ftest',
            '/v1/backend-worker/client-trust/backend%2Ftest/code',
        ]);
        expect(http[1]?.init).toMatchObject({ method: 'POST', body: '{"requestId":"request-test","ifUnissued":true}' });
    });

    it.each([{ isLocal: false }, { backendTunnel: true }])(
        'refuses physical confirmation through a remote transport (%j)',
        async options => {
            const fetchImpl = vi.fn<typeof fetch>();
            const { open, sockets } = scriptedSockets();
            const remote = new HttpTransport({
                url: 'http://daemon',
                token: 'secret',
                fetch: fetchImpl,
                openSocket: open,
                ...options,
            });

            await expect(remote.listPhysicalClientTrustRequests('backend')).rejects.toMatchObject({ status: 403 });
            await expect(remote.showPhysicalClientTrustCode('backend', 'request')).rejects.toMatchObject({
                status: 403,
            });
            expect(fetchImpl).not.toHaveBeenCalled();
            expect(sockets).toHaveLength(0);
        }
    );

    it('gives a route refusal on the socket the same error as over HTTP', async () => {
        const { transport, sockets } = setup();
        const detail = transport.getProjectSnapshot('p1');
        sockets[0]!.ready();
        sockets[0]!.reply({
            type: 'response',
            id: sockets[0]!.sent[0]!.id,
            status: 404,
            body: { ok: false, error: { code: 'not_found', message: 'No project' } },
        });

        await expect(detail).rejects.toMatchObject({ status: 404 });
    });
});

describe('HTTP descriptor propagation', () => {
    it.each([false, true])('preserves validated metadata from nested=%s error envelopes', async nested => {
        const messageDescriptor = { key: 'daemon_provider_start', values: { name: 'Codex' } };
        const error = { message: 'English fallback', messageDescriptor, details: { reason: 'auth' } };
        const { fetchImpl } = scriptedFetch([json(nested ? { error } : error, 403)]);
        const transport = new TestHttpTransport({ url: 'http://d', token: 't', fetch: fetchImpl });
        await expect(transport.getRootSnapshot()).rejects.toMatchObject({
            message: error.message,
            messageDescriptor,
            details: error.details,
            status: 403,
        });
    });
});

describe('HttpTransport over backend tunnel', () => {
    it('strips the tunnel base path from interactive socket paths and uses x-clowdy-backend-protocol', async () => {
        const { open, sockets } = scriptedSockets();
        const { calls, fetchImpl } = scriptedFetch([json({ ok: true, protocol: 2 }), json({ projects: [] })]);
        const transport = new TestHttpTransport({
            url: 'https://cloud.clowdy.app/v1/machines/m_1/daemon',
            token: 'session-token-1',
            isLocal: false,
            backendTunnel: true,
            fetch: fetchImpl,
            openSocket: open,
        });

        try {
            expect(transport.isLocal).toBe(false);
            await transport.getHealth();
            expect(calls[0]!.url).toBe('https://cloud.clowdy.app/v1/machines/m_1/daemon/v1/health');
            const healthHeaders = new Headers(calls[0]!.init.headers);
            expect(healthHeaders.get('authorization')).toBe('Bearer session-token-1');
            expect(healthHeaders.get('x-clowdy-backend-protocol')).toBe('1');
            expect(healthHeaders.get('x-clowdy-protocol')).toBeNull();

            const projectsPromise = transport.getProjectsInfo();
            expect(sockets).toHaveLength(1);
            expect(sockets[0]!.url).toBe('wss://cloud.clowdy.app/v1/machines/m_1/daemon/v1/interactive?protocol=2');
            expect(sockets[0]!.protocols).toEqual(['clowdy.interactive.v1', terminalTokenProtocol('session-token-1')]);
            sockets[0]!.ready();
            expect(sockets[0]!.sent[0]).toMatchObject({
                lane: 'background',
                method: 'GET',
                path: '/v1/projects/info',
            });
            sockets[0]!.reply({ type: 'response', id: sockets[0]!.sent[0]!.id, status: 200, body: [] });
            expect(await projectsPromise).toEqual([]);

            transport.setToken('session-token-2');
            // Existing background socket stays open instead of being reset on token rotation.
            expect(sockets[0]!.closedWith).toBeUndefined();
            const gitPromise = transport.getGitStatus('p1', { folderId: 'f1' });
            expect(sockets).toHaveLength(1);
            expect(sockets[0]!.closedWith).toBeUndefined();
            expect(sockets[0]!.sent[1]).toMatchObject({
                lane: 'interactive',
                path: '/v1/projects/p1/git/status?folderId=f1',
            });
            sockets[0]!.reply({
                type: 'response',
                id: sockets[0]!.sent[1]!.id,
                status: 200,
                body: { isRepository: false },
            });
            expect(await gitPromise).toEqual({ isRepository: false });
        } finally {
            transport.close();
        }
    });

    it('refreshes an expired bearer token once on HTTP 401 without dropping open sockets', async () => {
        const { open, sockets } = scriptedSockets();
        let activeToken = 'expired-token';
        const refreshToken = vi.fn(async () => {
            activeToken = 'fresh-token';
            return activeToken;
        });
        const fetchImpl: typeof fetch = vi.fn(async (_input, init) => {
            const auth = new Headers(init?.headers).get('authorization');
            if (auth === 'Bearer expired-token') return new Response(null, { status: 401 });
            return json({ ok: true, protocol: 2 });
        });
        const transport = new TestHttpTransport({
            url: 'https://cloud.clowdy.app/v1/machines/m_1/daemon',
            token: activeToken,
            isLocal: false,
            backendTunnel: true,
            refreshToken,
            fetch: fetchImpl,
            openSocket: open,
        });

        try {
            transport.subscribe(
                0,
                () => undefined,
                () => undefined
            );
            expect(sockets).toHaveLength(1);
            sockets[0]!.ready();
            await expect(transport.getHealth()).resolves.toMatchObject({ ok: true });
            expect(refreshToken).toHaveBeenCalledTimes(1);
            expect(sockets[0]!.closedWith).toBeUndefined();
        } finally {
            transport.close();
        }
    });

    it('skips redundant refreshToken when a late 401 belongs to an already-rotated bearer token', async () => {
        let releaseLate!: (response: Response) => void;
        const lateGate = new Promise<Response>(resolve => {
            releaseLate = resolve;
        });
        let firstCall = true;
        const refreshToken = vi.fn(async () => 'fresh-token');
        const fetchImpl: typeof fetch = vi.fn(async (_input, init) => {
            const auth = new Headers(init?.headers).get('authorization');
            if (auth === 'Bearer expired-token') {
                if (firstCall) {
                    firstCall = false;
                    return new Response(null, { status: 401 });
                }
                return lateGate;
            }
            return json({ ok: true, protocol: 2 });
        });
        const transport = new TestHttpTransport({
            url: 'https://cloud.clowdy.app/v1/machines/m_1/daemon',
            token: 'expired-token',
            isLocal: false,
            backendTunnel: true,
            refreshToken,
            fetch: fetchImpl,
        });

        try {
            const first = transport.getHealth();
            const late = transport.getHealth();
            await expect(first).resolves.toMatchObject({ ok: true });
            expect(refreshToken).toHaveBeenCalledTimes(1);

            // Second request started with expired-token and returns 401 after token already rotated to fresh-token.
            releaseLate(new Response(null, { status: 401 }));
            await expect(late).resolves.toMatchObject({ ok: true });
            expect(refreshToken).toHaveBeenCalledTimes(1);
        } finally {
            transport.close();
        }
    });

    it('asks Cloud for a light snapshot over HTTP, and for a plain one when the device does not know it', async () => {
        const snapshot = { cursor: 5, runs: [] };
        const paths: string[] = [];
        let known = true;
        const transport = new HttpTransport({
            url: 'https://cloud.clowdy.app/v1/machines/m_1/daemon',
            token: 'session-token-1',
            isLocal: false,
            backendTunnel: true,
            fetch: (async (input: RequestInfo | URL) => {
                const url = new URL(String(input));
                paths.push(url.pathname.split('/daemon')[1]! + url.search);
                return known || !url.search
                    ? Response.json(snapshot)
                    : Response.json(
                          { error: { code: 'invalid', message: 'This daemon request is not supported' } },
                          { status: 400 }
                      );
            }) as typeof fetch,
            openSocket: () => {
                throw new Error('A snapshot does not take the socket');
            },
        });
        const light = '/v1/projects/p1/snapshot?omitTasks=1&omitResults=1';
        const read = () => transport.getProjectSnapshot('p1', { omitTasks: true, omitResults: true });

        try {
            expect(await read()).toEqual(snapshot);
            expect(paths.splice(0)).toEqual([light]);
            known = false;
            expect(await read()).toEqual(snapshot);
            expect(await read()).toEqual(snapshot);
            expect(paths).toEqual([light, '/v1/projects/p1/snapshot', '/v1/projects/p1/snapshot']);
        } finally {
            transport.close();
        }
    });

    it('reads a few snapshots from Cloud at once, and gives up only on one that brings nothing', async () => {
        vi.useFakeTimers();
        const open = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
        const transport = new HttpTransport({
            url: 'https://cloud.clowdy.app/v1/machines/m_1/daemon',
            token: 'session-token-1',
            isLocal: false,
            backendTunnel: true,
            fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
                const id = String(input).split('/').at(-2)!;
                const body = new ReadableStream<Uint8Array>({ start: controller => void open.set(id, controller) });
                init!.signal!.addEventListener('abort', () => open.get(id)!.error(init!.signal!.reason));
                return new Response(body);
            }) as typeof fetch,
        });
        const say = (id: string, text: string) => open.get(id)!.enqueue(new TextEncoder().encode(text));
        const ids = Array.from({ length: HTTP_SNAPSHOTS_AT_ONCE + 2 }, (_, index) => `p${index}`);
        try {
            const reads = ids.map(id =>
                transport.getProjectSnapshot(id).catch((error: TransportError) => error.status)
            );
            await vi.advanceTimersByTimeAsync(0);
            expect([...open.keys()]).toEqual(ids.slice(0, HTTP_SNAPSHOTS_AT_ONCE));

            say('p0', '{"cursor":');
            await vi.advanceTimersByTimeAsync(HTTP_SNAPSHOT_STALL_MS - 1);
            say('p0', '7');
            await vi.advanceTimersByTimeAsync(1);
            // The two that said nothing are over, and the ones that waited took their places.
            expect(await Promise.all(reads.slice(1, HTTP_SNAPSHOTS_AT_ONCE))).toEqual([504, 504]);
            await vi.advanceTimersByTimeAsync(0);
            expect([...open.keys()]).toEqual(ids);

            say('p0', '}');
            open.get('p0')!.close();
            for (const id of ids.slice(HTTP_SNAPSHOTS_AT_ONCE)) {
                say(id, '{"cursor":8}');
                open.get(id)!.close();
            }
            expect(await Promise.all([reads[0], ...reads.slice(HTTP_SNAPSHOTS_AT_ONCE)])).toEqual([
                { cursor: 7 },
                { cursor: 8 },
                { cursor: 8 },
            ]);
            expect(vi.getTimerCount()).toBe(0);
        } finally {
            transport.close();
            vi.useRealTimers();
        }
    });

    it('says that its feed stopped when the device refuses it, until the address changes', () => {
        const { sockets, open } = scriptedSockets();
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const transport = new TestHttpTransport({ url: 'http://daemon', token: 'fixture', openSocket: open });
        try {
            transport.subscribe(
                1,
                () => undefined,
                () => undefined
            );
            sockets[0]!.ready();
            expect(transport.feedStopped).toBe(false);
            sockets[0]!.onclose?.({ code: 1008, reason: 'Refused' });
            expect(transport.feedStopped).toBe(true);
            transport.setAddress({ url: 'http://daemon', token: 'next' });
            expect(transport.feedStopped).toBe(false);
        } finally {
            transport.close();
            vi.restoreAllMocks();
        }
    });

    it('sends PUT /v1/projects/:id/chat-read over the interactive socket and surfaces daemon errors', async () => {
        const { sockets, open } = scriptedSockets();
        const transport = new TestHttpTransport({ url: 'http://daemon', token: 'fixture', openSocket: open });

        try {
            const updated = transport.updateChatReadState('p1', { seedSince: 100, seen: { c1: 'g1' } });
            await vi.waitFor(() => expect(sockets).toHaveLength(1));
            sockets[0]!.ready();
            expect(sockets[0]!.sent[0]).toMatchObject({
                method: 'PUT',
                path: '/v1/projects/p1/chat-read',
                body: { seedSince: 100, seen: { c1: 'g1' } },
            });
            sockets[0]!.reply({
                type: 'response',
                id: sockets[0]!.sent[0]!.id,
                status: 200,
                body: { since: 100, seen: { c1: 'g1' } },
            });
            expect(await updated).toEqual({ since: 100, seen: { c1: 'g1' } });

            const missing = transport.updateChatReadState('p1', { seen: { missing: 'g2' } });
            await vi.waitFor(() => expect(sockets[0]!.sent).toHaveLength(2));
            sockets[0]!.reply({
                type: 'response',
                id: sockets[0]!.sent[1]!.id,
                status: 404,
                body: { error: { code: 'not_found', message: 'Chat not found' } },
            });
            await expect(missing).rejects.toMatchObject({ status: 404, message: 'Chat not found' });
        } finally {
            transport.close();
        }
    });

    it('sends composer-draft and new-chat-draft PUT/DELETE requests over the interactive socket', async () => {
        const { sockets, open } = scriptedSockets();
        const transport = new TestHttpTransport({ url: 'http://daemon', token: 'fixture', openSocket: open });

        try {
            const doc = {
                type: 'doc' as const,
                content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hi' }] }],
            };
            const composerDraft = {
                key: 'question:c1:q1:',
                projectId: 'p1',
                chatId: 'c1',
                doc,
                files: [],
                revision: 1,
                updatedAt: 100,
            };
            const putComposer = transport.upsertComposerDraft('p1', 'question:c1:q1:', {
                chatId: 'c1',
                doc,
                files: [],
            });
            await vi.waitFor(() => expect(sockets).toHaveLength(1));
            sockets[0]!.ready();
            expect(sockets[0]!.sent[0]).toMatchObject({
                method: 'PUT',
                path: '/v1/projects/p1/composer-drafts?key=question%3Ac1%3Aq1%3A',
                body: { chatId: 'c1', doc, files: [] },
            });
            sockets[0]!.reply({ type: 'response', id: sockets[0]!.sent[0]!.id, status: 200, body: composerDraft });
            expect(await putComposer).toEqual(composerDraft);

            const delComposer = transport.deleteComposerDraft('p1', 'question:c1:q1:');
            await vi.waitFor(() => expect(sockets[0]!.sent).toHaveLength(2));
            expect(sockets[0]!.sent[1]).toMatchObject({
                method: 'DELETE',
                path: '/v1/projects/p1/composer-drafts?key=question%3Ac1%3Aq1%3A',
            });
            sockets[0]!.reply({
                type: 'response',
                id: sockets[0]!.sent[1]!.id,
                status: 200,
                body: { ok: true, deleted: true },
            });
            await delComposer;

            const newDraft = {
                id: 'd-1',
                projectId: 'p1',
                folderId: null,
                workspace: null,
                doc,
                files: [],
                attachments: [],
                revision: 2,
                updatedAt: 200,
            };
            const putNew = transport.upsertNewChatDraft('p1', 'd-1', {
                folderId: null,
                workspace: null,
                doc,
                files: [],
                attachments: [],
            });
            await vi.waitFor(() => expect(sockets[0]!.sent).toHaveLength(3));
            expect(sockets[0]!.sent[2]).toMatchObject({
                method: 'PUT',
                path: '/v1/projects/p1/new-chat-drafts/d-1',
            });
            sockets[0]!.reply({ type: 'response', id: sockets[0]!.sent[2]!.id, status: 200, body: newDraft });
            expect(await putNew).toEqual(newDraft);

            const delNew = transport.deleteNewChatDraft('p1', 'd-1');
            await vi.waitFor(() => expect(sockets[0]!.sent).toHaveLength(4));
            expect(sockets[0]!.sent[3]).toMatchObject({
                method: 'DELETE',
                path: '/v1/projects/p1/new-chat-drafts/d-1',
            });
            sockets[0]!.reply({
                type: 'response',
                id: sockets[0]!.sent[3]!.id,
                status: 404,
                body: { error: { code: 'not_found', message: 'Not found' } },
            });
            await expect(delNew).rejects.toMatchObject({ status: 404, message: 'Not found' });
        } finally {
            transport.close();
        }
    });

    it('sends PUT /v1/projects/:id/ui-order over the interactive socket and surfaces daemon errors', async () => {
        const { sockets, open } = scriptedSockets();
        const transport = new TestHttpTransport({ url: 'http://daemon', token: 'fixture', openSocket: open });

        try {
            const payload = {
                worktreeOrder: ['@worktree:fld_1:%2Ftmp%2Fw2', '@worktree:fld_1:%2Ftmp%2Fw1'],
                worktreeCreations: { '@worktree:fld_1:%2Ftmp%2Fw2': { time: 200, chatId: 'c-2' } },
                worktreeMoves: ['@worktree:fld_1:%2Ftmp%2Fw2'],
                chatOrder: ['c-2', 'c-1'],
            };
            const saved = transport.saveProjectUiOrder('p1', payload);
            await vi.waitFor(() => expect(sockets).toHaveLength(1));
            sockets[0]!.ready();
            expect(sockets[0]!.sent[0]).toMatchObject({
                method: 'PUT',
                path: '/v1/projects/p1/ui-order',
                body: payload,
            });
            sockets[0]!.reply({
                type: 'response',
                id: sockets[0]!.sent[0]!.id,
                status: 200,
                body: { ...payload, revision: 3, updatedAt: 500 },
            });
            expect(await saved).toEqual({ ...payload, revision: 3, updatedAt: 500 });

            const missing = transport.saveProjectUiOrder('missing', payload);
            await vi.waitFor(() => expect(sockets[0]!.sent).toHaveLength(2));
            sockets[0]!.reply({
                type: 'response',
                id: sockets[0]!.sent[1]!.id,
                status: 404,
                body: { error: { code: 'not_found', message: 'Project not found' } },
            });
            await expect(missing).rejects.toMatchObject({ status: 404, message: 'Project not found' });
        } finally {
            transport.close();
        }
    });

    it('reconnects a dropped feed subscription immediately when wake() is called', async () => {
        vi.useFakeTimers();
        const { sockets, open } = scriptedSockets();
        const transport = new TestHttpTransport({ url: 'http://daemon', token: 'fixture', openSocket: open });
        const statuses: FeedStatus[] = [];

        try {
            const stop = transport.subscribe(
                0,
                () => undefined,
                status => statuses.push(status)
            );
            expect(sockets).toHaveLength(1);
            sockets[0]!.ready();
            sockets[0]!.reply({ type: 'subscribed', id: sockets[0]!.sent[0]!.id, cursor: 0 });
            sockets[0]!.drop(1006);
            expect(statuses).toEqual(['connected', 'reconnecting']);

            transport.wake();
            expect(sockets).toHaveLength(2);
            sockets[1]!.ready();
            sockets[1]!.reply({ type: 'subscribed', id: sockets[1]!.sent[0]!.id, cursor: 0 });
            expect(statuses).toEqual(['connected', 'reconnecting', 'connected']);
            stop();
        } finally {
            transport.close();
            vi.useRealTimers();
        }
    });

    it('leaves window online and visibilitychange events to the root store wake', () => {
        const fakeWindow = new EventTarget();
        const fakeDocument = Object.assign(new EventTarget(), { visibilityState: 'visible' });
        vi.stubGlobal('window', fakeWindow);
        vi.stubGlobal('document', fakeDocument);

        const { sockets, open } = scriptedSockets();
        const transport = new TestHttpTransport({ url: 'http://daemon', token: 'fixture', openSocket: open });
        const statuses: FeedStatus[] = [];

        try {
            const stop = transport.subscribe(
                0,
                () => undefined,
                status => statuses.push(status)
            );
            expect(sockets).toHaveLength(1);
            sockets[0]!.ready();
            sockets[0]!.reply({ type: 'subscribed', id: sockets[0]!.sent[0]!.id, cursor: 0 });
            sockets[0]!.drop(1006);
            expect(statuses).toEqual(['connected', 'reconnecting']);

            // One listener per window (RootStore.wake), not one per transport: the events alone reconnect nothing here.
            fakeWindow.dispatchEvent(new Event('online'));
            fakeDocument.dispatchEvent(new Event('visibilitychange'));
            expect(sockets).toHaveLength(1);

            transport.wake();
            expect(sockets).toHaveLength(2);
            stop();
        } finally {
            transport.close();
            vi.unstubAllGlobals();
        }
    });
});

describe('an injected network', () => {
    /** Records the sockets the transport opens; none of them ever answers. */
    function recordedSockets() {
        const urls: string[] = [];
        class NativeSocket extends EventTarget {
            readyState = 0;
            constructor(url: string | URL) {
                super();
                urls.push(new URL(url).pathname);
            }
            send() {}
            close() {}
        }
        return { urls, Socket: NativeSocket as unknown as typeof WebSocket };
    }

    it('opens the interactive, terminal, hosted browser and file watch sockets with the given class, never with the global one', async () => {
        const browserSocket = vi.fn();
        vi.stubGlobal('WebSocket', browserSocket);
        const { urls, Socket } = recordedSockets();
        const transport = new HttpTransport({
            url: 'https://backend.example/v1/machines/m1/daemon',
            token: 'fixture',
            isLocal: false,
            workspaceOperations: ['hosted-browser-stream'],
            fetch: scriptedFetch([]).fetchImpl,
            WebSocket: Socket,
        });
        const base = '/v1/machines/m1/daemon/v1';

        try {
            const stopEvents = transport.subscribe(
                0,
                () => undefined,
                () => undefined
            );
            expect(urls.splice(0)).toEqual([`${base}/interactive`]);

            const terminal = transport.openTerminal('t1', {
                onScreen: () => undefined,
                onOutput: () => undefined,
                onExit: () => undefined,
                onStatus: () => undefined,
                onGone: () => undefined,
            });
            expect(urls.splice(0)).toEqual([`${base}/terminals/t1/stream`]);

            const browser = transport.openHostedBrowserStream('p1', 's1', {
                onFrame: () => undefined,
                onError: () => undefined,
            });
            expect(urls.splice(0)).toEqual([`${base}/projects/p1/browser-preview/stream`]);

            const stopWatch = transport.fileSystem('p1', 'f1').watch!(() => undefined);
            await vi.waitFor(() => expect(urls).toEqual([`${base}/projects/p1/fs/watch-socket`]));

            expect(browserSocket).not.toHaveBeenCalled();
            stopWatch();
            browser.close();
            terminal.close();
            stopEvents();
        } finally {
            transport.close();
            vi.unstubAllGlobals();
        }
    });
});
