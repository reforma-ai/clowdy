/**
 * The main-process side of the backend baseline (`check-transport-baseline.ts`), bundled for Electron's own Node
 * (`ELECTRON_RUN_AS_NODE`). It calls the app's `callBackend` unchanged and reads each request's socket, connect, TLS and
 * first-byte moments from Node's diagnostics channels, so the client code itself is not altered.
 */
import { subscribe } from 'node:diagnostics_channel';

import { callBackend } from '../src/main/backends/client';
import { createRandom } from './transport-baseline-lib';

import type { ClientRequest, IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import type { BackendCall } from '../src/main/backends/client';

export interface BackendCell {
    name: string;
    url: string;
    token: string;
    ca: string | null;
    samples: number;
    loaded: boolean;
    seed: number;
    foregroundSpace: string;
    backgroundSpace: string;
}

export interface BackendTiming {
    op: string;
    total: number;
    /** TCP connect, from socket creation; every call opens its own connection (`agent: false`). */
    connect: number | null;
    tls: number | null;
    ttfb: number | null;
    body: number | null;
    ok: boolean;
    protocol: string;
    failure?: string;
}

interface Moments {
    start: number;
    connected?: number;
    secured?: number;
    sent?: number;
    headers?: number;
    httpVersion?: string;
    alpn?: string | null;
}

const control = process.env.TRANSPORT_BASELINE_CONTROL as string;
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const moments = new WeakMap<ClientRequest, Moments>();
let pending: Moments | undefined;

// `created` is published inside the `ClientRequest` constructor, so it belongs to the call that set `pending` just before.
subscribe('http.client.request.created', message => {
    const { request } = message as { request: ClientRequest };
    const moment = pending ?? { start: performance.now() };
    pending = undefined;
    moments.set(request, moment);
    request.once('socket', (socket: Socket) => {
        socket.once('connect', () => {
            moment.connected = performance.now();
        });
        socket.once('secureConnect', () => {
            moment.secured = performance.now();
        });
    });
});
subscribe('http.client.request.start', message => {
    const moment = moments.get((message as { request: ClientRequest }).request);
    if (moment) moment.sent = performance.now();
});
subscribe('http.client.response.finish', message => {
    const { request, response } = message as { request: ClientRequest; response: IncomingMessage };
    const moment = moments.get(request);
    if (!moment) return;
    moment.headers = performance.now();
    moment.httpVersion = response.httpVersion;
    moment.alpn = (response.socket as Socket & { alpnProtocol?: string | false }).alpnProtocol || null;
});

async function timed(cell: BackendCell, op: string, call: BackendCall, into: BackendTiming[]) {
    const moment: Moments = { start: performance.now() };
    // `callBackend` creates its request synchronously, so the channel's next `created` event is this call's.
    pending = moment;
    const response = await callBackend({ url: cell.url, token: cell.token, ca: cell.ca }, call);
    const end = performance.now();
    const connectedAt = moment.connected;
    into.push({
        op,
        total: end - moment.start,
        connect: connectedAt === undefined ? null : connectedAt - moment.start,
        tls: moment.secured === undefined || connectedAt === undefined ? null : moment.secured - connectedAt,
        ttfb:
            moment.headers === undefined || moment.sent === undefined
                ? null
                : moment.headers - Math.max(moment.sent, moment.connected ?? 0, moment.secured ?? 0),
        body: moment.headers === undefined ? null : end - moment.headers,
        ok: response.ok,
        protocol: `HTTP/${moment.httpVersion ?? '?'}${moment.alpn ? ` ALPN ${moment.alpn}` : ' no ALPN'}`,
        ...(!response.ok && { failure: `${response.status} ${response.error} ${response.message ?? ''}` }),
    });
}

async function runCell(cell: BackendCell) {
    const random = createRandom(cell.seed);
    const foreground: BackendTiming[] = [];
    const background: BackendTiming[] = [];
    let running = true;
    const loops = cell.loaded
        ? Array.from({ length: 4 }, async () => {
              await sleep(random() * 200);
              while (running) {
                  await timed(
                      cell,
                      'board-background',
                      { method: 'GET', path: `/v1/spaces/${cell.backgroundSpace}/tasks` },
                      background
                  );
                  await sleep(200);
              }
          })
        : [];
    await sleep(cell.loaded ? 300 : 0);
    for (let index = 0; index < cell.samples; index++) {
        await sleep(150 + random() * 200);
        await Promise.all([
            timed(cell, 'revision', { method: 'GET', path: `/v1/spaces/${cell.foregroundSpace}/revision` }, foreground),
            timed(cell, 'board', { method: 'GET', path: `/v1/spaces/${cell.foregroundSpace}/tasks` }, foreground),
            timed(
                cell,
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

    return { name: cell.name, foreground, background };
}

async function main() {
    const post = (path: string, body: unknown) =>
        fetch(`${control}${path}`, { method: 'POST', body: JSON.stringify(body) }).then(r => r.json());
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
