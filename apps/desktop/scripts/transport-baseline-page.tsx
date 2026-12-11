/**
 * The page side of the renderer baseline (`check-transport-baseline.ts`), bundled for a hidden Electron window. It drives the
 * app's own `HttpTransport` (with the integrated metadata scheduler) against the synthetic daemon behind the latency proxy, and
 * classifies each foreground request with the Resource Timing entries Chromium records for it. It is a `.tsx` file so the
 * scripts' Bun-typed project leaves it out: it is checked against the renderer's DOM types instead (see the runner).
 */
import { HttpTransport } from '../src/renderer/daemon/httpTransport';
import { StreamStore } from '../src/renderer/stores/StreamStore';
import { createRandom } from './transport-baseline-lib';

import type { SocketLike } from '../src/renderer/daemon/interactiveSocket';
import type { Transport } from '../src/renderer/daemon/transport';
import type { RendererCell, RendererCellResult, RequestTiming } from './transport-baseline-lib';

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const control = (path: string, body?: unknown) =>
    fetch(path, body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }).then(r => r.json());
const MIB = 1024 * 1024;

async function runCell(cell: RendererCell): Promise<RendererCellResult> {
    const random = createRandom(cell.seed);
    const called = new Map<string, number[]>();
    const transport = new HttpTransport({
        url: cell.base,
        token: 'fixture-token',
        openSocket: (url, protocols) => {
            const socket = new WebSocket(url, protocols);
            const send = socket.send.bind(socket);
            socket.send = data => {
                if (typeof data === 'string') {
                    const frame = JSON.parse(data);
                    if (frame.type === 'request') {
                        const path = cell.base + frame.path;
                        called.set(path, [...(called.get(path) ?? []), performance.now()]);
                    }
                }
                send(data);
            };
            return socket as unknown as SocketLike;
        },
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
        backgroundFailures: {},
        reopen: [],
        recovery: [],
    };
    // The chat open under test: the candidate's page read, or the full read of the earlier stages, on the same `RunStream`.
    // A wrapper without `getHistory` is what `RunStream` sees from a transport that cannot page.
    const opener: Transport =
        cell.open === 'page'
            ? transport
            : ({ getItems: (target, after, signal) => transport.getItems(target, after, signal) } as Transport);
    const openUrl = (runId: string) =>
        `${cell.base}/v1/runs/${runId}/items?${cell.open === 'page' ? 'history=page' : 'after=0'}`;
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
        let rows: number | undefined;
        try {
            const value = await run();
            if (typeof value === 'number') {
                rows = value;
                if (
                    op.startsWith('open-') &&
                    value !==
                        (op === 'open-short' ? 20 : cell.open === 'page' ? 200 : op === 'open-medium' ? 300 : 2000)
                )
                    throw new Error('Unexpected history row count');
            }
        } catch (error) {
            // A background read that hits its deadline or a full queue is the scheduler working: counted, not an error.
            if (into === result.background) {
                const name = error instanceof Error ? error.name : 'Error';
                result.backgroundFailures[`${op}:${name}`] = (result.backgroundFailures[`${op}:${name}`] ?? 0) + 1;
            } else result.errors.push(`${op}: ${error instanceof Error ? error.message : String(error)}`);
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
            bytes: entry ? entry.encodedBodySize : null,
            ...(rows !== undefined && { rows }),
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

    const sizeOf = (chatId: string) => chatId.split('_').at(-1) as string;
    const projectId = cell.places[0]?.projectId as string;

    // Bulk beside the foreground: a held download (the daemon never finishes it), or repeated 1 MiB downloads.
    const bulkResult = {
        completed: 0,
        bytes: 0,
        secondAfterCancelMs: null as number | null,
        secondQueuedMs: null as number | null,
    };
    const heldBulk = new AbortController();
    let heldBulkRead: Promise<unknown> | undefined;
    let secondBulk: { read: Promise<number>; startedAt: number; doneAt?: number } | undefined;
    let downloading: Promise<void> | undefined;
    if (cell.bulk === 'held') {
        heldBulkRead = transport.getAttachment(projectId as never, 'held', heldBulk.signal).catch(() => undefined);
        await sleep(200);
        const startedAt = performance.now();
        const second: { read: Promise<number>; startedAt: number; doneAt?: number } = {
            startedAt,
            read: transport.getAttachment(projectId as never, 'small').then(blob => {
                second.doneAt = performance.now();
                return blob.size;
            }),
        };
        secondBulk = second;
    } else if (cell.bulk === 'download') {
        downloading = (async () => {
            for (let index = 0; running; index++) {
                const blob = await transport.getAttachment(projectId as never, `big-${index}`).catch(() => undefined);
                if (blob) {
                    bulkResult.completed++;
                    bulkResult.bytes += blob.size;
                }
            }
        })();
    }

    if (cell.reconnect) {
        // A few chats held open, as the open windows of the app hold their streams: after the feed is back the app reloads each.
        const store = new StreamStore(opener);
        for (const chatId of cell.chats.filter(id => sizeOf(id) !== 'short')) await store.of(chatId as never).load();
        for (const chatId of cell.chats.filter(id => sizeOf(id) !== 'short')) store.hold(store.of(chatId as never));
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
            const reloadStart = performance.now();
            await store.reloadAll();
            const reloadMs = performance.now() - reloadStart;
            const entries = (performance.getEntriesByType('resource') as PerformanceResourceTiming[]).filter(
                item => item.name.includes('/items?after=0') && item.startTime >= reloadStart - 1
            );
            result.recovery.push({
                feedMs,
                reloadMs,
                reloadBytes: entries.length ? entries.reduce((sum, item) => sum + item.encodedBodySize, 0) : null,
            });
        }
        store.dispose();
    } else {
        const heldEvents: { requestId: string; delivered: Promise<boolean> }[] = [];
        if (cell.feedHeld) await control('/control/feed', { held: true });
        for (let index = 0; index < cell.samples; index++) {
            await sleep(150 + random() * 200);
            const chatId = cell.chats[index % cell.chats.length] as string;
            const requestId = `${cell.name}-${index}`;
            performance.clearResourceTimings();
            const t0 = performance.now();
            const event = new Promise<boolean>(resolve => {
                // A held feed is released after the samples: its frames are awaited then, not here.
                const timer = cell.feedHeld
                    ? undefined
                    : setTimeout(() => {
                          result.errors.push(`event ${requestId} not delivered in 60 s`);
                          resolve(false);
                      }, 60_000);
                waiters.set(requestId, (receivedAt, emittedAt) => {
                    clearTimeout(timer);
                    if (!cell.feedHeld) {
                        result.eventDelays.push(receivedAt - emittedAt);
                        result.sendToEvent.push(performance.now() - t0);
                    }
                    resolve(true);
                });
            });
            if (cell.feedHeld) heldEvents.push({ requestId, delivered: event });
            const store = new StreamStore(opener);
            const stream = store.of(chatId as never);
            const release = store.hold(stream);
            await Promise.all([
                timed(
                    `open-${sizeOf(chatId)}`,
                    openUrl(chatId),
                    async () => {
                        await stream.load();
                        if (stream.status !== 'ready') throw new Error(stream.error || 'chat did not load');
                        return stream.ids.length;
                    },
                    result.foreground
                ),
                timed('health', `${cell.base}/v1/health`, () => transport.getHealth(), result.foreground),
                timed(
                    'send-ack',
                    `${cell.base}/v1/commands`,
                    () => transport.command({ type: 'send', chatId, text: 'hello', requestId } as never),
                    result.foreground
                ),
                cell.feedHeld ? Promise.resolve() : event,
            ]);
            // The chat is closed and shown again: the store keeps it, so nothing is asked of the daemon.
            release();
            const requestsBefore = called.get(openUrl(chatId))?.length ?? 0;
            const reopenAt = performance.now();
            const again = store.of(chatId as never);
            const releaseAgain = store.hold(again);
            await again.load();
            result.reopen.push({
                total: performance.now() - reopenAt,
                requests: (called.get(openUrl(chatId))?.length ?? 0) - requestsBefore,
            });
            releaseAgain();
            store.dispose();
        }
        if (cell.feedHeld) {
            const releasedAt = performance.now();
            await control('/control/feed', { held: false });
            const outcomes = await Promise.all(
                heldEvents.map(item =>
                    Promise.race([
                        item.delivered.then(ok => (ok ? performance.now() : null)),
                        sleep(20_000).then(() => null),
                    ])
                )
            );
            const delivered = outcomes.filter((at): at is number => at !== null);
            if (delivered.length !== heldEvents.length)
                result.errors.push(`${heldEvents.length - delivered.length} held events were not delivered`);
            result.heldFeed = {
                sent: heldEvents.length,
                delivered: delivered.length,
                lastAfterReleaseMs: delivered.length ? Math.max(...delivered) - releasedAt : 0,
            };
        }
    }

    running = false;
    if (cell.bulk === 'held' && secondBulk) {
        const abortedAt = performance.now();
        const stillQueued = secondBulk.doneAt === undefined;
        heldBulk.abort();
        await heldBulkRead;
        await secondBulk.read.catch(() => undefined);
        bulkResult.secondQueuedMs = stillQueued ? abortedAt - secondBulk.startedAt : null;
        bulkResult.secondAfterCancelMs = stillQueued && secondBulk.doneAt ? secondBulk.doneAt - abortedAt : null;
        if (!stillQueued) result.errors.push('the second bulk download was not queued behind the held one');
        bulkResult.completed = secondBulk.doneAt ? 1 : 0;
    }
    await downloading;
    if (cell.bulk) result.bulk = bulkResult;
    await Promise.all(background);
    stop();
    transport.close();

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
