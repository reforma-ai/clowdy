import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { INTERACTIVE_CLOSE, INTERACTIVE_HIGH_WATER_BYTES, MAX_INTERACTIVE_BUFFERED_BYTES } from '@clowdy/protocol';

import { InteractiveSession, SlowReadGate } from '../src/http/interactive-session';
import {
    admitInteractive,
    daemonInteractiveHost,
    describeInteractiveRoute,
    MAX_REPLAYED_EVENTS,
    storeFeed,
} from '../src/http/interactive-socket';
import { cleanTempDirs, startHarness, waitFor } from './helpers';

import type { InteractiveLane, InteractiveLimits } from '@clowdy/protocol';
import type { InteractiveFeed, InteractiveFeedRow, InteractiveHost } from '../src/http/interactive-session';

interface Call {
    method: string;
    path: string;
    body: string;
    signal: AbortSignal;
    answer(response: Response): void;
}

/** A client's view of one session: what it was sent, how it was closed, and the routes the fake host was asked to run, each answered by hand. */
function harness(
    options: {
        limits?: Partial<InteractiveLimits>;
        admit?: InteractiveHost['admit'];
        diagnostics?: InteractiveHost['diagnostics'];
        slow?: InteractiveHost['slow'];
        authorize?: InteractiveHost['authorize'];
        feed?: InteractiveFeed;
        /** Runs after each frame is sent; its number is what `send` returns. */
        onSend?: (setBuffered: (bytes: number) => void, frame: { type: string }) => number | undefined;
    } = {}
) {
    const frames: any[] = [];
    const calls: Call[] = [];
    let buffered = 0;
    let closed: { code: number; reason: string } | undefined;
    const host: InteractiveHost = {
        protocol: 2,
        admit:
            options.admit ??
            ((method, pathname) => {
                if (pathname === '/v1/write')
                    return method === 'POST' ? (['control', 'interactive'] as const) : undefined;
                return pathname.startsWith('/v1/read') && method === 'GET'
                    ? (['control', 'interactive', 'background'] as InteractiveLane[])
                    : undefined;
            }),
        diagnostics: options.diagnostics,
        slow: options.slow,
        dispatch: async request => {
            const body = await request.text();
            return new Promise<Response>(resolve =>
                calls.push({
                    method: request.method,
                    path: new URL(request.url).pathname + new URL(request.url).search,
                    body,
                    signal: request.signal,
                    answer: resolve,
                })
            );
        },
        authorize: options.authorize,
        feed: options.feed,
        limits: options.limits,
    };
    const session = new InteractiveSession(
        {
            send: text => {
                frames.push(JSON.parse(text));
                return options.onSend?.(bytes => (buffered = bytes), frames.at(-1)) ?? text.length;
            },
            bufferedAmount: () => buffered,
            close: (code, reason) => {
                closed = { code, reason };
            },
        },
        host,
        'ses_test',
        'local-loopback'
    );
    return {
        session,
        frames,
        calls,
        closed: () => closed,
        setBuffered: (bytes: number) => {
            buffered = bytes;
        },
        request: (id: string, path: string, extra: Record<string, unknown> = {}) =>
            session.message(
                JSON.stringify({ v: 1, type: 'request', id, lane: 'interactive', method: 'GET', path, ...extra })
            ),
        cancel: (id: string) => session.message(JSON.stringify({ v: 1, type: 'cancel', id })),
        answers: () => frames.filter(frame => frame.type === 'response' || frame.type === 'error'),
    };
}

afterAll(cleanTempDirs);

const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const jsonResponse = (body: unknown, status = 200) => Response.json(body, { status });

test.each([
    ['GET', '/v1/projects/p%2Fsecret/git/status', '/v1/projects/:id/git/status'],
    ['GET', '/v1/projects/git/tasks/secret-task/detail', 'unclassified'],
    ['POST', '/v1/projects/private/git/pull-requests/archive', '/v1/projects/:id/git/pull-requests/archive'],
    ['GET', '/v1/skills/briefback/update', '/v1/skills/briefback/update'],
    ['GET', '/v1/projects/secret/unknown', 'unclassified'],
] as const)('describes the admitted %s route without dynamic path segments', (method, path, expected) => {
    expect(describeInteractiveRoute(method, path)).toBe(expected);
});

test('admits scoped browser target JSON writes through the existing dispatcher', () => {
    expect(admitInteractive('POST', '/v1/projects/fixture/browser-target')).toEqual(['control', 'interactive']);
    expect(admitInteractive('GET', '/v1/projects/fixture/browser-target')).toBeUndefined();
});

