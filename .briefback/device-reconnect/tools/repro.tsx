/**
 * A phone on a device's tunnel: real backend, real enrolled daemon, production RootStore and HttpTransport, a link with bounded bandwidth.
 * `bun .briefback/device-reconnect/tools/repro.tsx <chats> <mbit> <rttMs> [secondsToWatch] [scenarios] [missedMb]`. Synthetic data only.
 * Scenarios, comma separated: `drop` (the link is gone for 2 s), `outage` (gone for 40 s), `sleep` (the same, with `missedMb` of other chats' messages in the log
 * meanwhile), `resync` (everything is taken again). Each run has its own ports and data folder, so several can run at once.
 */
import { connect, createServer } from 'node:net';

import { cleanup, closeFixtures, fixture } from '../../../apps/daemon/test/backend-workspace-fixture';
import { cleanTempDirs, ScriptEngine, scriptEngines } from '../../../apps/daemon/test/helpers';
import { createUnavailableTransport } from '../../../packages/app/src/daemon/config';
import { HttpTransport } from '../../../packages/app/src/daemon/httpTransport';
import { ProjectState } from '../../../packages/app/src/stores/ProjectState';
import { RootStore } from '../../../packages/app/src/stores/RootStore';

import type { Socket } from 'node:net';
import type { SocketLike } from '../../../packages/app/src/daemon/interactiveSocket';

const CHATS = Number(process.argv[2] ?? 1543);
const MBIT = Number(process.argv[3] ?? 5);
const RTT = Number(process.argv[4] ?? 120);
const WATCH_S = Number(process.argv[5] ?? 60);
const SCENARIOS = (process.argv[6] ?? 'drop,resync').split(',');
const MISSED_MB = Number(process.argv[7] ?? 10);
/** What the network between the server and the phone holds at once; past it the server's own socket fills up. */
const LINK_BUFFER = 512 * 1024;

const t0 = performance.now();
const log = (...parts: unknown[]) => console.log(`${((performance.now() - t0) / 1000).toFixed(2).padStart(7)}s`, ...parts);

/** One access link shared by all connections, with a bounded queue. */
async function startLink(targetPort: number) {
    const sockets = new Set<Socket>();
    let free = 0;
    let queued = 0;
    let down = 0;
    let cut = false;
    const paused = new Set<Socket>();
    const server = createServer(client => {
        if (cut) return void client.destroy();
        const upstream = connect(targetPort, '127.0.0.1');
        for (const socket of [client, upstream]) {
            sockets.add(socket);
            socket.setNoDelay(true);
            socket.on('error', () => undefined);
            socket.on('close', () => {
                sockets.delete(socket);
                paused.delete(socket);
                client.destroy();
                upstream.destroy();
            });
        }
        client.on('data', chunk => setTimeout(() => upstream.writable && upstream.write(chunk), RTT / 2));
        upstream.on('data', chunk => {
            const now = performance.now();
            free = Math.max(free, now) + (chunk.length * 8) / (MBIT * 1000);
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
                free - now + RTT / 2
            );
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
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

const link = await startLink(Number(new URL(f.url).port));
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

/** What the agents of other chats wrote while the phone slept, and one rename at the end that the list has to show. */
let renamed = '';
const missMessages = () => {
    let bytes = 0;
    let n = 0;
    f.h.store.tx(() => {
        while (bytes < MISSED_MB * 1e6) {
            const id = `itm_missed${n}`;
            const text = prose(4500);
            bytes += text.length + 200;
            f.h.store.emit(
                project.id,
                { type: 'stream.item', item: { id, runId: `run_seed${1 + (n % (CHATS - 1))}`, seq: 1000 + n, at: Date.now(), body: { kind: 'assistant', text, done: true } } } as never,
                `stream.item:${id}`
            );
            n++;
        }
    });
    renamed = `Renamed ${Date.now()}`;
    f.h.ok('chat.rename', { chatId: chat.id, title: renamed });
    log(`missed: ${n} messages of other chats, ${(bytes / 1e6).toFixed(1)} MB`);
};

for (const [key, name, run] of [
    ['drop', 'short drop of the link (2 s)', async () => { link.cut(true); await Bun.sleep(2000); link.cut(false); }],
    ['outage', 'no network for 40 s', async () => { link.cut(true); await Bun.sleep(40_000); link.cut(false); log('the network is back'); }],
    ['sleep', `sleep with ${MISSED_MB} MB of other chats' messages missed`, async () => {
        link.cut(true); missMessages(); await Bun.sleep(2000); link.cut(false);
        const at = performance.now();
        void (async () => {
            while ((peer as any).syncStatus !== 'connected' || peer.phase !== 'ready') await Bun.sleep(10);
            const asked = performance.now();
            await transport.getHistory(runId).then(() => log(`>>> the open chat answered ${((performance.now() - asked) / 1000).toFixed(1)} s after it was asked`), e => log('>>> the open chat failed', String(e)));
        })();
        while (state.chats.get(chat.id)?.title !== renamed && performance.now() - at < WATCH_S * 1000) await Bun.sleep(10);
        log(`>>> the list is current ${((performance.now() - at) / 1000).toFixed(1)} s after the link is back: ${state.chats.get(chat.id)?.title === renamed}`);
    }],
    ['resync', 'resync: the device cannot go on from the cursor', async () => { root.applyWorkspaceStatus({ daemonId, status: 'offline' }); peer.resumeCursor = undefined; await Bun.sleep(200); root.applyWorkspaceStatus({ daemonId, status: 'connected' }); }],
] as const) {
    if (!SCENARIOS.includes(key)) continue;
    const before = link.down;
    const closed = closes;
    log(`--- ${name}`);
    const at = performance.now();
    await run();
    let calm = performance.now();
    while (performance.now() - at < WATCH_S * 1000) {
        const live = peer.phase === 'ready' && (peer as any).syncStatus === 'connected' && state.status === 'ready' && !peer.reloadPromise;
        if (!live) calm = performance.now();
        if (live && performance.now() - calm > 3000) break;
        await Bun.sleep(20);
    }
    const settled = performance.now() - calm > 2900;
    log(
        `=== ${name}: ${settled ? `back after ${((calm - at) / 1000).toFixed(1)} s` : `NOT BACK in ${WATCH_S} s`}, ${((link.down - before) / 1e6).toFixed(1)} MB, sockets closed ${closes - closed}`
    );
}
await closeFixtures();
await cleanTempDirs();
process.exit(0);
