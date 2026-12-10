/**
 * Transport baseline for CLO-745, stage 1: repeatable timings of foreground work (health, send acknowledgement, chat history
 * read, event delivery) under populated synthetic load, through a loopback latency proxy, with nothing of the person's.
 *
 *   bun scripts/check-transport-baseline.ts [--samples 20] [--rtt 0,50,100,200,500] [--only renderer|backend]
 *       [--backend-mode pool|oneshot] [--out file.json]
 *
 * Two paths, both isolated:
 * - renderer: the app's own `HttpTransport` (metadata scheduler included) in a hidden Electron window with a temporary
 *   profile, cross-origin as in the app, against a synthetic daemon (Bun.serve with the daemon's CORS rules) serving
 *   seeded chats of 20, 300 and 2000 items, git metadata for several worktrees, an SSE feed and command acknowledgements;
 * - backend: the app's own backend client, run in Electron's Node (a `BackendPool` per cell, or `callBackend` with one
 *   connection per call in `--backend-mode oneshot`, the stage 1 baseline), against the real backend server (`apps/daemon/src/backend`)
 *   on a disposable store seeded with tasks, over plain HTTP and TLS with a pinned self-signed certificate.
 * The proxy delays each direction by half the RTT (plus optional jitter and a bandwidth limit); it does not model loss, SSH or
 * the worker WebSocket. Every temporary folder is removed at the end. It exits 1 when a cell failed to run.
 */
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { startBackend } from '../../daemon/src/backend/server';
import { BackendStore } from '../../daemon/src/backend/store';
import { BackendTasks } from '../../daemon/src/backend/tasks';
import { ALLOWED_HEADERS } from '../../daemon/src/http/guard';
import {
    createRandom,
    type RendererCell,
    type RendererCellResult,
    type RequestTiming,
    summarize,
    syntheticDataset,
} from './transport-baseline-lib';
import { type LinkShape, startLatencyProxy } from './transport-baseline-proxy';

import type { BackendCell, BackendCellStats, BackendMode, BackendTiming } from './transport-baseline-backend-client';

function option(name: string, fallback: string): string {
    const index = process.argv.indexOf(`--${name}`);
    return index === -1 ? fallback : (process.argv[index + 1] ?? fallback);
}

const SAMPLES = Number(option('samples', '20'));
const RTTS = option('rtt', '0,50,100,200,500').split(',').map(Number);
const ONLY = option('only', '');
const BACKEND_MODE = option('backend-mode', 'pool') as BackendMode;
if (BACKEND_MODE !== 'pool' && BACKEND_MODE !== 'oneshot') throw new Error('--backend-mode is pool or oneshot');
const SEED = 745;
const GIT_MS = 250;
const SLOW_GIT_MS = 3000;
const temporary = await mkdtemp(join(tmpdir(), 'clowdy-transport-baseline-'));
// Remove the profile and store even if setup fails before the main cleanup block.
process.on('exit', () => rmSync(temporary, { recursive: true, force: true }));
const children = new Set<ReturnType<typeof Bun.spawn>>();
async function stopChild(child: ReturnType<typeof Bun.spawn>) {
    child.kill();
    const force = setTimeout(() => child.kill('SIGKILL'), 2000);
    try {
        await child.exited;
    } finally {
        clearTimeout(force);
        children.delete(child);
    }
}
for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.once(signal, () => {
        void Promise.all([...children].map(stopChild)).finally(() => process.exit(130));
    });
const OUT = option('out', join(tmpdir(), `clowdy-transport-baseline-${Date.now()}.json`));
const electron = (await import('electron')).default as unknown as string;
const dataset = syntheticDataset(SEED, 2, 2);
const chats = new Map(dataset.chats.map(chat => [chat.id, chat]));
const failures: string[] = [];
const report: Record<string, unknown> = {
    revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    dirty: execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { encoding: 'utf8' }).trim() !== '',
    platform: `${process.platform} ${process.arch}`,
    startedAt: new Date().toISOString(),
    samples: SAMPLES,
    seed: SEED,
    backendMode: BACKEND_MODE,
};

// ---------- Synthetic daemon ----------

interface DaemonCounters {
    requests: Record<string, number>;
    preflights: number;
    bytesOut: number;
    inFlight: number;
    peakInFlight: number;
    commandPosts: Record<string, number>;
}
const freshCounters = (): DaemonCounters => ({
    requests: {},
    preflights: 0,
    bytesOut: 0,
    inFlight: 0,
    peakInFlight: 0,
    commandPosts: {},
});
let counters = freshCounters();
let gitMs = GIT_MS;
let activeEvents: ReturnType<typeof setInterval> | undefined;
let cursor = 0;
const feeds = new Set<ReadableStreamDefaultController<Uint8Array>>();
const encoder = new TextEncoder();
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const deadline = (ms: number) => {
    let timer: ReturnType<typeof setTimeout>;
    const promise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Fixture deadline exceeded')), ms);
    });
    return { promise, cancel: () => clearTimeout(timer) };
};