describe('requests', () => {
    test('opens with the protocol and the limits in force', () => {
        const h = harness({ limits: { maxForeground: 2 } });
        h.session.open();
        expect(h.frames).toEqual([
            {
                v: 1,
                type: 'ready',
                session: 'ses_test',
                protocol: 2,
                limits: {
                    maxRequestBytes: 1048576,
                    maxResponseBytes: 4194304,
                    maxPending: 64,
                    maxForeground: 2,
                    maxBackground: 4,
                    maxSubscriptions: 4,
                    defaultTimeoutMs: 30000,
                    maxTimeoutMs: 300000,
                },
            },
        ]);
    });

    test('answers each request with its own route status and body, whatever order they finish in', async () => {
        const h = harness();
        h.request('a', '/v1/read/one?x=1');
        h.request('b', '/v1/write', { method: 'POST', body: { name: 'n' }, lane: 'control' });
        await settle();
        const write = h.calls.find(call => call.method === 'POST')!;
        const read = h.calls.find(call => call.method === 'GET')!;
        expect([write.path, write.body, read.path, read.body]).toEqual([
            '/v1/write',
            '{"name":"n"}',
            '/v1/read/one?x=1',
            '',
        ]);
        write.answer(jsonResponse({ ok: false, error: { code: 'conflict', message: 'm' } }, 409));
        await settle();
        read.answer(jsonResponse({ value: 1 }));
        await settle();
        expect(h.answers()).toEqual([
            {
                v: 1,
                type: 'response',
                id: 'b',
                status: 409,
                body: { ok: false, error: { code: 'conflict', message: 'm' } },
            },
            { v: 1, type: 'response', id: 'a', status: 200, body: { value: 1 } },
        ]);
    });

    test('a route the host does not admit, or a lane it does not run it on, never reaches the host', async () => {
        const h = harness();
        h.request('a', '/v1/shutdown', { method: 'POST' });
        h.request('b', '/v1/write', { method: 'POST', lane: 'background' });
        h.request('c', '/v1/read/../shutdown', { method: 'POST' });
        await settle();
        expect(h.calls).toEqual([]);
        expect(h.answers().map(frame => [frame.id, frame.code, frame.outcome])).toEqual([
            ['a', 'unsupported_route', 'not_started'],
            ['b', 'unsupported_lane', 'not_started'],
            ['c', 'unsupported_route', 'not_started'],
        ]);
    });

    test('a path with another origin is refused before admission', async () => {
        const h = harness();
        h.request('a', '/v1//evil.example/read');
        h.session.message(
            JSON.stringify({
                v: 1,
                type: 'request',
                id: 'b',
                lane: 'interactive',
                method: 'GET',
                path: '//evil/v1/read',
            })
        );
        await settle();
        expect(h.calls).toEqual([]);
        expect(h.answers().map(frame => [frame.id, frame.code])).toEqual([
            ['a', 'unsupported_route'],
            ['b', 'invalid_frame'],
        ]);
    });

    test('an open id cannot be used again until its request ends', async () => {
        const h = harness();
        h.request('a', '/v1/read/one');
        h.request('a', '/v1/read/two');
        await settle();
        h.calls[0].answer(jsonResponse(1));
        await settle();
        h.request('a', '/v1/read/three');
        await settle();
        expect(h.calls.map(call => call.path)).toEqual(['/v1/read/one', '/v1/read/three']);
        expect(h.answers().map(frame => [frame.id, frame.type, frame.code])).toEqual([
            ['a', 'error', 'duplicate_id'],
            ['a', 'response', undefined],
        ]);
    });

    test('refuses requests past the pending limit without running them', async () => {
        const h = harness({ limits: { maxPending: 2, maxForeground: 1 } });
        h.request('a', '/v1/read/a');
        h.request('b', '/v1/read/b');
        h.request('c', '/v1/read/c');
        await settle();
        expect(h.calls.map(call => call.path)).toEqual(['/v1/read/a']);
        expect(h.answers()).toEqual([
            {
                v: 1,
                type: 'error',
                id: 'c',
                code: 'overloaded',
                message: expect.any(String),
                outcome: 'not_started',
            },
        ]);
    });

    test('control starts before interactive work that waited longer, and background has permits of its own', async () => {
        const h = harness({ limits: { maxForeground: 1, maxBackground: 1 } });
        h.request('first', '/v1/read/first');
        h.request('waiting', '/v1/read/waiting');
        h.request('control', '/v1/read/control', { lane: 'control' });
        h.request('background', '/v1/read/background', { lane: 'background' });
        await settle();
        expect(h.calls.map(call => call.path)).toEqual(['/v1/read/first', '/v1/read/background']);
        h.calls[0].answer(jsonResponse(1));
        await settle();
        expect(h.calls.map(call => call.path)).toEqual(['/v1/read/first', '/v1/read/background', '/v1/read/control']);
    });

    describe('slow reads', () => {
        const slow = (gate = new SlowReadGate(100)): InteractiveHost['slow'] => ({
            is: (_method, pathname) => pathname.startsWith('/v1/read/slow'),
            gate,
        });
        const background = { lane: 'background' };
        const paths = (h: ReturnType<typeof harness>) => h.calls.map(call => call.path);
        const answer = async (h: ReturnType<typeof harness>, path: string) => {
            h.calls.find(call => call.path === path)!.answer(jsonResponse(1));
            await settle();
        };

        test('have permits of their own: a cheap read starts at once while every slow one is busy, and so does a command', async () => {
            const h = harness({ slow: slow() });
            for (let index = 0; index < 10; index++) h.request(`s${index}`, `/v1/read/slow${index}`, background);
            h.request('cheap', '/v1/read/cheap', background);
            h.request('command', '/v1/write', { method: 'POST', lane: 'control' });
            await settle();
            expect(paths(h).sort()).toEqual([
                '/v1/read/cheap',
                '/v1/read/slow0',
                '/v1/read/slow1',
                '/v1/read/slow2',
                '/v1/read/slow3',
                '/v1/write',
            ]);
            await answer(h, '/v1/read/slow1');
            expect(paths(h)).toContain('/v1/read/slow4');
            expect(paths(h)).not.toContain('/v1/read/slow5');
        });

        test('are announced with their permits, and stay on the foreground permits when a person waits for one', async () => {
            const h = harness({ slow: slow(), limits: { maxSlow: 1 } });
            h.session.open();
            expect(h.frames[0].limits.maxSlow).toBe(1);
            h.request('a', '/v1/read/slow-a', background);
            h.request('b', '/v1/read/slow-b', background);
            h.request('c', '/v1/read/slow-c');
            await settle();
            expect(paths(h)).toEqual(['/v1/read/slow-a', '/v1/read/slow-c']);
        });

        test('keep their permit after a timeout or a cancel until the route returns', async () => {
            const gate = new SlowReadGate(100);
            const h = harness({ slow: slow(gate), limits: { maxSlow: 2 } });
            h.request('canceled', '/v1/read/slow-canceled', background);
            h.request('late', '/v1/read/slow-late', { ...background, timeoutMs: 10 });
            h.request('waiting', '/v1/read/slow-waiting', background);
            h.request('dropped', '/v1/read/slow-dropped', background);
            await settle();
            h.cancel('canceled');
            h.cancel('dropped');
            await Bun.sleep(25);
            expect(h.answers().map(frame => [frame.id, frame.code, frame.outcome])).toEqual([
                ['canceled', 'canceled', 'unknown'],
                ['dropped', 'canceled', 'not_started'],
                ['late', 'timeout', 'unknown'],
            ]);
            expect(h.calls.every(call => call.signal.aborted)).toBe(true);
            expect(paths(h)).toEqual(['/v1/read/slow-canceled', '/v1/read/slow-late']);
            expect(gate.active).toBe(2);
            await answer(h, '/v1/read/slow-canceled');
            expect(paths(h)).toEqual(['/v1/read/slow-canceled', '/v1/read/slow-late', '/v1/read/slow-waiting']);
            await answer(h, '/v1/read/slow-late');
            await answer(h, '/v1/read/slow-waiting');
            expect(gate.active).toBe(0);
        });

        test('are bounded over all sessions, which take turns, and a cheap read of any of them still starts', async () => {
            const gate = new SlowReadGate(2);
            const [first, second] = [harness({ slow: slow(gate) }), harness({ slow: slow(gate) })];
            for (const index of [1, 2, 3, 4]) first.request(`a${index}`, `/v1/read/slow${index}`, background);
            for (const index of [1, 2]) second.request(`b${index}`, `/v1/read/slow${index}`, background);
            second.request('cheap', '/v1/read/cheap', background);
            await settle();
            expect(paths(first)).toEqual(['/v1/read/slow1', '/v1/read/slow2']);
            expect(paths(second)).toEqual(['/v1/read/cheap']);
            await answer(first, '/v1/read/slow1');
            expect(paths(first)).toHaveLength(3);
            await answer(first, '/v1/read/slow2');
            expect(paths(second)).toEqual(['/v1/read/cheap', '/v1/read/slow1']);
            expect(paths(first)).toHaveLength(3);
            expect(gate.active).toBe(2);
        });

        test('give their shared permit back after their session closed, and only when the route returns', async () => {
            const gate = new SlowReadGate(1);
            const [closing, waiting, other] = [1, 2, 3].map(() => harness({ slow: slow(gate) }));
            closing!.request('a', '/v1/read/slow-a', background);
            waiting!.request('b', '/v1/read/slow-b', background);
            other!.request('c', '/v1/read/slow-c', background);
            await settle();
            closing!.session.closedBySocket();
            waiting!.session.closedBySocket();
            await settle();
            expect(gate.active).toBe(1);
            expect(paths(other!)).toEqual([]);
            await answer(closing!, '/v1/read/slow-a');
            expect(paths(waiting!)).toEqual([]);
            expect(paths(other!)).toEqual(['/v1/read/slow-c']);
        });

        test('wait while the client does not read, without a permit, and leave the turn to a session that can go on', async () => {
            const gate = new SlowReadGate(1);
            const [busy, stalled, reading] = [1, 2, 3].map(() => harness({ slow: slow(gate) }));
            busy!.request('a', '/v1/read/slow-a', background);
            stalled!.request('b', '/v1/read/slow-b', background);
            reading!.request('c', '/v1/read/slow-c', background);
            await settle();
            stalled!.setBuffered(INTERACTIVE_HIGH_WATER_BYTES);
            await answer(busy!, '/v1/read/slow-a');
            expect(paths(stalled!)).toEqual([]);
            expect(paths(reading!)).toEqual(['/v1/read/slow-c']);
            stalled!.setBuffered(0);
            stalled!.session.drain();
            await answer(reading!, '/v1/read/slow-c');
            expect(paths(stalled!)).toEqual(['/v1/read/slow-b']);
        });

        test('of the daemon are the git and provider reads, on one gate however many hosts it makes', () => {
            const store = {} as Parameters<typeof daemonInteractiveHost>[0];
            const dispatch = async () => jsonResponse(1);
            const host = daemonInteractiveHost(store, dispatch);
            expect(daemonInteractiveHost(store, dispatch).slow!.gate).toBe(host.slow!.gate);
            expect(host.slow!.is('GET', '/v1/projects/p/worktrees', '?fresh=1')).toBe(true);
            expect(host.slow!.is('GET', '/v1/projects/p/git/head', '')).toBe(false);
        });
    });

    test('slow queue logs identify canceled handlers still holding permits without leaking request data', async () => {
        const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
        const h = harness({
            limits: { maxForeground: 1 },
            admit: admitInteractive,
            diagnostics: { describeRoute: describeInteractiveRoute, slowAfterMs: 20 },
        });
        const entries = () =>
            warn.mock.calls.map(([line]) => JSON.parse(String(line).slice('[clowdy] interactive request '.length)));
        try {
            h.request('secret-request', '/v1/projects/secret-project/git/commit?token=secret-query', {
                method: 'POST',
                body: { message: 'secret-body' },
            });
            await settle();
            h.cancel('secret-request');
            h.request('waiting', '/v1/projects/secret-project/git/changes?workspaceId=secret-worktree', {
                timeoutMs: 1000,
            });
            await Bun.sleep(35);
            expect(entries()).toContainEqual(
                expect.objectContaining({
                    event: 'slow',
                    sessionId: 'ses_test',
                    transport: 'local-loopback',
                    route: '/v1/projects/:id/git/changes',
                    phase: 'queued',
                    lane: 'interactive',
                    running: 1,
                    permits: 1,
                    blockers: [
                        expect.objectContaining({
                            method: 'POST',
                            route: '/v1/projects/:id/git/commit',
                            aborted: true,
                            executionMs: expect.any(Number),
                        }),
                    ],
                })
            );
            h.calls[0]!.answer(jsonResponse({ ok: true }));
            await settle();
            h.calls[1]!.answer(jsonResponse({ ok: true }));
            await settle();
            expect(entries()).toContainEqual(
                expect.objectContaining({
                    event: 'released',
                    route: '/v1/projects/:id/git/commit',
                })
            );
            expect(entries()).toContainEqual(
                expect.objectContaining({
                    event: 'http:200',
                    route: '/v1/projects/:id/git/changes',
                    queuedMs: expect.any(Number),
                    executionMs: expect.any(Number),
                })
            );
            expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-');
        } finally {
            h.session.closedBySocket();
            warn.mockRestore();
        }
    });

    test('timeout and release are logged separately for slow executing routes', async () => {
        const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
        const h = harness({
            admit: admitInteractive,
            diagnostics: { describeRoute: describeInteractiveRoute, slowAfterMs: 10 },
        });
        try {
            h.request('working', '/v1/projects/private/git/status', { timeoutMs: 40 });
            await Bun.sleep(60);
            h.calls[0]!.answer(jsonResponse({ ok: true }));
            await settle();
            const entries = warn.mock.calls.map(([line]) =>
                JSON.parse(String(line).slice('[clowdy] interactive request '.length))
            );
            expect(entries.map(entry => [entry.event, entry.phase, entry.route])).toEqual([
                ['slow', 'executing', '/v1/projects/:id/git/status'],
                ['timeout', 'executing', '/v1/projects/:id/git/status'],
                ['released', 'executing', '/v1/projects/:id/git/status'],
            ]);
        } finally {
            h.session.closedBySocket();
            warn.mockRestore();
        }
    });

    test('a closed socket reports its slow requests and clears their timers', async () => {
        const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
        const h = harness({
            limits: { maxForeground: 1 },
            admit: admitInteractive,
            diagnostics: { describeRoute: describeInteractiveRoute, slowAfterMs: 20 },
        });
        try {
            h.request('first', '/v1/projects/private/git/status');
            h.request('second', '/v1/projects/private/git/changes');
            await Bun.sleep(35);
            h.session.closedBySocket();
            h.calls[0]!.answer(jsonResponse({ ok: true }));
            await settle();
            const entries = warn.mock.calls.map(([line]) =>
                JSON.parse(String(line).slice('[clowdy] interactive request '.length))
            );
            expect(entries.map(entry => [entry.event, entry.phase, entry.route])).toEqual([
                ['slow', 'executing', '/v1/projects/:id/git/status'],
                ['slow', 'queued', '/v1/projects/:id/git/changes'],
                ['closed', 'executing', '/v1/projects/:id/git/status'],
                ['closed', 'queued', '/v1/projects/:id/git/changes'],
                ['released', 'executing', '/v1/projects/:id/git/status'],
            ]);
            expect(h.session.pending).toBe(0);
        } finally {
            h.session.closedBySocket();
            warn.mockRestore();
        }
    });

    test('diagnostic failures do not prevent a slow route from answering or releasing its permit', async () => {
        const h = harness({
            limits: { maxForeground: 1 },
            admit: admitInteractive,
            diagnostics: {
                describeRoute: () => {
                    throw new Error('diagnostics unavailable');
                },
                slowAfterMs: 20,
            },
        });
        try {
            h.request('first', '/v1/projects/private/git/status');
            h.request('second', '/v1/projects/private/git/changes');
            await Bun.sleep(35);
            h.calls[0]!.answer(jsonResponse({ ok: true }));
            await settle();
            h.calls[1]!.answer(jsonResponse({ ok: true }));
            await settle();
            expect(h.answers().map(frame => [frame.id, frame.status])).toEqual([
                ['first', 200],
                ['second', 200],
            ]);
            expect(h.session.pending).toBe(0);
        } finally {
            h.session.closedBySocket();
        }
    });

    test('fast requests produce no slow-route logs', async () => {
        const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
        const h = harness({
            admit: admitInteractive,
            diagnostics: { describeRoute: describeInteractiveRoute, slowAfterMs: 1000 },
        });
        try {
            h.request('fast', '/v1/projects/private/git/status');
            await settle();
            h.calls[0]!.answer(jsonResponse({ ok: true }));
            await settle();
            expect(warn).not.toHaveBeenCalled();
        } finally {
            h.session.closedBySocket();
            warn.mockRestore();
        }
    });

    test('canceling a waiting request ends it unstarted and it never runs', async () => {
        const h = harness({ limits: { maxForeground: 1 } });
        h.request('a', '/v1/read/a');
        h.request('b', '/v1/read/b');
        h.cancel('b');
        await settle();
        h.calls[0].answer(jsonResponse(1));
        await settle();
        expect(h.calls.map(call => call.path)).toEqual(['/v1/read/a']);
        expect(h.answers().map(frame => [frame.id, frame.code ?? frame.status, frame.outcome])).toEqual([
            ['b', 'canceled', 'not_started'],
            ['a', 200, undefined],
        ]);
    });

    test('canceling a running request aborts its signal, answers unknown, and drops its late answer', async () => {
        const h = harness();
        h.request('a', '/v1/write', { method: 'POST', body: {} });
        await settle();
        h.cancel('a');
        expect(h.calls[0].signal.aborted).toBe(true);
        h.calls[0].answer(jsonResponse({ late: true }));
        await settle();
        expect(h.answers().map(frame => [frame.id, frame.code, frame.outcome])).toEqual([['a', 'canceled', 'unknown']]);
    });

    test('a canceled route keeps its permit until it ends', async () => {
        const h = harness({ limits: { maxForeground: 1 } });
        h.request('a', '/v1/read/a');
        await settle();
        h.cancel('a');
        h.request('b', '/v1/read/b');
        await settle();
        expect(h.calls.map(call => call.path)).toEqual(['/v1/read/a']);
        h.calls[0].answer(jsonResponse(1));
        await settle();
        expect(h.calls.map(call => call.path)).toEqual(['/v1/read/a', '/v1/read/b']);
    });

    test('the time limit counts from arrival: a waiting request ends unstarted, a running one unknown and aborted', async () => {
        const h = harness({ limits: { maxForeground: 1 } });
        h.request('running', '/v1/read/a', { timeoutMs: 20 });
        h.request('waiting', '/v1/read/b', { timeoutMs: 20 });
        await new Promise(resolve => setTimeout(resolve, 60));
        expect(h.calls.map(call => [call.path, call.signal.aborted])).toEqual([['/v1/read/a', true]]);
        expect(h.answers().map(frame => [frame.id, frame.code, frame.outcome])).toEqual([
            ['running', 'timeout', 'unknown'],
            ['waiting', 'timeout', 'not_started'],
        ]);
    });

    test('an answer over the response limit is reported completed, not sent', async () => {
        const h = harness({ limits: { maxResponseBytes: 16 } });
        h.request('a', '/v1/write', { method: 'POST' });
        await settle();
        h.calls[0].answer(jsonResponse({ text: 'more than sixteen bytes' }));
        await settle();
        expect(h.answers().map(frame => [frame.id, frame.code, frame.outcome, frame.details])).toEqual([
            ['a', 'response_too_large', 'completed', { status: 200, limit: 16 }],
        ]);
    });

    test('an answer that is not JSON is reported, not passed on', async () => {
        const h = harness();
        h.request('a', '/v1/read/a');
        await settle();
        h.calls[0].answer(new Response('bytes', { headers: { 'content-type': 'application/octet-stream' } }));
        await settle();
        expect(h.answers().map(frame => [frame.id, frame.code, frame.outcome])).toEqual([
            ['a', 'unsupported_response', 'completed'],
        ]);
    });

    test('a route with no body answers null', async () => {
        const h = harness();
        h.request('a', '/v1/read/a');
        await settle();
        h.calls[0].answer(new Response(null, { status: 499 }));
        await settle();
        expect(h.answers()).toEqual([{ v: 1, type: 'response', id: 'a', status: 499, body: null }]);
    });

    test('a revoked credential refuses the next route and closes the session', async () => {
        let valid = true;
        const h = harness({ authorize: () => valid });
        h.request('a', '/v1/read/a');
        await settle();
        valid = false;
        h.request('b', '/v1/read/b');
        await settle();
        expect(h.calls.map(call => [call.path, call.signal.aborted])).toEqual([['/v1/read/a', true]]);
        expect(h.answers().map(frame => [frame.id, frame.code, frame.outcome])).toEqual([
            ['b', 'revoked', 'not_started'],
        ]);
        expect(h.closed()?.code).toBe(INTERACTIVE_CLOSE.revoked);
    });

    test('waiting for authorization reserves a lane and canceled requests do not start', async () => {
        const first = Promise.withResolvers<boolean>();
        let authorizations = 0;
        const h = harness({
            limits: { maxForeground: 1 },
            authorize: () => (++authorizations === 1 ? first.promise : true),
        });
        h.request('a', '/v1/read/one');
        h.request('b', '/v1/read/two');
        h.cancel('a');
        expect(authorizations).toBe(1);
        expect(h.calls).toEqual([]);

        first.resolve(true);
        await settle();
        expect(h.calls.map(call => call.path)).toEqual(['/v1/read/two']);
        expect(h.answers().map(frame => [frame.id, frame.code, frame.outcome])).toEqual([
            ['a', 'canceled', 'not_started'],
        ]);
        h.calls[0]!.answer(jsonResponse({ ok: true }));
        await settle();
    });

    test('starts no route while the send buffer is over the high water, and resumes on drain', async () => {
        const h = harness();
        h.setBuffered(INTERACTIVE_HIGH_WATER_BYTES + 1);
        h.request('a', '/v1/read/a');
        await settle();
        expect(h.calls).toEqual([]);
        h.setBuffered(0);
        h.session.drain();
        await settle();
        expect(h.calls.map(call => call.path)).toEqual(['/v1/read/a']);
    });

    test('reserves half high-water headroom for control and interactive over background, subscriptions, and queued frames', async () => {
        const source = arrayFeed();
        source.add(1);
        const h = harness({ feed: source.feed });
        // Above 512 KiB (half high-water) but below 1 MiB (full high-water): foreground keeps headroom.
        h.setBuffered(INTERACTIVE_HIGH_WATER_BYTES / 2 + 1);

        h.session.message(JSON.stringify({ v: 1, type: 'subscribe', id: 'sub', cursor: 0 }));
        h.request('bg', '/v1/read/bg', { lane: 'background' });
        h.request('fg', '/v1/read/fg', { lane: 'interactive' });
        h.request('ctrl', '/v1/read/ctrl', { lane: 'control' });
        await settle();

        // Foreground control & interactive start immediately; background and subscription events pause.
        expect(h.calls.map(call => call.path)).toEqual(['/v1/read/fg', '/v1/read/ctrl']);
        expect(h.frames.filter(frame => frame.type === 'event')).toEqual([]);
        // `request-state: 'queued'` frames are skipped while over half high-water.
        expect(h.frames.filter(frame => frame.type === 'request-state' && frame.state === 'queued')).toEqual([]);

        // Draining below half high-water resumes background requests and subscription batches.
        h.setBuffered(0);
        h.session.drain();
        await settle();
        expect(h.calls.map(call => call.path)).toEqual(['/v1/read/fg', '/v1/read/ctrl', '/v1/read/bg']);
        expect(h.frames.filter(frame => frame.type === 'event').map(frame => frame.event.cursor)).toEqual([1]);
    });

    test('skips request-state queued frames while socket is backpressured', async () => {
        let backpressured = true;
        const h = harness({
            onSend: () => (backpressured ? -1 : 10),
        });
        h.session.open();
        h.request('a', '/v1/read/a', { lane: 'interactive' });
        await settle();
        expect(h.calls).toEqual([]);
        expect(h.frames.filter(frame => frame.type === 'request-state' && frame.state === 'queued')).toEqual([]);

        backpressured = false;
        h.session.drain();
        await settle();
        expect(h.calls.map(call => call.path)).toEqual(['/v1/read/a']);
        expect(h.frames.filter(frame => frame.type === 'request-state' && frame.state === 'started')).toHaveLength(1);
    });

    test('closes a client that does not read once the buffer passes its bound', async () => {
        const h = harness();
        h.request('a', '/v1/read/a');
        await settle();
        h.setBuffered(MAX_INTERACTIVE_BUFFERED_BYTES + 1);
        h.calls[0].answer(jsonResponse(1));
        await settle();
        expect(h.closed()?.code).toBe(INTERACTIVE_CLOSE.slowConsumer);
    });

    test('a frame the socket drops closes the session as a slow consumer when the buffer is far behind', async () => {
        const h = harness({
            onSend: setBuffered => {
                setBuffered(INTERACTIVE_HIGH_WATER_BYTES + 1);
                return 0;
            },
        });
        h.request('a', '/v1/read/a');
        await settle();
        expect(h.calls).toEqual([]);
        expect(h.closed()?.code).toBe(INTERACTIVE_CLOSE.slowConsumer);
    });

    test('a frame the socket drops with an empty buffer is a lost connection', async () => {
        const h = harness({ onSend: () => 0 });
        h.request('a', '/v1/read/a');
        await settle();
        expect(h.calls).toEqual([]);
        expect(h.closed()?.code).toBe(INTERACTIVE_CLOSE.goingAway);
    });

    test('a socket that closes aborts every running route', async () => {
        const h = harness();
        h.request('a', '/v1/read/a');
        await settle();
        h.session.closedBySocket();
        expect([h.calls[0].signal.aborted, h.session.pending]).toEqual([true, 0]);
    });
});

