import { describe, expect, it, vi } from 'vitest';

import { resolveDaemonConfig } from './config';
import { HttpTransport } from './httpTransport';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const encode = (text: string) => new TextEncoder().encode(text);

describe('enrolled HTTP/SSE transport', () => {
    it('accepts mode only from trusted configuration', () => {
        expect(resolveDaemonConfig('?daemon=http://fixture&mode=enrolled-http-sse')).toEqual({
            kind: 'daemon',
            url: 'http://fixture',
            token: '',
        });
        expect(resolveDaemonConfig('', { url: 'http://fixture', token: 't', mode: 'enrolled-http-sse' })).toMatchObject(
            {
                mode: 'enrolled-http-sse',
            }
        );
    });

    it('reads a snapshot, applies live events once, resumes its cursor and requests snapshot recovery', async () => {
        const calls: string[] = [];
        const events: number[] = [];
        const statuses: string[] = [];
        let feed = 0;
        const openSocket = vi.fn(() => {
            throw new Error('Unsupported socket');
        });
        const transport = new HttpTransport({
            url: 'http://fixture',
            token: 't',
            mode: 'enrolled-http-sse',
            openSocket,
            sleep: async () => undefined,
            fetch: (async (input, init) => {
                const url = String(input);
                calls.push(url);
                expect(new Headers(init?.headers).get('authorization')).toBe('Bearer t');
                expect(init?.redirect).toBe('error');
                if (url.endsWith('/snapshot')) return Response.json({ cursor: 4, projects: [] });
                feed++;
                if (feed === 2) return new Response(null, { status: 410 });
                return new Response(
                    new ReadableStream({
                        start(controller) {
                            controller.enqueue(
                                encode(
                                    'event: clowdy\ndata: {"cursor":5,"data":{"type":"fixture"}}\n\nevent: clowdy\ndata: {"cursor":5,"data":{"type":"fixture"}}\n\n'
                                )
                            );
                            controller.close();
                        },
                    })
                );
            }) as typeof fetch,
        });
        expect(await transport.getRootSnapshot()).toEqual({ cursor: 4, projects: [] });
        transport.subscribe(
            4,
            event => events.push(event.cursor),
            status => statuses.push(status)
        );
        await tick();
        expect({ events, statuses, calls, sockets: openSocket.mock.calls }).toEqual({
            events: [5],
            statuses: ['connected', 'reconnecting', 'resync'],
            calls: [
                'http://fixture/v1/snapshot',
                'http://fixture/v1/events?cursor=4',
                'http://fixture/v1/events?cursor=5',
            ],
            sockets: [],
        });
        transport.close();
    });

    it('ends a native resync subscription and cancels an unsubscribed live feed', async () => {
        const statuses: string[] = [];
        let cancelled = 0;
        let opens = 0;
        const transport = new HttpTransport({
            url: 'http://fixture',
            token: 't',
            mode: 'enrolled-http-sse',
            fetch: (async () => {
                opens++;
                return new Response(
                    new ReadableStream({
                        start(controller) {
                            if (opens === 1) controller.enqueue(encode('event: resync\ndata: {"reason":"pruned"}\n\n'));
                        },
                        cancel() {
                            cancelled++;
                        },
                    })
                );
            }) as typeof fetch,
        });
        transport.subscribe(
            1,
            () => undefined,
            status => statuses.push(status)
        );
        await tick();
        const stop = transport.subscribe(
            5,
            () => undefined,
            status => statuses.push(status)
        );
        await tick();
        stop();
        await tick();
        expect({ statuses, cancelled, opens }).toEqual({
            statuses: ['connected', 'resync', 'connected'],
            cancelled: 2,
            opens: 2,
        });
        transport.close();
    });

    it('ignores a late response from the previous address', async () => {
        let resolveOld!: (response: Response) => void;
        const statuses: string[] = [];
        const calls: string[] = [];
        const transport = new HttpTransport({
            url: 'http://old',
            token: 't',
            mode: 'enrolled-http-sse',
            fetch: (async input => {
                calls.push(String(input));
                if (calls.length === 1)
                    return new Promise<Response>(resolve => {
                        resolveOld = resolve;
                    });
                return new Response(new ReadableStream({}));
            }) as typeof fetch,
        });
        transport.subscribe(
            1,
            () => undefined,
            status => statuses.push(status)
        );
        transport.setAddress({ url: 'http://new', token: 't' });
        resolveOld(new Response(null, { status: 410 }));
        await tick();
        expect({ calls, statuses }).toEqual({
            calls: ['http://old/v1/events?cursor=1', 'http://new/v1/events?cursor=1'],
            statuses: ['connected'],
        });
        transport.close();
    });

    it('stops delivering queued watch events after unsubscribe', async () => {
        const events: unknown[] = [];
        const transport = new HttpTransport({
            url: 'http://fixture',
            token: 't',
            mode: 'enrolled-http-sse',
            fetch: (async () =>
                new Response(
                    new ReadableStream({
                        start(controller) {
                            controller.enqueue(encode('data: {"type":"resync"}\n\ndata: {"type":"resync"}\n\n'));
                        },
                    })
                )) as typeof fetch,
        });
        let stop: () => void = () => undefined;
        stop = transport.fileSystem('prj_1', 'fld_1').watch!(event => {
            events.push(event);
            if (events.length === 2) stop();
        });
        await tick();
        expect(events).toEqual([{ type: 'resync' }, { type: 'resync' }]);
        transport.close();
    });

    it('watches files over SSE, resyncs after reconnect and cancels the stream', async () => {
        const events: unknown[] = [];
        const calls: string[] = [];
        let cancelled = false;
        const transport = new HttpTransport({
            url: 'http://fixture',
            token: 't',
            mode: 'enrolled-http-sse',
            sleep: async () => undefined,
            fetch: (async input => {
                calls.push(String(input));
                return new Response(
                    new ReadableStream({
                        start(controller) {
                            if (calls.length === 1) controller.close();
                            else controller.enqueue(encode('data: {"type":"resync"}\n\n'));
                        },
                        cancel() {
                            cancelled = true;
                        },
                    })
                );
            }) as typeof fetch,
        });
        const stop = transport.fileSystem('prj_1', 'fld_1').watch!(event => events.push(event));
        await tick();
        stop();
        await tick();
        expect({ calls, events, cancelled }).toEqual({
            calls: [
                'http://fixture/v1/projects/prj_1/fs/watch?folderId=fld_1',
                'http://fixture/v1/projects/prj_1/fs/watch?folderId=fld_1',
            ],
            events: [{ type: 'resync' }, { type: 'resync' }, { type: 'resync' }],
            cancelled: true,
        });
        transport.close();
    });
});
