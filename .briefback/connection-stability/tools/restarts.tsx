/**
 * How long a phone shows a device as reconnecting when the backend or the device's daemon restarts: real backend, daemon, RootStore and
 * HttpTransport over a link with a phone's round trip. Adapted from `.briefback/device-reconnect/tools/repro.tsx`. Synthetic data only.
 * `bun .briefback/connection-stability/tools/restarts.tsx <chats> <mbit> <rttMs> <runs> <cloudDownMs,...> <deviceDownMs,...>`
 */
import { connect, createServer } from 'node:net';

import { cleanup, closeFixtures, fixture } from '../../../apps/daemon/test/backend-workspace-fixture';
import { cleanTempDirs, restartHarness, ScriptEngine, scriptEngines } from '../../../apps/daemon/test/helpers';
import { startBackend } from '../../../apps/daemon/src/backend/server';
import { createUnavailableTransport } from '../../../packages/app/src/daemon/config';
import { HttpTransport } from '../../../packages/app/src/daemon/httpTransport';
import { ProjectState } from '../../../packages/app/src/stores/ProjectState';
import { RootStore } from '../../../packages/app/src/stores/RootStore';

import type { Socket } from 'node:net';
import type { SocketLike } from '../../../packages/app/src/daemon/interactiveSocket';

const CHATS = Number(process.argv[2] ?? 1543);
const MBIT = Number(process.argv[3] ?? 5);
const RTT = Number(process.argv[4] ?? 120);
const RUNS = Number(process.argv[5] ?? 5);
const CLOUD_DOWN = (process.argv[6] ?? '700').split(',').filter(Boolean).map(Number);
const DEVICE_DOWN = (process.argv[7] ?? '3000').split(',').filter(Boolean).map(Number);
const WATCH_S = 60;
const VERBOSE = process.env.VERBOSE === '1';
/** What the network between the server and the phone holds at once; past it the server's own socket fills up. */
const LINK_BUFFER = 512 * 1024;

const t0 = performance.now();
const say = (...parts: unknown[]) => console.log(...parts);
const log = (...parts: unknown[]) => VERBOSE && console.log(`${((performance.now() - t0) / 1000).toFixed(2).padStart(7)}s`, ...parts);

/**
 * One access link shared by all connections, with a bounded queue. Its far end is a proxy with TLS, as in production: a connection costs two round
 * trips before its first request, and a server that is down is told only after that request.
 */
async function startLink(targetPort: number, { rtt = RTT, mbit = MBIT, listenPort = 0 } = {}) {
    const sockets = new Set<Socket>();
    let free = 0;
    let queued = 0;
    let down = 0;
    let cut = false;
    const paused = new Set<Socket>();
    const server = createServer(client => {
        if (cut) return void client.destroy();
        const at = performance.now();
        const upstream = connect(targetPort, '127.0.0.1');
        let refused = false;
        upstream.on('error', () => {
            refused = true;
            setTimeout(() => client.destroy(), 3 * rtt);
        });
        for (const socket of [client, upstream]) {
            sockets.add(socket);
            socket.setNoDelay(true);
            socket.on('error', () => undefined);
            socket.on('close', () => {
                sockets.delete(socket);
                paused.delete(socket);
                if (!refused) client.destroy();
                upstream.destroy();
            });
        }
        client.on('data', chunk =>
            setTimeout(() => upstream.writable && upstream.write(chunk), Math.max(rtt / 2, at + 2.5 * rtt - performance.now()))
        );
        upstream.on('data', chunk => {
            const now = performance.now();
            free = Math.max(free, now) + (chunk.length * 8) / (mbit * 1000);
            queued += chunk.length;
            if (queued > LINK_BUFFER) {
                upstream.pause();
                paused.add(upstream);
            }
            setTimeout(
                () => {
                    queued -= chunk.length;
                    down += chunk.length;
                    if (client.writable) client.write(chunk);
                    if (queued <= LINK_BUFFER / 2) {
                        for (const socket of paused) socket.resume();
                        paused.clear();
                    }
                },
                free - now + rtt / 2
            );
        });
    });
    await new Promise<void>(resolve => server.listen(listenPort, '127.0.0.1', resolve));
    const address = server.address() as { port: number };
    return {
        port: address.port,
        get down() {
            return down;
        },
        cut(value: boolean) {
            cut = value;
            if (value) for (const socket of sockets) socket.destroy();
        },
        close: () => {
            for (const socket of sockets) socket.destroy();
            server.close();
        },
    };
}