describe('frames', () => {
    test('an envelope that fails the schema is answered with its id and the session stays open', () => {
        const h = harness();
        h.session.message(
            JSON.stringify({ v: 1, type: 'request', id: 'a', lane: 'nowhere', method: 'GET', path: '/v1/x' })
        );
        expect([h.answers().map(frame => [frame.id, frame.code, frame.outcome]), h.closed()]).toEqual([
            [['a', 'invalid_frame', 'not_started']],
            undefined,
        ]);
    });

    test.each([
        ['binary', new Uint8Array([1]), INTERACTIVE_CLOSE.policy],
        ['not JSON', '{', INTERACTIVE_CLOSE.policy],
        ['another version', JSON.stringify({ v: 2, type: 'request' }), INTERACTIVE_CLOSE.unsupported],
        ['too large', JSON.stringify({ v: 1, pad: 'x'.repeat(1024 * 1024) }), INTERACTIVE_CLOSE.tooLarge],
    ])('closes on a frame that is %s', (_name, frame, code) => {
        const h = harness();
        h.session.message(frame as string);
        expect(h.closed()?.code).toBe(code);
    });
});

/** A feed over an array the test fills; `floor` is the cursor below which events were pruned. */
function arrayFeed() {
    const rows: InteractiveFeedRow[] = [];
    let floor = 0;
    let wake: (() => void) | undefined;
    const feed: InteractiveFeed = {
        head: () => rows.at(-1)?.cursor ?? 0,
        refusal: cursor => {
            const head = rows.at(-1)?.cursor ?? 0;
            if (cursor > head) return { reason: 'ahead', cursor, head };
            if (cursor < floor) return { reason: 'pruned', cursor, head, oldest: floor + 1 };
            return undefined;
        },
        rows: (after, _projectId, limit) => rows.filter(row => row.cursor > after).slice(0, limit),
        wait: (ms, signal) =>
            new Promise(resolve => {
                const done = () => {
                    clearTimeout(timer);
                    resolve();
                };
                const timer = setTimeout(done, ms);
                wake = done;
                signal.addEventListener('abort', done, { once: true });
            }),
    };
    return {
        feed,
        add(cursor: number) {
            rows.push({ cursor, json: JSON.stringify({ cursor }) });
            wake?.();
        },
        prune(to: number) {
            floor = to;
            wake?.();
        },
    };
}

