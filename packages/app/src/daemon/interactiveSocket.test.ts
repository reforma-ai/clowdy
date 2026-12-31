import { INTERACTIVE_LIMITS, INTERACTIVE_SUBPROTOCOL, PROTOCOL_VERSION, terminalTokenProtocol } from '@clowdy/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { interactiveLane } from './interactiveRoutes';
import {
    DRAIN_POLL_MS,
    InteractiveSocket,
    MAX_QUEUED_BYTES,
    MAX_QUEUED_REQUESTS,
    SEND_HIGH_WATER_BYTES,
    SENT_GRACE_MS,
    SLEEP_GAP_MS,
    SOCKET_IDLE_MS,
    SOCKET_OPEN_TIMEOUT_MS,
    SOCKET_PROBE_TIMEOUT_MS,
    SOCKET_QUICK_RETRIES,
    SOCKET_RECONNECT_MIN_MS,
} from './interactiveSocket';
import { type ScriptedSocket, scriptedSockets } from './testing';
import { type FeedStatus, TransportError } from './transport';

import type { InteractiveSocketOptions } from './interactiveSocket';

function session(options: Partial<InteractiveSocketOptions> = {}) {
    const { open, sockets } = scriptedSockets();
    const socket = new InteractiveSocket({
        name: 'fg',
        lanes: ['control', 'interactive'],
        address: () => ({ url: 'http://127.0.0.1:4310', token: 'secret' }),
        open,
        ...options,
    });
    const at = (index: number): ScriptedSocket => {
        const found = sockets[index];
        if (!found) throw new Error(`No socket ${index}`);
        return found;
    };
    const requests = (index = 0) => at(index).sent.filter(frame => frame.type === 'request');
    return { socket, sockets, at, requests };
}

const read = (path = '/v1/snapshot', signal?: AbortSignal) =>
    ({ lane: 'interactive', method: 'GET', path, ...(signal && { signal }) }) as const;

beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('InteractiveSocket requests', () => {
    it('opens one socket with the subprotocol and the bearer, sends after ready and matches answers out of order', async () => {
        const { socket, sockets, at, requests } = session();
        const first = socket.request(read('/v1/snapshot'));
        const second = socket.request({ lane: 'control', method: 'POST', path: '/v1/commands', body: { type: 'x' } });

        expect(sockets).toHaveLength(1);
        expect(at(0).url).toBe('ws://127.0.0.1:4310/v1/interactive?protocol=2');
        expect(at(0).protocols[0]).toBe('clowdy.interactive.v1');
        expect(at(0).protocols[1]).not.toContain('secret');
        expect(at(0).sent).toEqual([]);

        at(0).ready();
        // The command is on the control lane: it is sent first.
        expect(requests().map(frame => [frame.lane, frame.method, frame.path, frame.body])).toEqual([
            ['control', 'POST', '/v1/commands', { type: 'x' }],
            ['interactive', 'GET', '/v1/snapshot', undefined],
        ]);
        at(0).reply({ type: 'response', id: requests()[1]!.id, status: 200, body: { cursor: 1 } });
        at(0).reply({ type: 'response', id: requests()[0]!.id, status: 404, body: { ok: false } });

        expect(await first).toEqual({ status: 200, body: { cursor: 1 } });
        expect(await second).toEqual({ status: 404, body: { ok: false } });
    });

    it("keeps at most the session's pending requests on the socket and sends the next as one ends", async () => {
        const { socket, at, requests } = session();
        const answers = [1, 2, 3].map(index => socket.request(read(`/v1/tasks/t${index}/detail`)));
        at(0).ready({ maxPending: 2 });

        expect(requests()).toHaveLength(2);
        expect(socket.load).toEqual({ inFlight: 2, queued: 1, subscriptions: 0 });
        at(0).reply({ type: 'response', id: requests()[0]!.id, status: 200, body: 1 });
        expect(requests()).toHaveLength(3);
        expect(requests()[2]!.path).toBe('/v1/tasks/t3/detail');
        expect(await answers[0]).toEqual({ status: 200, body: 1 });
    });

    it.each([
        ['a daemon with permits for them', { maxPending: 6, maxSlow: 4 }, 3],
        ['an older daemon, which runs them on its background permits', { maxPending: 64 }, 3],
    ])('holds slow reads back for %s, so cheap reads pass them', async (_name, limits, slots) => {
        const { socket, at, requests } = session({ lanes: ['interactive', 'background'], name: 'bg' });
        const ask = (path: string) =>
            void socket.request({ lane: 'background', method: 'GET', path }).catch(() => undefined);
        for (let index = 0; index < 5; index++) ask(`/v1/projects/p${index}/worktrees?folderId=f`);
        at(0).ready(limits);
        expect(requests()).toHaveLength(slots);
        ask('/v1/servers');
        ask('/v1/skills');
        expect(
            requests()
                .slice(slots)
                .map(frame => frame.path)
        ).toEqual(['/v1/servers', '/v1/skills']);
        expect(socket.load).toMatchObject({ inFlight: slots + 2, queued: 5 - slots });

        // A cheap answer frees no slow slot; a slow one sends the next slow read, in the order they were asked.
        at(0).reply({ type: 'response', id: requests()[slots]!.id, status: 200, body: [] });
        expect(requests()).toHaveLength(slots + 2);
        at(0).reply({ type: 'response', id: requests()[1]!.id, status: 200, body: [] });
        expect(requests().at(-1)!.path).toBe('/v1/projects/p3/worktrees?folderId=f');
        socket.close();
        expect(socket.queuedBytes).toBe(0);
    });

    it('refuses a request at once when too many wait, without sending it', async () => {
        const { socket, at } = session();
        const waiting = Array.from({ length: MAX_QUEUED_REQUESTS }, () => socket.request(read()));

        await expect(socket.request(read())).rejects.toMatchObject({
            code: 'overloaded',
            outcome: 'not_started',
            status: 503,
        });
        socket.close();
        await Promise.allSettled(waiting);
        expect(at(0).sent).toEqual([]);
    });

    it('turns an error frame into a TransportError with its outcome and the status callers branch on', async () => {
        const { socket, at, requests } = session();
        const pending = socket.request({
            lane: 'interactive',
            method: 'POST',
            path: '/v1/projects/p/git/push',
            body: {},
        });
        at(0).ready();
        at(0).reply({
            type: 'error',
            id: requests()[0]!.id,
            code: 'timeout',
            message: 'The request took longer than its time limit',
            outcome: 'unknown',
        });

        const error = await pending.catch(caught => caught);
        expect(error).toBeInstanceOf(TransportError);
        expect(error).toMatchObject({ code: 'timeout', outcome: 'unknown', status: 504 });
    });

    it('drops a request aborted before it was sent, and sends nothing for it', async () => {
        const { socket, at, requests } = session();
        const controller = new AbortController();
        const pending = socket.request(read('/v1/snapshot', controller.signal));
        controller.abort();
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });

        at(0).ready();
        expect(requests()).toEqual([]);
    });

    it('cancels a sent request, rejects at once and holds its slot until the daemon ends it', async () => {
        const { socket, at, requests } = session();
        const controller = new AbortController();
        const pending = socket.request(read('/v1/snapshot', controller.signal));
        at(0).ready({ maxPending: 1 });
        const next = socket.request(read('/v1/power'));
        const id = requests()[0]!.id;

        controller.abort();
        await expect(pending).rejects.toBe(controller.signal.reason);
        expect(at(0).sent.at(-1)).toEqual({ v: 1, type: 'cancel', id });
        expect(requests()).toHaveLength(1);

        // The late answer of the canceled route is dropped; its error frees the slot.
        at(0).reply({ type: 'error', id, code: 'canceled', message: 'The request was canceled', outcome: 'unknown' });
        expect(requests()).toHaveLength(2);
        at(0).reply({ type: 'response', id: requests()[1]!.id, status: 200, body: { sleepMode: 'never' } });
        expect(await next).toEqual({ status: 200, body: { sleepMode: 'never' } });
    });
});