const WORDS =
    'the build passes after the change and every focused test ran on the current branch with no new failures in the touched files while review found two issues that were fixed'.split(
        ' '
    );
const prose = (length: number) => {
    let text = '';
    while (text.length < length) text += `${WORDS[(Math.random() * WORDS.length) | 0]}${(Math.random() * 97) | 0} `;
    return text.slice(0, length);
};

const f = await fixture({
    engines: scriptEngines(
        new ScriptEngine(async function* () {
            yield { type: 'done', result: 'Seed ready' };
        })
    ),
});
const project = f.h.openRepo();
const { chat } = f.h.ok('chat.create', { projectId: project.id });
const { runId } = f.h.ok('chat.send', { chatId: chat.id, text: 'Seed' });
while (!['succeeded', 'failed'].includes(f.h.run(runId).status)) await Bun.sleep(10);

const { db } = f.h.store;
const seed = (table: string, id: string) => db.query(`SELECT * FROM ${table} WHERE id = ?`).get(id) as Record<string, any>;
const insert = (table: string, row: Record<string, any>) => {
    const keys = Object.keys(row);
    db.query(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...keys.map(k => row[k]));
};
const chatRow = seed('chats', chat.id);
const runRow = seed('runs', runId);
db.transaction(() => {
    for (let i = 0; i < CHATS; i++) {
        const chatId = `cht_seed${i}`;
        const root = `run_seed${i}`;
        insert('chats', {
            ...chatRow,
            id: chatId,
            title: `Seed chat ${i}`,
            orchestrator_run_id: null,
            archived_at: i % 30 === 0 ? null : Date.now(),
        });
        insert('runs', { ...runRow, id: root, root_run_id: root, chat_id: chatId, result: prose(2100) });
        db.query('UPDATE chats SET orchestrator_run_id = ? WHERE id = ?').run(root, chatId);
        insert('runs', { ...runRow, id: `${root}b`, root_run_id: root, parent_run_id: root, chat_id: null, result: prose(2100) });
    }
})();

/** The device dials the address it was paired with, over its own link; the backend itself moves behind it. */
const DEVICE_RTT = 130;
await f.server.stop(true);
let server = startBackend(f.store);
const port = server.port!;
const deviceLink = await startLink(port, { rtt: DEVICE_RTT, mbit: 100, listenPort: Number(new URL(f.url).port) });
await f.waitReady();
const link = await startLink(port);
const base = `http://127.0.0.1:${link.port}/v1/machines/${f.machine.id}/daemon`;
const direct = await f.remote(f.client.token, `projects/${project.id}/snapshot`);
log(`snapshot of the space: ${((await direct.text()).length / 1e6).toFixed(2)} MB, link ${MBIT} Mbit/s, ${RTT} ms`);

let socketCount = 0;
let httpCount = 0;
let closes = 0;
const transport = new HttpTransport({
    url: base,
    token: f.client.token,
    isLocal: false,
    backendTunnel: true,
    fetch: async (input, init) => {
        const path = new URL(String(input)).pathname.replace(/.*\/daemon/, '');
        const id = ++httpCount;
        const at = performance.now();
        log(`http#${id} ${init?.method ?? 'GET'} ${path}`);
        const response = await fetch(input, init);
        log(`http#${id} ${response.status} headers after ${Math.round(performance.now() - at)} ms`);
        return response;
    },
    openSocket: (url, protocols) => {
        // Bun sends no Origin, so the bearer goes in a header as the desktop sends it.
        const socket = new WebSocket(url, {
            protocols: [protocols[0]!],
            headers: { authorization: `Bearer ${f.client.token}`, 'x-clowdy-backend-protocol': '1' },
        } as never);
        const id = ++socketCount;
        socket.addEventListener('open', () => log(`ws#${id} open`));
        socket.addEventListener('close', event => {
            closes++;
            log(`ws#${id} closed ${event.code} ${event.reason}`);
        });
        const send = socket.send.bind(socket);
        const names = new Map<string, string>();
        socket.addEventListener('message', event => {
            const text = String(event.data);
            if (text.length > 200_000 || /"type":"(subscribed|resync|error)"/.test(text.slice(0, 60))) {
                const frame = JSON.parse(text);
                log(`ws#${id} <- ${frame.type} ${names.get(frame.id) ?? ''} ${(text.length / 1e6).toFixed(2)} MB ${frame.code ?? ''}`);
            }
        });
        socket.send = data => {
            const frame = JSON.parse(String(data));
            names.set(frame.id, frame.path ?? frame.type);
            if (frame.type === 'request' && /snapshot/.test(frame.path)) log(`ws#${id} -> ${frame.path}`);
            if (frame.type === 'subscribe') log(`ws#${id} -> subscribe ${frame.cursor ?? 'live'}`);
            send(data);
        };
        const close = socket.close.bind(socket);
        socket.close = (code, reason) => {
            log(`ws#${id} client closes: ${code} ${reason}`);
            close(code, reason);
        };
        return socket as unknown as SocketLike;
    },
});

