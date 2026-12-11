/**
 * The main-process side of the backend baseline (`check-transport-baseline.ts`), bundled for Electron's own Node
 * (`ELECTRON_RUN_AS_NODE`). It calls the app's backend client unchanged, in one of three modes:
 *
 * - `pool`: a fresh `BackendPool` per cell, one scope for the cell, background loops on the `background` lane; the pool is
 *   disposed when the cell ends, so no socket outlives it;
 * - `oneshot`: `callBackend`, one connection per call (the stage 1 baseline);
 * - `socket`: production InteractiveBackendPool and the real backend native socket. HTTP phase/reuse diagnostics do not apply.
 *
 * Each request's queue, socket, connect, TLS and first-byte moments come from Node's diagnostics channels. Every call's path
 * carries a `fixture=<id>` query marker (the backend's routes match on the path name and ignore it), so a request is
 * matched to its call by the marker, whether it waited in a lane's queue, met a kept-alive socket or was sent twice.
 */
import { subscribe } from 'node:diagnostics_channel';

import { BACKEND_IDLE_MS, BACKEND_LANES, BackendPool, callBackend } from '../src/main/backends/client';
import { InteractiveBackendPool } from '../src/main/backends/interactive';
import { createRandom } from './transport-baseline-lib';

import type { ClientRequest, IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import type { BackendCall, BackendTarget } from '../src/main/backends/client';

export type BackendMode = 'pool' | 'oneshot' | 'socket';

export interface BackendCell {
    name: string;
    mode: BackendMode;
    url: string;
    token: string;
    ca: string | null;
    samples: number;
    loaded: boolean;
    /** Drop every link connection before every fourth sample, so the pool meets sockets the far side has closed. */
    drop?: boolean;
    seed: number;
    foregroundSpace: string;
    backgroundSpace: string;
}

export interface BackendTiming {
    op: string;
    total: number;
    /** From the call to its request's creation: the lane's queue in `pool` mode, about 0 in `oneshot`. */
    queue: number | null;
    /** TCP connect from the request's creation, on a new socket only. */
    connect: number | null;
    tls: number | null;
    ttfb: number | null;
    body: number | null;
    /** The last attempt ran on a kept-alive socket. */
    reused: boolean;
    /** Requests the call sent: 2 when a read met a socket the server had just closed. */
    attempts: number;
    ok: boolean;
    protocol: string;
    failure?: string;
}

export interface BackendCellStats {
    /** New sockets the client opened in the cell (the proxy's own count is the cell's `link.connections`). */
    socketsOpened: number;
    calls: number;
    reusedCalls: number;
    retriedCalls: number;
    busy: number;
    /** Requests seen on the diagnostics channels without a marker of this cell: should be 0. */
    unmatched: number;
}

interface Attempt {
    created: number;
    connected?: number;
    secured?: number;
    sent?: number;
    headers?: number;
    reused: boolean;
    httpVersion?: string;
    alpn?: string | null;
}

interface Track {
    start: number;
    attempts: Attempt[];
}

const control = process.env.TRANSPORT_BASELINE_CONTROL as string;
const post = (path: string, body: unknown) =>
    fetch(`${control}${path}`, { method: 'POST', body: JSON.stringify(body) }).then(r => r.json());
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const MARKER = /[?&]fixture=(\d+)(?:&|$)/;
const tracks = new Map<number, Track>();
const attempts = new WeakMap<ClientRequest, Attempt>();
let nextId = 0;
let socketsOpened = 0;
let unmatched = 0;

subscribe('http.client.request.created', message => {
    const { request } = message as { request: ClientRequest };
    const id = MARKER.exec(request.path)?.[1];
    const track = id === undefined ? undefined : tracks.get(Number(id));
    if (!track) {
        unmatched++;
        return;
    }
    const attempt: Attempt = { created: performance.now(), reused: false };
    track.attempts.push(attempt);
    attempts.set(request, attempt);
    request.once('socket', (socket: Socket) => {
        // `reusedSocket` is set before the socket is handed over. A kept-alive socket is already connected: listening for
        // its `connect` again would only pile up listeners that never fire.
        attempt.reused = request.reusedSocket;
        if (attempt.reused) return;
        socketsOpened++;
        socket.once('connect', () => {
            attempt.connected = performance.now();
        });
        socket.once('secureConnect', () => {
            attempt.secured = performance.now();
        });
    });
});
subscribe('http.client.request.start', message => {
    const attempt = attempts.get((message as { request: ClientRequest }).request);
    if (attempt) attempt.sent = performance.now();
});
subscribe('http.client.response.finish', message => {
    const { request, response } = message as { request: ClientRequest; response: IncomingMessage };
    const attempt = attempts.get(request);
    if (!attempt) return;
    attempt.headers = performance.now();
    attempt.httpVersion = response.httpVersion;
    attempt.alpn = (response.socket as Socket & { alpnProtocol?: string | false }).alpnProtocol || null;
});

function marked(path: string, id: number): string {
    return `${path}${path.includes('?') ? '&' : '?'}fixture=${id}`;
}

async function timed(
    send: (call: BackendCall) => ReturnType<typeof callBackend>,
    op: string,
    call: BackendCall,
    into: BackendTiming[]
) {
    const id = nextId++;
    const track: Track = { start: performance.now(), attempts: [] };
    tracks.set(id, track);
    const response = await send({ ...call, path: marked(call.path, id) });
    const end = performance.now();
    tracks.delete(id);
    const first = track.attempts[0];
    const last = track.attempts.at(-1);
    const ready = last && Math.max(last.sent ?? 0, last.connected ?? 0, last.secured ?? 0, last.created);
    into.push({
        op,
        total: end - track.start,
        queue: first ? first.created - track.start : null,
        connect: last?.connected === undefined ? null : last.connected - last.created,
        tls: last?.secured === undefined || last.connected === undefined ? null : last.secured - last.connected,
        ttfb: last?.headers === undefined || ready === undefined ? null : last.headers - ready,
        body: last?.headers === undefined ? null : end - last.headers,
        reused: last?.reused ?? false,
        attempts: track.attempts.length,
        ok: response.ok,
        protocol: `HTTP/${last?.httpVersion ?? '?'}${last?.alpn ? ` ALPN ${last.alpn}` : ' no ALPN'}`,
        ...(!response.ok && { failure: `${response.status} ${response.error} ${response.message ?? ''}` }),
    });
}

async function runCell(cell: BackendCell) {
    const random = createRandom(cell.seed);
    const foreground: BackendTiming[] = [];
    const background: BackendTiming[] = [];
    const pool =
        cell.mode === 'socket' ? new InteractiveBackendPool() : cell.mode === 'pool' ? new BackendPool() : undefined;
    const target: BackendTarget = {
        url: cell.url,
        token: cell.token,
        ca: cell.ca,
        ...(pool && { scope: cell.name }),
    };
    const send = (call: BackendCall) => (pool ? pool.call(target, call) : callBackend(target, call));
    socketsOpened = 0;
    unmatched = 0;
    let running = true;
    try {
        const loops = cell.loaded
            ? Array.from({ length: 4 }, async () => {
                  await sleep(random() * 200);
                  while (running) {
                      await timed(
                          send,
                          'board-background',
                          { method: 'GET', path: `/v1/spaces/${cell.backgroundSpace}/tasks`, lane: 'background' },
                          background
                      );
                      await sleep(200);
                  }
              })
            : [];
        await sleep(cell.loaded ? 300 : 0);
        for (let index = 0; index < cell.samples; index++) {
            await sleep(150 + random() * 200);
            if (cell.drop && index % 4 === 3) await post('/control/backend/drop', {});
            await Promise.all([
                timed(
                    send,
                    'revision',
                    { method: 'GET', path: `/v1/spaces/${cell.foregroundSpace}/revision` },
                    foreground
                ),
                timed(send, 'board', { method: 'GET', path: `/v1/spaces/${cell.foregroundSpace}/tasks` }, foreground),
                timed(
                    send,
                    'create-task',
                    {
                        method: 'POST',
                        path: `/v1/spaces/${cell.foregroundSpace}/tasks`,
                        body: { title: `Fixture ${cell.name} ${index}` },
                    },
                    foreground
                ),
            ]);
        }
        running = false;
        await Promise.all(loops);
    } finally {
        running = false;
        pool?.dispose();
    }

    const all = [...foreground, ...background];
    if (cell.mode === 'socket') for (const timing of all) timing.protocol = 'WebSocket clowdy.interactive.v1';
    const stats: BackendCellStats = {
        socketsOpened,
        calls: all.length,
        reusedCalls: all.filter(item => item.reused).length,
        retriedCalls: all.filter(item => item.attempts > 1).length,
        busy: all.filter(item => item.failure?.includes(' busy ')).length,
        unmatched,
    };

    return {
        name: cell.name,
        mode: cell.mode,
        ...(cell.mode === 'pool' && { limits: { lanes: BACKEND_LANES, idleMs: BACKEND_IDLE_MS } }),
        ...(cell.mode === 'socket' && {
            diagnostics:
                'HTTP per-call phases and socket reuse counters unavailable; use link counters for connections and bytes',
        }),
        foreground,
        background,
        stats,
    };
}

async function main() {
    for (;;) {
        const next = (await post('/control/backend/next', {})) as { done: true } | { cell: BackendCell };
        if ('done' in next) break;
        const outcome = await runCell(next.cell).catch(error => ({ name: next.cell.name, fatal: String(error) }));
        await post('/control/backend/result', outcome);
    }
}

void main().then(
    () => process.exit(0),
    error => {
        console.error(error);
        process.exit(1);
    }
);