describe('InteractiveSocket send bounds', () => {
    const write = (size: number, signal?: AbortSignal) =>
        ({
            lane: 'interactive',
            method: 'POST',
            path: '/v1/projects/p/fs/search',
            body: { query: 'x'.repeat(size) },
            ...(signal && { signal }),
        }) as const;

    it('holds request frames while the send buffer is over the high water and sends them as it drains', async () => {
        const { socket, at, requests } = session();
        const first = socket.request(read('/v1/snapshot'));
        at(0).bufferedAmount = SEND_HIGH_WATER_BYTES + 1;
        at(0).ready();
        const second = socket.request(read('/v1/power'));

        await vi.advanceTimersByTimeAsync(DRAIN_POLL_MS * 4);
        expect(requests()).toEqual([]);
        expect(socket.load.queued).toBe(2);

        at(0).bufferedAmount = 0;
        await vi.advanceTimersByTimeAsync(DRAIN_POLL_MS);
        expect(requests().map(frame => frame.path)).toEqual(['/v1/snapshot', '/v1/power']);
        expect(socket.queuedBytes).toBe(0);
        for (const frame of requests()) at(0).reply({ type: 'response', id: frame.id, status: 200, body: {} });
        await Promise.all([first, second]);
    });

    it('still sends a cancel while request frames are held back', async () => {
        const { socket, at, requests } = session();
        const controller = new AbortController();
        const pending = socket.request(read('/v1/snapshot', controller.signal)).catch(error => error);
        at(0).ready();
        const id = requests()[0]!.id;
        at(0).bufferedAmount = SEND_HIGH_WATER_BYTES + 1;
        controller.abort();

        expect(await pending).toMatchObject({ name: 'AbortError' });
        expect(at(0).sent.at(-1)).toEqual({ v: 1, type: 'cancel', id });
    });

    it('bounds the bytes that wait, together, and refuses the request that would pass the bound without sending it', async () => {
        const { socket, at } = session();
        const size = 900 * 1024;
        const fitting = Math.floor(MAX_QUEUED_BYTES / (size + 200));
        const waiting = Array.from({ length: fitting }, () => socket.request(write(size)).catch(error => error));

        expect(socket.queuedBytes).toBeGreaterThan(MAX_QUEUED_BYTES - size - 200);
        expect(socket.queuedBytes).toBeLessThanOrEqual(MAX_QUEUED_BYTES);
        await expect(socket.request(write(size))).rejects.toMatchObject({
            code: 'overloaded',
            outcome: 'not_started',
            status: 503,
        });
        // A small request still fits.
        const small = socket.request(read()).catch(error => error);
        socket.close();
        for (const outcome of await Promise.all([...waiting, small]))
            expect(outcome).toMatchObject({ outcome: 'not_started' });
        expect(socket.queuedBytes).toBe(0);
        expect(at(0).sent).toEqual([]);
    });

    it('refuses a frame over the socket limit before queueing it', async () => {
        const { socket } = session();
        await expect(socket.request(write(1024 * 1024))).rejects.toMatchObject({
            code: 'invalid_frame',
            outcome: 'not_started',
            status: 413,
        });
        expect(socket.queuedBytes).toBe(0);
    });

    it('frees the bytes of a waiting request its caller aborts, and never sends it', async () => {
        const { socket, at, requests } = session();
        const controller = new AbortController();
        const pending = socket.request(write(1000, controller.signal)).catch(error => error);
        expect(socket.queuedBytes).toBeGreaterThan(1000);
        controller.abort();

        expect(await pending).toMatchObject({ name: 'AbortError' });
        expect(socket.queuedBytes).toBe(0);
        at(0).ready();
        expect(requests()).toEqual([]);
    });

    it('fails a request that waited past its time limit as not started, and never sends it later', async () => {
        const { socket, at, requests } = session();
        const pending = socket.request({ ...read(), timeoutMs: 1000 }).catch(error => error);
        at(0).bufferedAmount = SEND_HIGH_WATER_BYTES + 1;
        at(0).ready();
        await vi.advanceTimersByTimeAsync(1000);

        expect(await pending).toMatchObject({ code: 'timeout', outcome: 'not_started', status: 504 });
        at(0).bufferedAmount = 0;
        await vi.advanceTimersByTimeAsync(DRAIN_POLL_MS * 2);
        expect(requests()).toEqual([]);
        expect(socket.queuedBytes).toBe(0);
    });

    it('retires a socket whose sent request goes unanswered past its limit, though other traffic keeps it busy', async () => {
        const { socket, sockets, at, requests } = session();
        const overdue = socket.request({ ...read('/v1/snapshot'), timeoutMs: 1000 }).catch(error => error);
        const sibling = socket
            .request({ lane: 'interactive', method: 'POST', path: '/v1/projects/p/git/commit', body: {} })
            .catch(error => error);
        at(0).ready({ maxPending: 2 });
        const waiting = socket.request(read('/v1/power'));
        expect(requests(0).map(frame => frame.path)).toEqual(['/v1/snapshot', '/v1/projects/p/git/commit']);
        expect(requests(0)[0]).toMatchObject({ timeoutMs: 1000 });

        // Frames keep arriving, so liveness alone would keep this socket.
        for (let elapsed = 0; elapsed < 1000 + SENT_GRACE_MS; elapsed += 1000) {
            at(0).reply({ type: 'unsubscribed', id: 'noise' });
            await vi.advanceTimersByTimeAsync(1000);
        }

        expect(await overdue).toMatchObject({ code: 'timeout', outcome: 'unknown', status: 504 });
        // Everything the retired socket carried is unknown, and none of it is sent again.
        expect(await sibling).toMatchObject({ code: 'disconnected', outcome: 'unknown' });
        expect(at(0).closedWith?.code).toBe(4008);
        await vi.advanceTimersByTimeAsync(SOCKET_RECONNECT_MIN_MS);
        expect(sockets).toHaveLength(2);
        at(1).ready({ maxPending: 2 });
        expect(requests(1).map(frame => frame.path)).toEqual(['/v1/power']);
        at(1).reply({ type: 'response', id: requests(1)[0]!.id, status: 200, body: 1 });
        expect(await waiting).toEqual({ status: 200, body: 1 });
    });

    it('retires the socket when a request its caller canceled is never ended by the daemon either', async () => {
        const { socket, at } = session();
        const controller = new AbortController();
        const canceled = socket
            .request({ ...read('/v1/snapshot', controller.signal), timeoutMs: 1000 })
            .catch(error => error);
        at(0).ready({ maxPending: 1 });
        controller.abort();
        expect(await canceled).toMatchObject({ name: 'AbortError' });
        const next = socket.request(read('/v1/power')).catch(error => error);

        for (let elapsed = 0; elapsed < 1000 + SENT_GRACE_MS; elapsed += 1000) {
            at(0).reply({ type: 'unsubscribed', id: 'noise' });
            await vi.advanceTimersByTimeAsync(1000);
        }

        expect(at(0).closedWith?.code).toBe(4008);
        // The queued request was never handed to the retired socket: it waits for the next one.
        expect(at(0).sent.filter(frame => frame.type === 'request')).toHaveLength(1);
        expect(socket.load.queued).toBe(1);
        socket.close();
        expect(await next).toMatchObject({ outcome: 'not_started' });
    });

    it('keeps the socket when the daemon ends an overdue-looking request in time', async () => {
        const { socket, at, requests } = session();
        const pending = socket.request({ ...read(), timeoutMs: 1000 });
        at(0).ready();
        await vi.advanceTimersByTimeAsync(1000);
        at(0).reply({ type: 'error', id: requests()[0]!.id, code: 'timeout', message: 'late', outcome: 'unknown' });
        await expect(pending).rejects.toMatchObject({ code: 'timeout', outcome: 'unknown' });
        await vi.advanceTimersByTimeAsync(SENT_GRACE_MS * 2);
        expect(at(0).closedWith).toBeUndefined();
    });

    it('sends nothing on a socket that is closing, and carries what waits to the next socket instead of calling it unknown', async () => {
        const { socket, sockets, at, requests } = session();
        const first = socket.request(read('/v1/snapshot'));
        const waiting = socket.request(read('/v1/power'));
        at(0).ready({ maxPending: 1 });
        at(0).readyState = 2;
        at(0).reply({ type: 'response', id: requests()[0]!.id, status: 200, body: 'a' });
        expect(await first).toEqual({ status: 200, body: 'a' });
        expect(requests()).toHaveLength(1);

        at(0).drop(1001);
        await vi.advanceTimersByTimeAsync(SOCKET_RECONNECT_MIN_MS);
        expect(sockets).toHaveLength(2);
        at(1).ready();
        expect(requests(1).map(frame => frame.path)).toEqual(['/v1/power']);
        at(1).reply({ type: 'response', id: requests(1)[0]!.id, status: 200, body: 'b' });
        expect(await waiting).toEqual({ status: 200, body: 'b' });
    });
});