function emit(data: Record<string, unknown>) {
    cursor++;
    const frame = encoder.encode(
        `event: clowdy\ndata: ${JSON.stringify({ cursor, at: new Date().toISOString(), data })}\n\n`
    );
    for (const feed of feeds) {
        try {
            feed.enqueue(frame);
        } catch {
            feeds.delete(feed);
        }
    }
}

const classOf = (path: string, method: string) =>
    path === '/v1/events'
        ? 'events'
        : path === '/v1/commands'
          ? 'command'
          : path === '/v1/health'
            ? 'health'
            : path.endsWith('/items')
              ? 'items'
              : /\/git\/|\/worktrees$|\/projects\/info$/.test(path)
                ? 'metadata'
                : `other-${method}`;

const daemon = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 255,
    async fetch(request) {
        const url = new URL(request.url);
        const origin = request.headers.get('origin');
        // The daemon's own CORS rules (`apps/daemon/src/http/server.ts`) plus Timing-Allow-Origin, which only this fixture
        // sends so the page can read connect and first-byte timings.
        const cors: Record<string, string> = {
            ...(origin && { 'access-control-allow-origin': origin, vary: 'Origin' }),
            'timing-allow-origin': '*',
        };
        if (request.method === 'OPTIONS') {
            counters.preflights++;
            return new Response(null, {
                status: 204,
                headers: {
                    ...cors,
                    'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
                    'access-control-allow-headers': ALLOWED_HEADERS,
                    'access-control-max-age': '600',
                },
            });
        }
        const kind = classOf(url.pathname, request.method);
        counters.requests[kind] = (counters.requests[kind] ?? 0) + 1;

        if (kind === 'events') {
            let self: ReadableStreamDefaultController<Uint8Array>;
            let heartbeat: ReturnType<typeof setInterval>;
            const body = new ReadableStream<Uint8Array>({
                start(controller) {
                    self = controller;
                    feeds.add(controller);
                    controller.enqueue(encoder.encode(': connected\n\n'));
                    heartbeat = setInterval(() => controller.enqueue(encoder.encode(': heartbeat\n\n')), 5000);
                },
                cancel() {
                    feeds.delete(self);
                    clearInterval(heartbeat);
                },
            });
            return new Response(body, { headers: { ...cors, 'content-type': 'text/event-stream' } });
        }

        counters.inFlight++;
        counters.peakInFlight = Math.max(counters.peakInFlight, counters.inFlight);
        const started = performance.now();
        try {
            let payload: unknown;
            if (kind === 'health') payload = { ok: true, version: 'fixture', protocol: 1 };
            else if (kind === 'items') {
                const chat = chats.get(decodeURIComponent(url.pathname.split('/')[3] ?? ''));
                if (!chat) return new Response('{}', { status: 404, headers: cors });
                const after = Number(url.searchParams.get('after') ?? 0);
                payload = chat.items
                    .filter(item => item.seq > after)
                    .map(item => ({
                        seq: item.seq,
                        id: `itm_${chat.id}_${item.seq}`,
                        body: { kind: item.kind, text: item.text },
                    }));
            } else if (kind === 'command') {
                const command = (await request.json()) as { requestId: string; chatId?: string };
                counters.commandPosts[command.requestId] = (counters.commandPosts[command.requestId] ?? 0) + 1;
                await sleep(5);
                // The run's first item reaches the feed after the agent's own work, here a fixed 20 ms.
                setTimeout(() => emit({ type: 'notice', requestId: command.requestId, emittedAt: Date.now() }), 20);
                payload = { ok: true, requestId: command.requestId };
            } else if (kind === 'metadata') {
                await sleep(gitMs);
                const random = createRandom(url.pathname.length);
                payload = url.pathname.endsWith('/status')
                    ? {
                          branch: 'main',
                          files: Array.from({ length: 30 }, (_, index) => ({
                              path: `src/module${index}/file${Math.floor(random() * 1000)}.ts`,
                              status: 'modified',
                          })),
                      }
                    : url.pathname.endsWith('/worktrees')
                      ? [{ folderId: 'f', worktrees: [] }]
                      : url.pathname.endsWith('/info')
                        ? []
                        : { branch: 'main', head: 'abc123' };
            } else payload = {};
            const text = JSON.stringify(payload);
            counters.bytesOut += text.length;
            return new Response(text, {
                headers: {
                    ...cors,
                    'content-type': 'application/json',
                    'server-timing': `app;dur=${(performance.now() - started).toFixed(2)}`,
                },
            });
        } finally {
            counters.inFlight--;
        }
    },
});
const proxy = await startLatencyProxy(daemon.port as number, { rttMs: 0 }, SEED);