describe('subscriptions', () => {
    test('leaves the messages of a long gap out for a client that asks, and nothing else', async () => {
        const h = await startHarness();
        try {
            const project = h.openRepo();
            const { chat } = h.ok('chat.create', { projectId: project.id });
            const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Hello' });
            await waitFor(() => h.run(runId).status !== 'running' && h.run(runId).status !== 'queued', 'the run');
            const items = (count: number) =>
                h.store.tx(() => {
                    for (let i = 0; i < count; i++) {
                        const body = { kind: 'assistant' as const, text: 'Text', done: true };
                        const item = { id: crypto.randomUUID(), runId, seq: 1000 + i, at: 1, body };
                        h.store.emit(project.id, { type: 'stream.item', item });
                    }
                });
            const follow = async (cursor: number, skipItems?: true) => {
                const client = harness({ feed: storeFeed(h.store) });
                client.session.open();
                client.session.message(JSON.stringify({ v: 1, type: 'subscribe', id: 's', cursor, skipItems }));
                await settle();
                const [ready, subscribed, ...rest] = client.frames;
                const events = rest.filter(frame => frame.type === 'event');
                const caughtUp = rest.find(frame => frame.type === 'caught-up');
                return { ready, subscribed, caughtUp, types: events.map(frame => frame.event.data.type), client };
            };

            const long = h.store.headCursor();
            items(101);
            h.ok('chat.rename', { chatId: chat.id, title: 'Renamed' });
            items(1);
            const headBeforeLive = h.store.headCursor();
            const skipped = await follow(long, true);
            expect(skipped.ready.canSkipItems).toBe(true);
            expect(skipped.subscribed.itemsSkipped).toBe(true);
            expect(skipped.subscribed.head).toBe(headBeforeLive);
            expect(skipped.caughtUp).toEqual({ v: 1, type: 'caught-up', id: 's', cursor: headBeforeLive });
            expect(skipped.types).toEqual(['chat.upserted']);
            // What is said from now on arrives.
            items(1);
            await settle();
            expect(skipped.client.frames.at(-1).event.data.type).toBe('stream.item');

            const all = await follow(long);
            expect(all.subscribed.itemsSkipped).toBeUndefined();
            expect(all.types.filter(type => type === 'stream.item')).toHaveLength(103);

            const short = h.store.headCursor();
            items(100);
            const replayed = await follow(short, true);
            expect(replayed.subscribed.itemsSkipped).toBeUndefined();
            expect(replayed.types).toHaveLength(100);
            for (const { client } of [skipped, all, replayed]) client.session.closedBySocket();
        } finally {
            await h.stop();
        }
    });

    test('answers with resync (behind) when more than MAX_REPLAYED_EVENTS non-message events were missed', async () => {
        const h = await startHarness();
        try {
            const project = h.openRepo();
            const { chat } = h.ok('chat.create', { projectId: project.id });
            const emitNonItems = (count: number) =>
                h.store.tx(() => {
                    for (let i = 0; i < count; i++) {
                        h.store.emit(project.id, { type: 'chat.upserted', chat: { ...chat, title: `T${i}` } });
                    }
                });

            const start = h.store.headCursor();
            emitNonItems(MAX_REPLAYED_EVENTS);
            const atLimit = harness({ feed: storeFeed(h.store) });
            atLimit.session.message(
                JSON.stringify({ v: 1, type: 'subscribe', id: 'ok', cursor: start, skipItems: true })
            );
            await settle();
            expect(atLimit.frames[0]).toMatchObject({ type: 'subscribed', id: 'ok', cursor: start });
            expect(atLimit.frames.filter(frame => frame.type === 'event')).toHaveLength(MAX_REPLAYED_EVENTS);
            expect(atLimit.frames.at(-1)).toEqual({
                v: 1,
                type: 'caught-up',
                id: 'ok',
                cursor: h.store.headCursor(),
            });
            atLimit.session.closedBySocket();

            emitNonItems(1);
            const head = h.store.headCursor();
            for (const skipItems of [true, undefined] as const) {
                const overLimit = harness({ feed: storeFeed(h.store) });
                overLimit.session.message(
                    JSON.stringify({ v: 1, type: 'subscribe', id: 's', cursor: start, skipItems })
                );
                expect(overLimit.frames).toEqual([
                    { v: 1, type: 'resync', id: 's', details: { reason: 'behind', cursor: start, head } },
                ]);
                overLimit.session.closedBySocket();
            }
        } finally {
            await h.stop();
        }
    });

    test('emits caught-up even when every missed event was skipped by skipItems', async () => {
        const h = await startHarness();
        try {
            const project = h.openRepo();
            const { chat } = h.ok('chat.create', { projectId: project.id });
            const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Hello' });
            await waitFor(() => h.run(runId).status !== 'running' && h.run(runId).status !== 'queued', 'the run');
            const before = h.store.headCursor();
            h.store.tx(() => {
                for (let i = 0; i < 105; i++) {
                    const body = { kind: 'assistant' as const, text: 'Text', done: true };
                    const item = { id: crypto.randomUUID(), runId, seq: 2000 + i, at: 1, body };
                    h.store.emit(project.id, { type: 'stream.item', item });
                }
            });
            const head = h.store.headCursor();
            const client = harness({ feed: storeFeed(h.store) });
            client.session.message(
                JSON.stringify({ v: 1, type: 'subscribe', id: 's', cursor: before, skipItems: true })
            );
            await settle();
            expect(client.frames).toEqual([
                { v: 1, type: 'subscribed', id: 's', cursor: before, head, itemsSkipped: true },
                { v: 1, type: 'caught-up', id: 's', cursor: head },
            ]);
            client.session.closedBySocket();
        } finally {
            await h.stop();
        }
    });

    test('uses partial non-item indexes for replay-cap and skipItems queries over a message-heavy log', async () => {
        const h = await startHarness();
        try {
            const project = h.openRepo();
            const { chat } = h.ok('chat.create', { projectId: project.id });
            const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Hello' });
            await waitFor(() => h.run(runId).status !== 'running' && h.run(runId).status !== 'queued', 'the run');
            const before = h.store.headCursor();
            h.store.tx(() => {
                for (let i = 0; i < 300; i++) {
                    const body = { kind: 'assistant' as const, text: 'Text', done: true };
                    const item = { id: crypto.randomUUID(), runId, seq: 3000 + i, at: 1, body };
                    h.store.emit(project.id, { type: 'stream.item', item });
                }
                h.store.emit(project.id, { type: 'chat.upserted', chat: { ...chat, title: 'Middle' } });
                for (let i = 0; i < 300; i++) {
                    const body = { kind: 'assistant' as const, text: 'Text', done: true };
                    const item = { id: crypto.randomUUID(), runId, seq: 4000 + i, at: 1, body };
                    h.store.emit(project.id, { type: 'stream.item', item });
                }
            });
            const skipUpTo = h.store.headCursor();
            h.store.tx(() => {
                const body = { kind: 'assistant' as const, text: 'Live', done: true };
                const item = { id: crypto.randomUUID(), runId, seq: 5000, at: 1, body };
                h.store.emit(project.id, { type: 'stream.item', item });
            });
            const liveHead = h.store.headCursor();

            const plan = (sql: string, ...params: (string | number)[]) =>
                (h.store.db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>)
                    .map(row => row.detail)
                    .join(' | ');

            expect(
                plan(
                    "SELECT COUNT(*) AS found FROM (SELECT 1 FROM events WHERE cursor > ? AND type <> 'stream.item' LIMIT ?)",
                    before,
                    MAX_REPLAYED_EVENTS + 1
                )
            ).toContain('events_non_item');
            expect(
                plan(
                    "SELECT COUNT(*) AS found FROM (SELECT 1 FROM events WHERE project_id = ? AND cursor > ? AND type <> 'stream.item' LIMIT ?)",
                    project.id,
                    before,
                    MAX_REPLAYED_EVENTS + 1
                )
            ).toContain('events_project_non_item');
            expect(
                plan(
                    "SELECT cursor, at, project_id, data, owner_scoped, owner_backend_id, owner_user_id FROM events WHERE cursor > ? AND cursor <= ? AND type <> 'stream.item' ORDER BY cursor LIMIT ?",
                    before,
                    skipUpTo,
                    200
                )
            ).toContain('events_non_item');
            expect(
                plan(
                    "SELECT cursor, at, project_id, data, owner_scoped, owner_backend_id, owner_user_id FROM events WHERE project_id = ? AND cursor > ? AND cursor <= ? AND type <> 'stream.item' ORDER BY cursor LIMIT ?",
                    project.id,
                    before,
                    skipUpTo,
                    200
                )
            ).toContain('events_project_non_item');

            expect(h.store.hasMoreNonItemEventsAfter(before, MAX_REPLAYED_EVENTS)).toBe(false);
            expect(h.store.hasMoreNonItemEventsAfter(before, MAX_REPLAYED_EVENTS, project.id)).toBe(false);
            const batch = h.store.eventBatchAfter(before, project.id, 200, undefined, skipUpTo);
            expect(batch.rows.map(row => JSON.parse(row.data).type)).toEqual(['chat.upserted', 'stream.item']);
            expect(batch.nextCursor).toBe(liveHead);
        } finally {
            await h.stop();
        }
    });

    test('sends the rest of a batch that stopped when the client fell behind', async () => {
        const source = arrayFeed();
        for (let cursor = 1; cursor <= 6; cursor++) source.add(cursor);
        source.feed.batch = (after, projectId, limit) => ({
            rows: source.feed.rows(after, projectId, limit),
            nextCursor: 6,
        });
        const h = harness({
            feed: source.feed,
            onSend: (setBuffered, frame) => {
                if (frame.type === 'event') setBuffered(INTERACTIVE_HIGH_WATER_BYTES / 2 + 1);
                return undefined;
            },
        });
        h.session.message(JSON.stringify({ v: 1, type: 'subscribe', id: 's', cursor: 0 }));
        for (let drained = 0; drained < 6; drained++) {
            await settle();
            h.setBuffered(0);
            h.session.drain();
        }
        await settle();
        expect(h.frames.filter(frame => frame.type === 'event').map(frame => frame.event.cursor)).toEqual([
            1, 2, 3, 4, 5, 6,
        ]);
        h.session.closedBySocket();
    });

    test('follows the feed from the cursor in order, signals caught-up, then delivers live events', async () => {
        const source = arrayFeed();
        source.add(1);
        source.add(2);
        const h = harness({ feed: source.feed });
        h.session.message(JSON.stringify({ v: 1, type: 'subscribe', id: 's', cursor: 1 }));
        await settle();
        source.add(3);
        await settle();
        expect(h.frames).toEqual([
            { v: 1, type: 'subscribed', id: 's', cursor: 1, head: 2 },
            { v: 1, type: 'event', id: 's', event: { cursor: 2 } },
            { v: 1, type: 'caught-up', id: 's', cursor: 2 },
            { v: 1, type: 'event', id: 's', event: { cursor: 3 } },
        ]);
        h.session.closedBySocket();
    });

    test('does not emit caught-up when subscribing already at head or live-only', async () => {
        const source = arrayFeed();
        source.add(1);
        source.add(2);
        const h = harness({ feed: source.feed });
        h.session.message(JSON.stringify({ v: 1, type: 'subscribe', id: 'at-head', cursor: 2 }));
        h.session.message(JSON.stringify({ v: 1, type: 'subscribe', id: 'live' }));
        await settle();
        expect(h.frames).toEqual([
            { v: 1, type: 'subscribed', id: 'at-head', cursor: 2, head: 2 },
            { v: 1, type: 'subscribed', id: 'live', cursor: 2, head: 2 },
        ]);
        h.session.closedBySocket();
    });

    test('a cursor ahead of the feed is a resync, never a subscription', () => {
        const source = arrayFeed();
        const h = harness({ feed: source.feed });
        h.session.message(JSON.stringify({ v: 1, type: 'subscribe', id: 's', cursor: 5 }));
        expect(h.frames).toEqual([{ v: 1, type: 'resync', id: 's', details: { reason: 'ahead', cursor: 5, head: 0 } }]);
    });

    test('a subscription the pruner passes ends with a resync instead of skipping events', async () => {
        const source = arrayFeed();
        source.add(1);
        const h = harness({ feed: source.feed });
        h.setBuffered(INTERACTIVE_HIGH_WATER_BYTES + 1);
        h.session.message(JSON.stringify({ v: 1, type: 'subscribe', id: 's', cursor: 0 }));
        await settle();
        source.add(2);
        source.add(3);
        source.prune(2);
        h.setBuffered(0);
        h.session.drain();
        await settle();
        expect(h.frames).toEqual([
            { v: 1, type: 'subscribed', id: 's', cursor: 0, head: 1 },
            { v: 1, type: 'resync', id: 's', details: { reason: 'pruned', cursor: 0, head: 3, oldest: 3 } },
        ]);
    });

    test('stops a batch when the buffer passes the high water and goes on from the next cursor after the drain', async () => {
        const source = arrayFeed();
        for (const cursor of [1, 2, 3]) source.add(cursor);
        const h = harness({
            feed: source.feed,
            onSend: (setBuffered, frame) => {
                if (frame.type === 'event') setBuffered(INTERACTIVE_HIGH_WATER_BYTES + 1);
                return undefined;
            },
        });
        h.session.message(JSON.stringify({ v: 1, type: 'subscribe', id: 's', cursor: 0 }));
        await settle();
        expect(h.frames.filter(frame => frame.type === 'event').map(frame => frame.event.cursor)).toEqual([1]);
        expect(h.frames.some(frame => frame.type === 'caught-up')).toBe(false);
        h.setBuffered(0);
        h.session.drain();
        await settle();
        expect(h.frames.filter(frame => frame.type === 'event').map(frame => frame.event.cursor)).toEqual([1, 2]);
        expect(h.frames.some(frame => frame.type === 'caught-up')).toBe(false);
        h.setBuffered(0);
        h.session.drain();
        await settle();
        expect(h.frames.filter(frame => frame.type === 'event').map(frame => frame.event.cursor)).toEqual([1, 2, 3]);
        expect(h.frames.filter(frame => frame.type === 'caught-up')).toEqual([
            { v: 1, type: 'caught-up', id: 's', cursor: 3 },
        ]);
        h.session.closedBySocket();
    });

    test('unsubscribing stops the events and frees the id', async () => {
        const source = arrayFeed();
        const h = harness({ feed: source.feed });
        h.session.message(JSON.stringify({ v: 1, type: 'subscribe', id: 's' }));
        h.session.message(JSON.stringify({ v: 1, type: 'unsubscribe', id: 's' }));
        source.add(1);
        await settle();
        h.request('s', '/v1/read/a');
        await settle();
        expect([h.frames.map(frame => frame.type), h.calls.length]).toEqual([
            ['subscribed', 'unsubscribed', 'request-state', 'request-state'],
            1,
        ]);
    });

    test('refuses subscriptions past the limit', () => {
        const source = arrayFeed();
        const h = harness({ feed: source.feed, limits: { maxSubscriptions: 1 } });
        h.session.message(JSON.stringify({ v: 1, type: 'subscribe', id: 'a' }));
        h.session.message(JSON.stringify({ v: 1, type: 'subscribe', id: 'b' }));
        expect(h.frames.map(frame => [frame.id, frame.type, frame.code])).toEqual([
            ['a', 'subscribed', undefined],
            ['b', 'error', 'overloaded'],
        ]);
    });
});