describe('InteractiveSocket connection loss', () => {
    it('ends what the socket carried as unknown, never resends it, and sends what still waited on the next socket', async () => {
        const { socket, sockets, at, requests } = session();
        const write = socket.request({
            lane: 'interactive',
            method: 'POST',
            path: '/v1/projects/p/git/commit',
            body: {},
        });
        at(0).ready({ maxPending: 1 });
        const waiting = socket.request(read('/v1/snapshot'));
        at(0).drop(1006);

        await expect(write).rejects.toMatchObject({ code: 'disconnected', outcome: 'unknown' });
        await vi.advanceTimersByTimeAsync(SOCKET_RECONNECT_MIN_MS);
        expect(sockets).toHaveLength(2);
        at(1).ready();
        expect(requests(1).map(frame => frame.path)).toEqual(['/v1/snapshot']);
        at(1).reply({ type: 'response', id: requests(1)[0]!.id, status: 200, body: {} });
        expect(await waiting).toEqual({ status: 200, body: {} });
    });

    it('fails waiting requests as not started when no socket can be opened, and opens again on the next request', async () => {
        const { socket, sockets, at } = session();
        const pending = socket.request(read());
        at(0).drop(1006);

        await expect(pending).rejects.toMatchObject({ code: 'unreachable', outcome: 'not_started' });
        const retry = socket.request(read());
        expect(sockets).toHaveLength(2);
        at(1).ready();
        at(1).reply({ type: 'response', id: at(1).sent[0]!.id, status: 200, body: 'ok' });
        expect(await retry).toEqual({ status: 200, body: 'ok' });
    });

    it('gives up on a socket that does not open in time, as an open that failed', async () => {
        const { socket, at } = session();
        const pending = socket.request(read()).catch(error => error);
        await vi.advanceTimersByTimeAsync(SOCKET_OPEN_TIMEOUT_MS);

        expect(await pending).toMatchObject({ code: 'unreachable', outcome: 'not_started' });
        expect(at(0).closedWith?.code).toBe(1000);
    });

    it('stops after a refused credential and asks nothing more until it is reset', async () => {
        const diagnose = vi.fn(async () => 401);
        const { socket, sockets, at } = session({ diagnose });
        const pending = socket.request(read());
        at(0).drop(1006);
        await expect(pending).rejects.toMatchObject({ outcome: 'not_started' });
        await vi.advanceTimersByTimeAsync(1);

        expect(diagnose).toHaveBeenCalledTimes(1);
        await expect(socket.request(read())).rejects.toMatchObject({ code: 'refused', status: 401 });
        expect(sockets).toHaveLength(1);

        socket.reset();
        const again = socket.request(read());
        expect(sockets).toHaveLength(2);
        at(1).ready();
        at(1).reply({ type: 'response', id: at(1).sent[0]!.id, status: 200, body: null });
        expect(await again).toEqual({ status: 200, body: null });
    });

    it('keeps queued requests across transient reconnect failures after an established session', async () => {
        const { socket, sockets, at, requests } = session();
        const first = socket.request(read('/v1/health'));
        at(0).ready();
        at(0).reply({ type: 'response', id: requests(0)[0]!.id, status: 200, body: { ok: true } });
        expect(await first).toEqual({ status: 200, body: { ok: true } });

        at(0).drop(1006);
        // Request queued after drop opens socket #1 immediately; a failed open keeps it queued for socket #2.
        const queued = socket.request(read('/v1/snapshot'));
        expect(sockets).toHaveLength(2);
        at(1).drop(1006);
        await vi.advanceTimersByTimeAsync(SOCKET_RECONNECT_MIN_MS);
        expect(sockets).toHaveLength(3);
        at(2).ready();
        at(2).reply({ type: 'response', id: requests(2)[0]!.id, status: 200, body: { cursor: 1 } });
        expect(await queued).toEqual({ status: 200, body: { cursor: 1 } });
    });

    it('refreshes an expired token on 401 diagnose before stopping, and revives a stopped socket on reviveAuth', async () => {
        let token = 'expired';
        let status = 401;
        const diagnose = vi.fn(async () => status);
        const refreshToken = vi.fn(async () => {
            token = 'fresh';
            status = 400;
            return true;
        });
        const { socket, sockets, at, requests } = session({
            address: () => ({ url: 'http://127.0.0.1:4310', token }),
            diagnose,
            refreshToken,
        });
        // Cold open fails with 401 diagnose -> refreshToken recovers and reconnects with fresh token.
        socket.subscribe(
            0,
            () => undefined,
            () => undefined
        );
        at(0).drop(1006);
        await vi.advanceTimersByTimeAsync(1);
        expect(refreshToken).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(SOCKET_RECONNECT_MIN_MS);
        expect(sockets).toHaveLength(2);
        expect(at(1).protocols).toEqual([INTERACTIVE_SUBPROTOCOL, terminalTokenProtocol(token)]);
        at(1).ready();

        // If refresh fails, socket stops with 401 until reviveAuth() is called later.
        refreshToken.mockResolvedValueOnce(false);
        status = 401;
        at(1).drop(1006);
        await vi.advanceTimersByTimeAsync(SOCKET_RECONNECT_MIN_MS);
        at(2).drop(1006);
        await vi.advanceTimersByTimeAsync(1);
        await expect(socket.request(read())).rejects.toMatchObject({ code: 'refused', status: 401 });

        token = 'revived';
        socket.reviveAuth();
        expect(sockets).toHaveLength(4);
        const recovered = socket.request(read());
        at(3).ready();
        at(3).reply({ type: 'response', id: requests(3)[0]!.id, status: 200, body: 'ok' });
        expect(await recovered).toEqual({ status: 200, body: 'ok' });
    });

    it.each([
        [1008, 'policy'],
        [4400, 'unsupported'],
    ])('does not reconnect after close code %i (%s)', async code => {
        const statuses: FeedStatus[] = [];
        const { socket, sockets, at } = session({ lanes: ['background'], name: 'bg' });
        socket.subscribe(
            0,
            () => undefined,
            status => statuses.push(status)
        );
        at(0).ready();
        at(0).drop(code);
        await vi.advanceTimersByTimeAsync(60_000);

        expect(sockets).toHaveLength(1);
        await expect(socket.request({ lane: 'background', method: 'GET', path: '/v1/agents' })).rejects.toMatchObject({
            code: 'unsupported',
        });
        expect(statuses.at(-1)).toBe('reconnecting');
    });

    it('refuses a daemon of another protocol major after ready', async () => {
        const { socket, at } = session();
        const pending = socket.request(read());
        at(0).ready({}, 99);

        await expect(pending).rejects.toMatchObject({ code: 'unsupported', outcome: 'not_started' });
        expect(at(0).closedWith?.code).toBe(1000);
        expect(at(0).sent).toEqual([]);
    });

    it('preserves queued requests across cold-open 401 refresh and fails with 403 refused on 403 diagnose', async () => {
        let token = 'expired';
        let status = 401;
        const diagnose = vi.fn(async () => status);
        const refreshToken = vi.fn(async () => {
            token = 'fresh';
            status = 400;
            return true;
        });
        const { socket, sockets, at, requests } = session({
            address: () => ({ url: 'http://127.0.0.1:4310', token }),
            diagnose,
            refreshToken,
        });

        // Cold-open request survives 401 diagnose + token refresh and completes on the reconnected socket.
        const pending = socket.request(read('/v1/snapshot'));
        at(0).drop(1006);
        await vi.advanceTimersByTimeAsync(1);
        expect(refreshToken).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(SOCKET_RECONNECT_MIN_MS);
        expect(sockets).toHaveLength(2);
        expect(at(1).protocols).toEqual([INTERACTIVE_SUBPROTOCOL, terminalTokenProtocol('fresh')]);
        at(1).ready();
        expect(requests(1).map(frame => frame.path)).toEqual(['/v1/snapshot']);
        at(1).reply({ type: 'response', id: requests(1)[0]!.id, status: 200, body: { ok: true } });
        expect(await pending).toEqual({ status: 200, body: { ok: true } });

        // Cold-open 403 rejects the queued request with 403 refused instead of 503 unreachable.
        const forbidden = session({ diagnose: vi.fn(async () => 403) });
        const blocked = forbidden.socket.request(read('/v1/snapshot'));
        forbidden.at(0).drop(1006);
        await expect(blocked).rejects.toMatchObject({ code: 'refused', outcome: 'not_started', status: 403 });
    });

    it('invalidates an in-flight diagnose probe when reviveAuth runs after token rotation', async () => {
        let answer: (status: number) => void = () => undefined;
        const diagnose = vi.fn(() => new Promise<number>(resolve => (answer = resolve)));
        const refreshToken = vi.fn(async () => true);
        let token = 'old-token';
        const { socket, sockets, at, requests } = session({
            address: () => ({ url: 'http://127.0.0.1:4310', token }),
            diagnose,
            refreshToken,
        });

        const pending = socket.request(read('/v1/snapshot'));
        at(0).drop(1006);
        expect(diagnose).toHaveBeenCalledTimes(1);

        // External token rotation happens while diagnose() for the old token is still pending.
        token = 'rotated-token';
        socket.reviveAuth();
        expect(sockets).toHaveLength(2);
        expect(at(1).protocols).toEqual([INTERACTIVE_SUBPROTOCOL, terminalTokenProtocol('rotated-token')]);

        // Stale 401 answer from the previous token must not stop the socket or trigger refreshToken.
        answer(401);
        await vi.advanceTimersByTimeAsync(1);
        expect(refreshToken).not.toHaveBeenCalled();

        at(1).ready();
        at(1).reply({ type: 'response', id: requests(1)[0]!.id, status: 200, body: { ok: true } });
        expect(await pending).toEqual({ status: 200, body: { ok: true } });
    });

    it('clears pending reconnect timers on close and when the last queued request times out', async () => {
        const first = session();
        const req = first.socket.request(read('/v1/health'));
        first.at(0).ready();
        first.at(0).reply({ type: 'response', id: first.requests(0)[0]!.id, status: 200, body: {} });
        await req;
        first.at(0).drop(1006);
        const queued = first.socket.request({ ...read('/v1/snapshot'), timeoutMs: 200 });
        first.at(1).drop(1006);
        await expect(
            Promise.all([queued.catch(error => error), vi.advanceTimersByTimeAsync(200)]).then(([err]) => err)
        ).resolves.toMatchObject({ code: 'timeout', outcome: 'not_started', status: 504 });
        // No reconnect should open after the last queued request timed out.
        await vi.advanceTimersByTimeAsync(SOCKET_RECONNECT_MIN_MS * 2);
        expect(first.sockets).toHaveLength(2);

        const second = session();
        second.socket.subscribe(
            0,
            () => undefined,
            () => undefined
        );
        second.at(0).ready();
        second.at(0).drop(1006);
        second.socket.close();
        await vi.advanceTimersByTimeAsync(SOCKET_RECONNECT_MIN_MS * 2);
        expect(second.sockets).toHaveLength(1);
    });

    it('ignores what a probe of the previous address answers after the daemon moved', async () => {
        let answer: (status: number) => void = () => undefined;
        const diagnose = vi.fn(() => new Promise<number>(resolve => (answer = resolve)));
        const statuses: FeedStatus[] = [];
        const { socket, sockets, at, requests } = session({ diagnose, lanes: ['background'], name: 'bg' });
        const pending = socket.request({ lane: 'background', method: 'GET', path: '/v1/agents' });
        at(0).drop(1006);
        expect(diagnose).toHaveBeenCalledTimes(1);

        // The daemon moved while the probe of its old address was out; that probe then answers as a refusal.
        socket.reset();
        answer(401);
        await vi.advanceTimersByTimeAsync(1);

        socket.subscribe(
            0,
            () => undefined,
            status => statuses.push(status)
        );
        expect(sockets).toHaveLength(2);
        at(1).ready();
        const subFrame = at(1).sent.find(frame => frame.type === 'subscribe');
        expect(subFrame).toBeDefined();
        at(1).reply({ type: 'subscribed', id: subFrame!.id, cursor: 0 });
        at(1).reply({ type: 'response', id: requests(1)[0]!.id, status: 200, body: [] });
        expect(await pending).toEqual({ status: 200, body: [] });
        expect(statuses).toEqual(['connected']);
    });

    it('closes the old socket when the daemon moves and leaves its requests unknown', async () => {
        let port = 4310;
        const { socket, sockets, at } = session({
            address: () => ({ url: `http://127.0.0.1:${port}`, token: 'secret' }),
        });
        const pending = socket.request(read());
        at(0).ready();
        port = 4311;
        socket.reset();

        await expect(pending).rejects.toMatchObject({ outcome: 'unknown' });
        expect(at(0).closedWith?.code).toBe(1000);
        void socket.request(read());
        expect(sockets).toHaveLength(2);
        expect(at(1).url).toBe('ws://127.0.0.1:4311/v1/interactive?protocol=2');
    });
});