// ---------- Cells ----------

interface RendererPlan {
    cell: RendererCell;
    shape: LinkShape;
    gitMs: number;
}
const rendererCell = (name: string, shape: LinkShape, loaded: boolean, extra: Partial<RendererCell> = {}) => ({
    cell: {
        name,
        base: `http://127.0.0.1:${proxy.port}`,
        samples: SAMPLES,
        loaded,
        seed: SEED,
        places: dataset.places,
        chats: dataset.chats.map(chat => chat.id),
        ...extra,
    },
    shape,
    gitMs: GIT_MS,
});
const rendererPlans: RendererPlan[] = [];
for (const rttMs of RTTS) {
    const samples = rttMs >= 500 ? Math.max(5, Math.ceil(SAMPLES / 2)) : SAMPLES;
    rendererPlans.push(rendererCell(`rtt${rttMs}-idle`, { rttMs }, false, { samples }));
    rendererPlans.push(rendererCell(`rtt${rttMs}-loaded`, { rttMs }, true, { samples }));
}
rendererPlans.push({ ...rendererCell('rtt100-loaded-slowgit', { rttMs: 100 }, true), gitMs: SLOW_GIT_MS });
rendererPlans.push(rendererCell('rtt100-jitter40-loaded', { rttMs: 100, jitterMs: 40 }, true));
rendererPlans.push(
    rendererCell('rtt100-5mbps-loaded', { rttMs: 100, bandwidthBitsPerSecond: 5_000_000 }, true, {
        samples: Math.max(6, Math.ceil(SAMPLES / 2)),
    })
);
rendererPlans.push(rendererCell('rtt50-reconnect', { rttMs: 50 }, false, { reconnect: true, samples: 5 }));

const rendererResults: Record<string, unknown>[] = [];
let rendererIndex = 0;
let finishedRenderer: () => void = () => undefined;
const rendererDone = new Promise<void>(resolve => {
    finishedRenderer = resolve;
});
let backendPlans: { cell: BackendCell; shape: LinkShape }[] = [];
let backendIndex = 0;
const backendResults: Record<string, unknown>[] = [];
let backendProxy: Awaited<ReturnType<typeof startLatencyProxy>> | undefined;

function summarizeTimings(timings: (RequestTiming | BackendTiming)[]) {
    const groups = new Map<string, (RequestTiming | BackendTiming)[]>();
    for (const timing of timings) groups.set(timing.op, [...(groups.get(timing.op) ?? []), timing]);
    return Object.fromEntries(
        [...groups].map(([op, list]) => {
            const field = (name: string) =>
                list.flatMap(item => {
                    const value = (item as unknown as Record<string, unknown>)[name];
                    return typeof value === 'number' ? [value] : [];
                });
            const fields = [
                'total',
                'queue',
                'schedulerQueue',
                'browserStall',
                'connect',
                'tls',
                'ttfb',
                'body',
                'server',
            ];
            return [
                op,
                Object.fromEntries(
                    fields.flatMap(name => (field(name).length ? [[name, summarize(field(name))]] : []))
                ),
            ];
        })
    );
}

const bundle = await Bun.build({
    entrypoints: [new URL('./transport-baseline-page.tsx', import.meta.url).pathname],
    target: 'browser',
    format: 'esm',
});
if (!bundle.success) {
    rmSync(temporary, { recursive: true, force: true });
    throw new AggregateError(bundle.logs, 'The page bundle failed');
}
const pageScript = await bundle.outputs[0]!.text();

