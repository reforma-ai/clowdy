/**
 * The page side of the renderer baseline (`check-transport-baseline.ts`), bundled for a hidden Electron window. It drives the
 * app's own `HttpTransport` (with the integrated metadata scheduler) against the synthetic daemon behind the latency proxy, and
 * classifies each foreground request with the Resource Timing entries Chromium records for it. It is a `.tsx` file so the
 * scripts' Bun-typed project leaves it out: it is checked against the renderer's DOM types instead (see the runner).
 */
import { HttpTransport } from '../src/renderer/daemon/httpTransport';
import { createRandom } from './transport-baseline-lib';

import type { RendererCell, RendererCellResult, RequestTiming } from './transport-baseline-lib';

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const control = (path: string, body?: unknown) =>
    fetch(path, body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }).then(r => r.json());

async function runCell(cell: RendererCell): Promise<RendererCellResult> {
    const random = createRandom(cell.seed);
    const called = new Map<string, number[]>();
    const transport = new HttpTransport({
        url: cell.base,
        token: 'fixture-token',
        fetch: (input, init) => {
            const url = String(input);
            called.set(url, [...(called.get(url) ?? []), performance.now()]);
            return fetch(input, init);
        },
    });
    const result: RendererCellResult = {
        name: cell.name,
        foreground: [],
        background: [],
        eventDelays: [],
        sendToEvent: [],
        feedConnect: [],
        reconnect: [],
        protocols: [],
        errors: [],
    };
    const waiters = new Map<string, (receivedAt: number, emittedAt: number) => void>();
    let feedState = 'connecting';
    const statusWaiters = new Set<() => void>();
    performance.setResourceTimingBufferSize(100_000);
    performance.clearResourceTimings();

    const feedStart = performance.now();
    const stop = transport.subscribe(
        0,
        event => {
            const data = event.data as unknown as { requestId?: string; emittedAt?: number };
            if (data.requestId) waiters.get(data.requestId)?.(Date.now(), data.emittedAt ?? Date.now());
        },
        status => {
            feedState = status;
            for (const waiter of statusWaiters) waiter();
        }
    );
    const feedConnected = () =>
        new Promise<void>(resolve => {
            const check = () => {
                if (feedState !== 'connected') return;
                statusWaiters.delete(check);
                resolve();
            };
            statusWaiters.add(check);
            check();
        });
    await feedConnected();
    result.feedConnect.push(performance.now() - feedStart);

    /** Times one operation and pairs it with its own request: the latest fetch of that URL after it started. */
    const timed = async (op: string, url: string, run: () => Promise<unknown>, into: RequestTiming[]) => {
        const start = performance.now();
        try {
            await run();
        } catch (error) {
            result.errors.push(`${op}: ${error instanceof Error ? error.message : String(error)}`);
            return;
        }
        const end = performance.now();
        const calledAt = (called.get(url) ?? []).filter(at => at >= start - 0.5).at(0) ?? start;
        const entry = (performance.getEntriesByName(url, 'resource') as PerformanceResourceTiming[])
            .filter(item => item.startTime >= start - 0.5)
            .at(0);
        if (entry && !result.protocols.includes(entry.nextHopProtocol)) result.protocols.push(entry.nextHopProtocol);
        const connect = entry && entry.connectEnd > entry.connectStart ? entry.connectEnd - entry.connectStart : 0;
        into.push({
            op,
            total: end - start,
            schedulerQueue: calledAt - start,
            browserStall: entry ? Math.max(0, entry.requestStart - entry.startTime - connect) : null,
            connect: entry ? connect : null,
            ttfb: entry ? entry.responseStart - entry.requestStart : null,
            body: entry ? entry.responseEnd - entry.responseStart : null,
            server: entry?.serverTiming.find(item => item.name === 'app')?.duration ?? null,
        });
    };

    // Background: the window refreshes git metadata for every place and the worktree lists, round after round, and does not
    // ask a route again while its last read is still under way (as the app's shared reads do).
    let running = true;
    const background: Promise<void>[] = [];
    if (cell.loaded) {
        const reads: [string, string, () => Promise<unknown>][] = [];
        for (const place of cell.places) {
            const query = new URLSearchParams({
                folderId: place.folderId,
                ...(place.workspaceId && { workspaceId: place.workspaceId }),
            });
            const git = `${cell.base}/v1/projects/${place.projectId}/git`;
            reads.push([
                'git-status',
                `${git}/status?${query}`,
                () => transport.getGitStatus(place.projectId as never, place as never),
            ]);
            reads.push([
                'git-head',
                `${git}/head?${query}`,
                () => transport.getGitHead(place.projectId as never, place as never),
            ]);
        }
        for (const projectId of new Set(cell.places.map(place => place.projectId)))
            reads.push([
                'worktrees',
                `${cell.base}/v1/projects/${projectId}/worktrees`,
                () => transport.getProjectWorktrees(projectId as never),
            ]);
        reads.push(['projects-info', `${cell.base}/v1/projects/info`, () => transport.getProjectsInfo()]);
        for (const [op, url, run] of reads)
            background.push(
                (async () => {
                    await sleep(random() * 200);
                    while (running) {
                        await timed(op, url, run, result.background);
                        await sleep(1000);
                    }
                })()
            );
        await sleep(300);
    }

    if (cell.reconnect) {
        for (let index = 0; index < cell.samples; index++) {
            await sleep(300);
            const dropped = performance.now();
            await control('/control/drop', {});
            await new Promise<void>(resolve => {
                const check = () => {
                    if (feedState === 'connected') return;
                    statusWaiters.delete(check);
                    resolve();
                };
                statusWaiters.add(check);
                check();
            });
            await feedConnected();
            const feedMs = performance.now() - dropped;
            await transport.getHealth().catch(error => result.errors.push(`health: ${String(error)}`));
            result.reconnect.push({ feedMs, healthMs: performance.now() - dropped });
        }
    } else {
        for (let index = 0; index < cell.samples; index++) {
            await sleep(150 + random() * 200);
            const chatId = cell.chats[index % cell.chats.length] as string;
            const requestId = `${cell.name}-${index}`;
            performance.clearResourceTimings();
            const t0 = performance.now();
            const event = new Promise<void>(resolve => {
                const timer = setTimeout(() => {
                    result.errors.push(`event ${requestId} not delivered in 20 s`);
                    resolve();
                }, 20_000);
                waiters.set(requestId, (receivedAt, emittedAt) => {
                    clearTimeout(timer);
                    result.eventDelays.push(receivedAt - emittedAt);
                    result.sendToEvent.push(performance.now() - t0);
                    resolve();
                });
            });
            await Promise.all([
                timed(
                    `items-${chatId.split('_').at(-1)}`,
                    `${cell.base}/v1/chats/${chatId}/items?after=0`,
                    () => transport.getItems({ chatId } as never),
                    result.foreground
                ),
                timed('health', `${cell.base}/v1/health`, () => transport.getHealth(), result.foreground),
                timed(
                    'send-ack',
                    `${cell.base}/v1/commands`,
                    () => transport.command({ type: 'send', chatId, text: 'hello', requestId } as never),
                    result.foreground
                ),
                event,
            ]);
        }
    }

    running = false;
    await Promise.all(background);
    stop();

    return result;
}

async function main() {
    for (;;) {
        const next = (await control('/control/next')) as { done: true } | { cell: RendererCell };
        if ('done' in next) break;
        const outcome = await runCell(next.cell).catch(error => ({ name: next.cell.name, fatal: String(error) }));
        await control('/control/result', outcome);
    }
    await control('/control/finished', {});
}

void main();