describe('InteractiveSocket after a long gap', () => {
    it.each([true, undefined])('asks to skip messages only when the daemon takes it (%s)', canSkipItems => {
        const statuses: unknown[] = [];
        const { socket, at } = session({ lanes: ['background'], name: 'bg' });
        socket.subscribe(
            7,
            () => undefined,
            (...status) => statuses.push(status)
        );
        at(0).readyState = 1;
        at(0).reply({
            type: 'ready',
            session: 's',
            protocol: PROTOCOL_VERSION,
            limits: INTERACTIVE_LIMITS,
            canSkipItems,
        });
        const { id, skipItems } = at(0).sent[0]!;
        expect(skipItems).toBe(canSkipItems);
        at(0).reply({ type: 'subscribed', id, cursor: 7, itemsSkipped: canSkipItems });
        expect(statuses).toEqual([['connected', canSkipItems, { catchingUp: false, legacy: true }]]);
    });

    it('signals catchingUp when head is ahead of cursor, then caughtUp and advances cursor past skipped events', async () => {
        const statuses: unknown[] = [];
        const events: number[] = [];
        const { socket, at } = session({ lanes: ['background'], name: 'bg' });
        socket.subscribe(
            7,
            event => events.push(event.cursor),
            (...status) => statuses.push(status)
        );
        at(0).ready();
        const { id } = at(0).sent[0]!;
        at(0).reply({ type: 'subscribed', id, cursor: 7, head: 15, itemsSkipped: true });
        at(0).reply({
            type: 'event',
            id,
            event: { cursor: 10, at: 1, projectId: 'p', data: { type: 'agents.changed' } },
        });
        at(0).reply({ type: 'caught-up', id, cursor: 15 });
        expect(events).toEqual([10]);
        expect(statuses).toEqual([
            ['connected', true, { head: 15, catchingUp: true }],
            ['connected', undefined, { head: 15, catchingUp: false, caughtUp: true }],
        ]);

        // Reconnect resumes from 15 (the caught-up cursor), not 10.
        at(0).drop(1006);
        await vi.advanceTimersByTimeAsync(SOCKET_RECONNECT_MIN_MS);
        at(1).ready();
        expect(at(1).sent[0]).toMatchObject({ type: 'subscribe', cursor: 15 });
    });

    it('signals catchingUp false when subscribed head matches cursor and forwards behind resync', () => {
        const statuses: unknown[] = [];
        const { socket, at } = session({ lanes: ['background'], name: 'bg' });
        socket.subscribe(
            7,
            () => undefined,
            (...status) => statuses.push(status)
        );
        at(0).ready();
        const { id } = at(0).sent[0]!;
        at(0).reply({ type: 'subscribed', id, cursor: 7, head: 7 });
        at(0).reply({ type: 'resync', id, details: { reason: 'behind', cursor: 7, head: 500 } });
        expect(statuses).toEqual([['connected', undefined, { head: 7, catchingUp: false }], ['resync']]);
    });
});