const page = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === '/')
            return new Response('<!doctype html><script type="module" src="/page.js"></script>', {
                headers: { 'content-type': 'text/html' },
            });
        if (url.pathname === '/page.js')
            return new Response(pageScript, { headers: { 'content-type': 'text/javascript' } });
        if (url.pathname === '/control/next') {
            const plan = rendererPlans[rendererIndex++];
            if (!plan) return Response.json({ done: true });
            proxy.shape = plan.shape;
            gitMs = plan.gitMs;
            proxy.dropAll();
            proxy.reset();
            counters = freshCounters();
            clearInterval(activeEvents);
            // An active run streams about ten 1 KB events a second to every window while the cell is loaded.
            if (plan.cell.loaded)
                activeEvents = setInterval(() => emit({ type: 'notice', text: 'x'.repeat(1024) }), 100);
            console.log(`renderer cell ${plan.cell.name}`);
            return Response.json({ cell: plan.cell });
        }
        if (url.pathname === '/control/drop') {
            proxy.dropAll();
            return Response.json({});
        }
        if (url.pathname === '/control/result') {
            clearInterval(activeEvents);
            const result = (await request.json()) as RendererCellResult & { fatal?: string };
            const plan = rendererPlans[rendererIndex - 1] as RendererPlan;
            if (result.fatal) failures.push(`${result.name}: renderer cell failed`);
            if (result.errors?.length) failures.push(`${result.name}: ${result.errors.length} renderer errors`);
            const retries = Object.values(counters.commandPosts).filter(count => count > 1).length;
            rendererResults.push({
                name: result.name,
                shape: plan.shape,
                gitMs: plan.gitMs,
                loaded: plan.cell.loaded,
                ...(result.fatal
                    ? { fatal: true }
                    : {
                          foreground: summarizeTimings(result.foreground),
                          background: summarizeTimings(result.background),
                          eventDelay: summarize(result.eventDelays),
                          sendToEvent: summarize(result.sendToEvent),
                          feedConnect: summarize(result.feedConnect),
                          reconnectFeed: summarize(result.reconnect.map(item => item.feedMs)),
                          reconnectHealth: summarize(result.reconnect.map(item => item.healthMs)),
                          protocols: result.protocols,
                          errors: result.errors.length,
                      }),
                server: { ...counters, commandPosts: undefined, commandRetries: retries },
                link: proxy.counters(),
            });
            return Response.json({});
        }
        if (url.pathname === '/control/finished') {
            finishedRenderer();
            return Response.json({});
        }
        if (url.pathname === '/control/backend/next') {
            const plan = backendPlans[backendIndex++];
            if (!plan || !backendProxy) return Response.json({ done: true });
            backendProxy.shape = plan.shape;
            backendProxy.dropAll();
            backendProxy.reset();
            console.log(`backend cell ${plan.cell.name}`);
            return Response.json({ cell: plan.cell });
        }
        if (url.pathname === '/control/backend/result') {
            const result = (await request.json()) as {
                name: string;
                mode?: string;
                limits?: unknown;
                fatal?: string;
                foreground: BackendTiming[];
                background: BackendTiming[];
                stats?: BackendCellStats;
            };
            const plan = backendPlans[backendIndex - 1];
            if (result.fatal) failures.push(`${result.name}: backend cell failed`);
            const all = [...(result.foreground ?? []), ...(result.background ?? [])];
            if (all.some(item => !item.ok)) failures.push(`${result.name}: backend calls failed`);
            if (result.stats?.unmatched)
                failures.push(`${result.name}: ${result.stats.unmatched} requests without a marker`);
            backendResults.push({
                name: result.name,
                mode: result.mode,
                limits: result.limits,
                shape: plan?.shape,
                ...(result.fatal
                    ? { fatal: true }
                    : {
                          foreground: summarizeTimings(result.foreground),
                          background: summarizeTimings(result.background),
                          calls: all.length,
                          protocols: [...new Set(all.map(item => item.protocol))],
                          failed: all.filter(item => !item.ok).length,
                          stats: result.stats,
                      }),
                link: backendProxy?.counters(),
            });
            return Response.json({});
        }
        return new Response('not found', { status: 404 });
    },
});

// ---------- Run ----------