test('backpressure logs one sanitized transition pair and rate limits repeated stalls', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
    const h = harness({
        diagnostics: { describeRoute: describeInteractiveRoute },
        onSend: setBuffered => {
            setBuffered(123);
            return -1;
        },
    });
    try {
        h.session.open();
        h.request('secret-id', '/v1/read/secret');
        h.request('secret-id2', '/v1/read/secret');
        expect(warn.mock.calls.length).toBe(1);
        h.setBuffered(0);
        h.session.drain();
        const entries = warn.mock.calls.map(([line]) =>
            JSON.parse(String(line).slice('[clowdy] interactive socket '.length))
        );
        expect(entries).toEqual([
            expect.objectContaining({
                event: 'backpressured',
                sessionId: 'ses_test',
                transport: 'local-loopback',
                bufferedBytes: 123,
            }),
            expect.objectContaining({
                event: 'drained',
                sessionId: 'ses_test',
                transport: 'local-loopback',
                bufferedBytes: 0,
                backpressuredMs: expect.any(Number),
            }),
        ]);
        expect(JSON.stringify(entries)).not.toContain('secret');
        h.request('again', '/v1/read/again');
        h.session.drain();
        expect(warn.mock.calls.length).toBe(2);
    } finally {
        h.session.closedBySocket();
        warn.mockRestore();
    }
});

test.each(['local-loopback', 'backend-tunnel', 'backend-socket'] as const)(
    'timeout logs identify the %s session',
    async transport => {
        const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
        const session = new InteractiveSession(
            { send: () => -1, bufferedAmount: () => 12, close: () => undefined },
            {
                protocol: 2,
                admit: admitInteractive,
                dispatch: async () => Response.json(null),
                diagnostics: { describeRoute: describeInteractiveRoute },
            },
            'ses_label',
            transport
        );
        try {
            session.open();
            session.message(
                JSON.stringify({
                    v: 1,
                    type: 'request',
                    id: 'request',
                    method: 'GET',
                    lane: 'background',
                    path: '/v1/projects/private/worktrees',
                    timeoutMs: 10,
                })
            );
            await Bun.sleep(30);
            const line = warn.mock.calls
                .map(([line]) => String(line))
                .find(line => line.startsWith('[clowdy] interactive request '));
            expect(line).toBeDefined();
            expect(JSON.parse(line!.slice('[clowdy] interactive request '.length))).toMatchObject({
                event: 'timeout',
                sessionId: 'ses_label',
                transport,
            });
            expect(line).not.toContain('private');
        } finally {
            session.closedBySocket();
            warn.mockRestore();
        }
    }
);