describe('InteractiveSocket liveness', () => {
    it('drops a socket whose subscription the daemon never confirms and subscribes again on a new one', async () => {
        const statuses: FeedStatus[] = [];
        const { socket, sockets, at } = session({ lanes: ['background'], name: 'bg' });
        socket.subscribe(
            7,
            () => undefined,
            status => statuses.push(status)
        );
        at(0).ready();
        expect(at(0).sent[0]).toMatchObject({ type: 'subscribe', cursor: 7 });

        await vi.advanceTimersByTimeAsync(SOCKET_PROBE_TIMEOUT_MS + 5_000);
        expect(at(0).closedWith?.code).toBe(4000);
        await vi.advanceTimersByTimeAsync(SOCKET_RECONNECT_MIN_MS);
        expect(sockets).toHaveLength(2);
        at(1).ready();
        const again = at(1).sent.find(frame => frame.type === 'subscribe')!;
        expect(again).toMatchObject({ cursor: 7 });
        at(1).reply({ type: 'subscribed', id: again.id, cursor: 7 });
        expect(statuses).toEqual(['reconnecting', 'connected']);

        // A confirmed subscription is left alone, however quiet the feed.
        await vi.advanceTimersByTimeAsync(SOCKET_PROBE_TIMEOUT_MS * 2);
        expect(at(1).closedWith).toBeUndefined();
    });

    it('probes a silent socket that has work, keeps it when anything answers and drops it when nothing does', async () => {
        const { socket, sockets, at } = session();
        const outcome = socket.request({ ...read(), timeoutMs: 300_000 }).catch(error => error);
        at(0).ready();
        const request = at(0).sent.find(frame => frame.type === 'request')!;
        at(0).reply({ type: 'request-state', id: request.id, state: 'started' });

        await vi.advanceTimersByTimeAsync(SOCKET_IDLE_MS + 5_000);
        const probe = at(0).sent.find(frame => frame.type === 'subscribe');
        expect(probe).toMatchObject({ type: 'subscribe', id: expect.stringContaining('probe') });
        expect(probe).not.toHaveProperty('cursor');
        at(0).reply({ type: 'subscribed', id: probe!.id, cursor: 7 });
        expect(at(0).sent.at(-1)).toEqual({ v: 1, type: 'unsubscribe', id: probe!.id });

        await vi.advanceTimersByTimeAsync(SOCKET_IDLE_MS + SOCKET_PROBE_TIMEOUT_MS + 10_000);
        expect(await outcome).toMatchObject({ code: 'disconnected', outcome: 'unknown' });
        expect(at(0).closedWith?.code).toBe(4000);
        expect(sockets).toHaveLength(1);
    });

    it('sends no probe on an idle socket', async () => {
        const { socket, at } = session();
        void socket.request(read()).catch(() => undefined);
        at(0).ready();
        at(0).reply({ type: 'response', id: at(0).sent[0]!.id, status: 200, body: {} });
        await vi.advanceTimersByTimeAsync(SOCKET_IDLE_MS * 3);

        expect(at(0).sent).toHaveLength(1);
    });

    it('probes an idle open socket on wake, keeps it when answered, and drops it if unanswered', async () => {
        const { socket, sockets, at } = session();
        const first = socket.request(read());
        at(0).ready();
        at(0).reply({ type: 'response', id: at(0).sent[0]!.id, status: 200, body: {} });
        await expect(first).resolves.toEqual({ status: 200, body: {} });

        socket.wake();
        const answeredProbe = at(0)
            .sent.filter(frame => frame.type === 'subscribe')
            .at(-1)!;
        expect(answeredProbe.id).toContain('probe');
        at(0).reply({ type: 'subscribed', id: answeredProbe.id, cursor: 0 });
        await vi.advanceTimersByTimeAsync(SOCKET_PROBE_TIMEOUT_MS);
        expect(at(0).closedWith).toBeUndefined();

        socket.wake();
        const missedProbe = at(0)
            .sent.filter(frame => frame.type === 'subscribe')
            .at(-1)!;
        expect(missedProbe.id).not.toBe(answeredProbe.id);

        await vi.advanceTimersByTimeAsync(SOCKET_PROBE_TIMEOUT_MS);
        // The timeout yields once for frames that wait to be read before it drops the socket.
        await vi.advanceTimersByTimeAsync(1);
        expect(at(0).closedWith?.code).toBe(4000);
        expect(sockets).toHaveLength(1);

        // Next request opens a fresh socket rather than hanging on the dead one.
        const next = socket.request(read());
        expect(sockets).toHaveLength(2);
        at(1).ready();
        at(1).reply({ type: 'response', id: at(1).sent[0]!.id, status: 200, body: { ok: true } });
        await expect(next).resolves.toEqual({ status: 200, body: { ok: true } });
    });

    it('reads frames that waited behind a busy window before dropping a socket on a probe timeout', async () => {
        let now = 0;
        const { socket, sockets, at } = session({ lanes: ['background'], name: 'bg', now: () => now });
        socket.subscribe(
            0,
            () => undefined,
            () => undefined
        );
        at(0).ready();
        at(0).reply({ type: 'subscribed', id: at(0).sent[0]!.id, cursor: 0 });

        now += SOCKET_IDLE_MS;
        await vi.advanceTimersByTimeAsync(5_000);
        const probe = at(0)
            .sent.filter(frame => frame.type === 'subscribe')
            .at(-1)!;
        expect(probe.id).toContain('probe');

        // The probe deadline passes while the window is busy: the liveness tick runs before the answer is read.
        now += SOCKET_PROBE_TIMEOUT_MS + 1_000;
        await vi.advanceTimersByTimeAsync(5_000);
        expect(at(0).closedWith).toBeUndefined();
        at(0).reply({ type: 'subscribed', id: probe.id, cursor: 0 });
        await vi.advanceTimersByTimeAsync(1);
        expect(at(0).closedWith).toBeUndefined();
        expect(sockets).toHaveLength(1);

        // Still nothing after the yield: the socket goes.
        now += SOCKET_IDLE_MS;
        await vi.advanceTimersByTimeAsync(5_000);
        now += SOCKET_PROBE_TIMEOUT_MS + 1_000;
        await vi.advanceTimersByTimeAsync(5_000);
        await vi.advanceTimersByTimeAsync(1);
        expect(at(0).closedWith?.code).toBe(4000);
    });

    it('re-arms an in-flight probe across a sleep clock jump instead of dropping a live socket', async () => {
        let now = 0;
        const { socket, sockets, at } = session({
            lanes: ['background'],
            name: 'bg',
            now: () => now,
        });
        const statuses: FeedStatus[] = [];
        socket.subscribe(
            0,
            () => undefined,
            status => statuses.push(status)
        );
        at(0).ready();
        const subId = at(0).sent[0]!.id;
        at(0).reply({ type: 'subscribed', id: subId, cursor: 0 });

        now += SOCKET_IDLE_MS;
        await vi.advanceTimersByTimeAsync(5_000);
        const firstProbe = at(0)
            .sent.filter(frame => frame.type === 'subscribe')
            .at(-1)!;
        expect(firstProbe.id).toContain('probe');

        // Laptop sleeps across the probe deadline without ticking the interval.
        now += SLEEP_GAP_MS + 60_000;
        await vi.advanceTimersByTimeAsync(5_000);
        expect(at(0).closedWith).toBeUndefined();
        expect(sockets).toHaveLength(1);
        const rearmedProbe = at(0)
            .sent.filter(frame => frame.type === 'subscribe')
            .at(-1)!;
        expect(rearmedProbe.id).not.toBe(firstProbe.id);

        at(0).reply({ type: 'subscribed', id: rearmedProbe.id, cursor: 0 });
        expect(statuses).toEqual(['connected']);
    });

    it('reconnects a waiting subscription at once and probes an active socket on wake', async () => {
        const { socket, sockets, at } = session({ lanes: ['background'], name: 'bg' });
        const statuses: FeedStatus[] = [];
        socket.subscribe(
            2,
            () => undefined,
            status => statuses.push(status)
        );
        at(0).drop(1006);
        at(0).drop(1006);
        expect(sockets).toHaveLength(1);

        // Wake skips the remaining reconnect backoff.
        socket.wake();
        expect(sockets).toHaveLength(2);
        at(1).ready();
        at(1).reply({ type: 'subscribed', id: at(1).sent[0]!.id, cursor: 2 });

        // A second wake on a ready socket sends a liveness probe without waiting for idle timeout.
        socket.wake();
        const firstProbe = at(1)
            .sent.filter(frame => frame.type === 'subscribe')
            .at(-1)!;
        expect(firstProbe.id).toContain('probe');

        // Superseding an in-flight probe unsubscribes the old probe and handles a late ack cleanly.
        vi.setSystemTime(Date.now() + 60_000);
        socket.wake();
        const secondProbe = at(1)
            .sent.filter(frame => frame.type === 'subscribe')
            .at(-1)!;
        expect(secondProbe.id).not.toBe(firstProbe.id);
        expect(at(1).sent).toContainEqual({ v: 1, type: 'unsubscribe', id: firstProbe.id });

        at(1).reply({ type: 'subscribed', id: firstProbe.id, cursor: 2 });
        expect(at(1).sent.at(-1)).toEqual({ v: 1, type: 'unsubscribe', id: firstProbe.id });

        at(1).reply({ type: 'subscribed', id: secondProbe.id, cursor: 2 });
        expect(at(1).sent.at(-1)).toEqual({ v: 1, type: 'unsubscribe', id: secondProbe.id });
        expect(statuses).toEqual(['reconnecting', 'connected']);
    });

    it('reconnects immediately without backoff when wake() was requested during handshake', () => {
        const { socket, sockets, at } = session({ lanes: ['background'], name: 'bg' });
        socket.subscribe(
            0,
            () => undefined,
            () => undefined
        );
        expect(sockets).toHaveLength(1);
        socket.wake();
        at(0).drop(1006);
        expect(sockets).toHaveLength(2);
    });
});