async function runRenderer() {
    const main = join(temporary, 'renderer-main.cjs');
    await writeFile(
        main,
        `const { app, BrowserWindow } = require('electron');
app.setPath('userData', ${JSON.stringify(join(temporary, 'profile'))});
app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false, webPreferences: { partition: 'transport-baseline' } });
  window.webContents.on('console-message', event => { if (event.level === 'error') console.error('[page]', event.message); });
  await window.loadURL(${JSON.stringify(`http://127.0.0.1:${page.port}/`)});
}).catch(error => { console.error(error); app.exit(1); });
`
    );
    const child = Bun.spawn([electron, main], { stdout: 'inherit', stderr: 'inherit' });
    children.add(child);
    const exited = child.exited.then(code => {
        throw new Error(`Electron exited early with ${code}`);
    });
    const limit = deadline(30 * 60_000);
    try {
        await Promise.race([rendererDone, exited, limit.promise]);
    } catch (error) {
        failures.push(String(error));
    } finally {
        limit.cancel();
        await stopChild(child);
    }
    report.renderer = rendererResults;
}

async function runBackend() {
    const directory = join(temporary, 'backend');
    execFileSync('mkdir', ['-p', directory]);
    const keyPath = join(temporary, 'key.pem');
    const certPath = join(temporary, 'cert.pem');
    execFileSync(
        'openssl',
        [
            'req',
            '-x509',
            '-newkey',
            'ec',
            '-pkeyopt',
            'ec_paramgen_curve:prime256v1',
            '-nodes',
            '-keyout',
            keyPath,
            '-out',
            certPath,
            '-days',
            '1',
            '-subj',
            '/CN=127.0.0.1',
            '-addext',
            'subjectAltName=IP:127.0.0.1',
        ],
        { stdio: 'ignore' }
    );
    const cert = await Bun.file(certPath).text();
    const key = await Bun.file(keyPath).text();
    const store = new BackendStore(directory);
    const boot = store.bootstrap();
    if (!boot) throw new Error('The disposable backend was already bootstrapped');
    const spaceA = store.createSpace(boot.client.principal, boot.team.id, 'Foreground');
    const spaceB = store.createSpace(boot.client.principal, boot.team.id, 'Background');
    const tasks = new BackendTasks(store);
    const random = createRandom(SEED);
    for (const space of [spaceA, spaceB])
        for (let index = 0; index < 300; index++)
            tasks.create(boot.client.principal, space.id, {
                title: `Synthetic task ${index}`,
                description: Array.from({ length: 40 + Math.floor(random() * 160) }, () => 'word').join(' '),
            });
    const plain = startBackend(store, { port: 0 });
    const secure = startBackend(store, { port: 0, tls: { cert, key } });
    const plainProxy = await startLatencyProxy(plain.port as number, { rttMs: 0 }, SEED);
    const secureProxy = await startLatencyProxy(secure.port as number, { rttMs: 0 }, SEED);
    const runWith = async (target: typeof plainProxy, secureLink: boolean) => {
        backendProxy = target;
        backendIndex = 0;
        backendPlans = RTTS.flatMap(rttMs =>
            [false, true].map(loaded => ({
                shape: { rttMs },
                cell: {
                    name: `${secureLink ? 'tls' : 'http'}-rtt${rttMs}-${loaded ? 'loaded' : 'idle'}`,
                    mode: BACKEND_MODE,
                    url: `${secureLink ? 'https' : 'http'}://127.0.0.1:${target.port}`,
                    token: boot.client.token,
                    ca: secureLink ? cert : null,
                    samples: rttMs >= 500 ? Math.max(5, Math.ceil(SAMPLES / 2)) : SAMPLES,
                    loaded,
                    seed: SEED,
                    foregroundSpace: spaceA.id,
                    backgroundSpace: spaceB.id,
                },
            }))
        );
        const clientBundle = await Bun.build({
            entrypoints: [new URL('./transport-baseline-backend-client.ts', import.meta.url).pathname],
            target: 'node',
            format: 'cjs',
        });
        if (!clientBundle.success) throw new AggregateError(clientBundle.logs, 'The backend client bundle failed');
        const path = join(temporary, 'backend-client.cjs');
        await writeFile(path, await clientBundle.outputs[0]!.text());
        const child = Bun.spawn([electron, path], {
            stdout: 'inherit',
            stderr: 'inherit',
            env: {
                ...process.env,
                ELECTRON_RUN_AS_NODE: '1',
                TRANSPORT_BASELINE_CONTROL: `http://127.0.0.1:${page.port}`,
            },
        });
        children.add(child);
        const limit = deadline(30 * 60_000);
        let code: number;
        try {
            code = await Promise.race([child.exited, limit.promise]);
        } finally {
            limit.cancel();
            await stopChild(child);
        }
        if (code !== 0) failures.push(`backend client exited with ${code}`);
    };
    try {
        await runWith(plainProxy, false);
        await runWith(secureProxy, true);
    } finally {
        await plainProxy.close();
        await secureProxy.close();
        plain.stop(true);
        secure.stop(true);
        store.close();
    }
    report.backend = backendResults;
}

try {
    if (ONLY !== 'backend') await runRenderer();
    if (ONLY !== 'renderer') await runBackend();
} catch (error) {
    failures.push(String(error));
} finally {
    clearInterval(activeEvents);
    await proxy.close();
    daemon.stop(true);
    page.stop(true);
    await rm(temporary, { recursive: true, force: true });
}

report.finishedAt = new Date().toISOString();
report.failures = failures;
await writeFile(OUT, `${JSON.stringify(report, null, 2)}\n`);
console.log(`Wrote ${OUT}`);
if (failures.length) console.error(failures.join('\n'));
process.exit(failures.length ? 1 : 0);