const daemonId = 'enrolled:live:remote';
const root = new RootStore(createUnavailableTransport('Scratch peer only', false), {
    cloudOnly: true,
    storage: undefined,
    ensureWorkspace: async () => ({ daemonId, url: base, token: f.client.token, status: 'connected', backendTunnel: true }),
    createEnrolledTransport: () => transport,
});
cleanup.push(
    () => link.close(),
    () => root.dispose()
);

await root.load();
const opened = performance.now();
const peer = await root.openEnrolledDaemon({ connectionId: 'live', machineId: 'remote' });
const state = new ProjectState(peer.gatedTransport, peer.projects.find(p => p.id === project.id)!);
peer.states.set(project.id, state);
if (!(await state.load())) throw new Error('The space did not load');
log(`FIRST OPEN: chats on screen after ${((performance.now() - opened) / 1000).toFixed(1)} s, ${(link.down / 1e6).toFixed(1)} MB`);

let shown = '';
const status = () =>
    `phase=${peer.phase} feed=${(peer as any).syncStatus} banner=${(peer as any).bannerVisible} space=${state.status} opening=${root.isEnrolledDaemonConnecting(daemonId)}`;
const watcher = setInterval(() => {
    const now = status();
    if (now !== shown) log(`UI ${(shown = now)}`);
}, 20);
cleanup.push(() => clearInterval(watcher));

const TOAST_DELAY_MS = Number(process.env.TOAST_MS ?? 3000);
/** What makes the toast say Reconnecting once it lasts `TOAST_DELAY_MS`. */
const unwell = () =>
    peer.phase !== 'ready' || (peer as any).syncStatus !== 'connected' || root.daemons.entryOf(daemonId)?.status === 'connecting';

let harness = f.h;
const cloud = async (downMs: number) => {
    await server.stop(true);
    await Bun.sleep(downMs);
    server = startBackend(f.store, { port });
};
const device = async (downMs: number) => {
    await harness.stop();
    await Bun.sleep(downMs);
    harness = await restartHarness(harness, { engines: scriptEngines(new ScriptEngine(async function* () {})) });
};
cleanup.push(
    () => server.stop(true),
    () => deviceLink.close(),
    () => (harness === f.h ? undefined : harness.stop())
);

const quantile = (values: number[], q: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * q))]!;
for (const [name, downs, run] of [
    ['cloud restart', CLOUD_DOWN, cloud],
    ['device daemon restart', DEVICE_DOWN, device],
] as const)
    for (const down of downs) {
        const lasted: number[] = [];
        for (let i = 0; i < RUNS; i++) {
            // Restarts land at a random moment of the retry timers, never in step with them.
            await Bun.sleep(1000 + Math.random() * 700);
            log(`--- ${name}, down ${down} ms`);
            let from = 0;
            let longest = 0;
            const poll = setInterval(() => {
                const now = performance.now();
                if (unwell()) {
                    from ||= now;
                    longest = Math.max(longest, now - from);
                } else from = 0;
            }, 10);
            const at = performance.now();
            await run(down);
            let calm = performance.now();
            while (performance.now() - at < WATCH_S * 1000 && performance.now() - calm < 1500) {
                if (unwell()) calm = performance.now();
                await Bun.sleep(10);
            }
            clearInterval(poll);
            lasted.push(longest);
            log(`=== out of reach for ${(longest / 1000).toFixed(2)} s`);
        }
        const toasts = lasted.filter(ms => ms > TOAST_DELAY_MS);
        say(
            `${name}, down ${down} ms: out of reach p50 ${(quantile(lasted, 0.5) / 1000).toFixed(1)} s, max ${(Math.max(...lasted) / 1000).toFixed(1)} s; toast in ${toasts.length} of ${RUNS} runs [${lasted.map(ms => (ms / 1000).toFixed(1)).join(' ')}]`
        );
    }
await closeFixtures().catch(() => undefined);
await cleanTempDirs();
process.exit(0);