describe('InteractiveSocket subscriptions', () => {
    it('unsubscribes even when stopped before the acknowledgement', () => {
        const { socket, at } = session({ lanes: ['background'], name: 'bg' });
        const stop = socket.subscribe(
            0,
            () => undefined,
            () => undefined
        );
        at(0).ready();
        const id = at(0).sent[0]!.id;
        stop();
        expect(at(0).sent.at(-1)).toEqual({ v: 1, type: 'unsubscribe', id });
    });
    it('subscribes again after an error from the daemon, from the cursor it holds', async () => {
        const statuses: FeedStatus[] = [];
        const { socket, at } = session({ lanes: ['background'], name: 'bg' });
        socket.subscribe(
            4,
            () => undefined,
            status => statuses.push(status)
        );
        at(0).ready();
        const id = at(0).sent[0]!.id;
        at(0).reply({ type: 'error', id, code: 'internal', message: 'The change feed failed', outcome: 'not_started' });
        expect(statuses).toEqual(['reconnecting']);

        await vi.advanceTimersByTimeAsync(SOCKET_RECONNECT_MIN_MS);
        expect(at(0).sent.at(-1)).toMatchObject({ type: 'subscribe', id, cursor: 4 });
        at(0).reply({ type: 'subscribed', id, cursor: 4 });
        expect(statuses).toEqual(['reconnecting', 'connected']);
    });

    it('keeps reconnecting with backoff while a subscription waits, and stops once it ends', async () => {
        const { socket, sockets, at } = session({ lanes: ['background'], name: 'bg' });
        const stop = socket.subscribe(
            0,
            () => undefined,
            () => undefined
        );
        for (let tries = 0; tries < SOCKET_QUICK_RETRIES; tries++) {
            at(tries).drop(1006);
            await vi.advanceTimersByTimeAsync(SOCKET_RECONNECT_MIN_MS);
            expect(sockets).toHaveLength(tries + 2);
        }
        at(SOCKET_QUICK_RETRIES).drop(1006);
        await vi.advanceTimersByTimeAsync(SOCKET_RECONNECT_MIN_MS);
        expect(sockets).toHaveLength(SOCKET_QUICK_RETRIES + 1);
        await vi.advanceTimersByTimeAsync(SOCKET_RECONNECT_MIN_MS);
        expect(sockets).toHaveLength(SOCKET_QUICK_RETRIES + 2);
        stop();
        at(SOCKET_QUICK_RETRIES + 1).drop(1006);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(sockets).toHaveLength(SOCKET_QUICK_RETRIES + 2);
    });
});

describe('interactiveLane', () => {
    it.each([
        ['POST', '/v1/commands', 'control'],
        ['GET', '/v1/snapshot', 'interactive'],
        ['POST', '/v1/projects/p/git/commit', 'interactive'],
        ['GET', '/v1/projects/p/git/status', 'interactive'],
        ['GET', '/v1/projects/p/git/history', 'interactive'],
        ['GET', '/v1/projects/p/git/changes', 'interactive'],
        ['GET', '/v1/projects/p/git/file', 'interactive'],
        ['GET', '/v1/projects/p/git/viewed', 'interactive'],
        ['GET', '/v1/projects/p/git/branches', 'interactive'],
        ['GET', '/v1/projects/p/git/pull-request', 'background'],
        ['GET', '/v1/projects/p/git/github-access', 'background'],
        ['GET', '/v1/projects/p/git/pull-requests', 'background'],
        ['GET', '/v1/projects/p/git', 'background'],
        ['GET', '/v1/projects/p/fs/list', 'background'],
        ['POST', '/v1/projects/p/fs/move', 'interactive'],
        ['DELETE', '/v1/projects/p/attachments/a', 'interactive'],
    ] as const)('runs %s %s on the %s lane', (method, path, lane) => {
        expect(interactiveLane(method, path)).toBe(lane);
    });

    it('keeps an event-stream request on HTTP even on a Git read route', () => {
        expect(interactiveLane('GET', '/v1/projects/p/git/status', 'text/event-stream')).toBeUndefined();
    });

    it.each([
        ['GET', '/v1/health'],
        ['GET', '/v1/events'],
        ['POST', '/v1/git/clone'],
        ['POST', '/v1/projects/p/git/sync'],
        ['POST', '/v1/projects/p/attachments'],
        ['GET', '/v1/projects/p/attachments/a'],
        ['GET', '/v1/projects/p/annotation-images/i'],
        ['GET', '/v1/runs/r/items/i/images/m'],
        ['GET', '/v1/projects/p/fs/file'],
        ['PUT', '/v1/projects/p/fs/file'],
        ['GET', '/v1/projects/p/icon'],
        ['GET', '/v1/git/avatar'],
        ['POST', '/v1/database/compact'],
        ['GET', '/v1/backend-worker'],
        ['POST', '/v1/backend-worker/pair'],
        ['PATCH', '/v1/snapshot'],
    ])('keeps %s %s on HTTP', (method, path) => {
        expect(interactiveLane(method, path)).toBeUndefined();
    });
});
