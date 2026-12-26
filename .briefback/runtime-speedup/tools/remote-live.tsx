/** Real scratch daemon, production HttpTransport/RootStore, retained stream updates across a transport drop. */
import { writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';

import { appendItem, cutStream, updateItem } from '../../../apps/daemon/src/domain/items';
import { cleanTempDirs, ScriptEngine, scriptEngines, startHarness } from '../../../apps/daemon/test/helpers';
import { startLatencyProxy } from '../../../apps/desktop/scripts/transport-baseline-proxy';
import { createUnavailableTransport } from '../../../packages/app/src/daemon/config';
import { HttpTransport } from '../../../packages/app/src/daemon/httpTransport';
import { ProjectState } from '../../../packages/app/src/stores/ProjectState';
import { RootStore } from '../../../packages/app/src/stores/RootStore';

import type { Socket } from 'node:net';
import type { SocketLike } from '../../../packages/app/src/daemon/interactiveSocket';

/** Pauses reads in both directions, including sockets accepted during the pause; bytes resume in TCP order. */
async function startStallGate(targetPort: number) {
    const sockets = new Set<Socket>();
    let held = false;
    const server = createServer(client => {
        const upstream = connect(targetPort, '127.0.0.1');
        sockets.add(client);
        sockets.add(upstream);
        const close = () => {
            sockets.delete(client);
            sockets.delete(upstream);
            client.destroy();
            upstream.destroy();
        };
        client.on('error', close);
        upstream.on('error', close);
        client.on('close', close);
        upstream.on('close', close);
        client.pipe(upstream);
        upstream.pipe(client);
        if (held) {
            client.pause();
            upstream.pause();
        }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Stall gate did not listen');
    return {
        port: address.port,
        hold(value: boolean) {
            held = value;
            for (const socket of sockets) {
                if (held) socket.pause();
                else socket.resume();
            }
        },
        async close() {
            for (const socket of sockets) socket.destroy();
            await new Promise<void>(resolve => server.close(() => resolve()));
        },
    };
}

const wait = async (condition: () => boolean, label: string) => {
    const deadline = performance.now() + 15_000;
    while (!condition()) {
        if (performance.now() > deadline) throw new Error(`Timed out: ${label}`);
        await Bun.sleep(5);
    }
};
const h = await startHarness(
    { systemSkillsSource: process.env.CLOWDY_SYSTEM_SKILLS_DIR },
    {
        engines: scriptEngines(
            new ScriptEngine(async function* () {
                yield { type: 'done', result: 'Scratch seed ready' };
            })
        ),
    }
);
const results: unknown[] = [];
const samples = Number(process.env.REMOTE_LIVE_SAMPLES) || 3;
try {
    const project = h.openRepo();
    const { chat } = h.ok('chat.create', { projectId: project.id });
    const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Scratch recovery check' });
    await wait(() => ['succeeded', 'failed', 'canceled'].includes(h.run(runId).status), 'scratch run completion');
    const rows = h.store.tx(() =>
        Array.from({ length: 250 }, (_, index) => appendItem(h.store, runId, { kind: 'note', text: `Seed ${index}` }))
    );
    const edited = rows.at(-3)!;
    let removed = rows.at(-1)!;
    const cases = [
        { rtt: 0, stallMs: 0 },
        { rtt: 80, stallMs: 0 },
        { rtt: 250, stallMs: 0 },
        { rtt: 250, stallMs: 1000 },
    ];
    for (const { rtt, stallMs, sample } of Array.from({ length: samples }, (_, sample) =>
        cases.map(cell => ({ ...cell, sample }))
    ).flat()) {
        const gate = await startStallGate(Number(new URL(h.url).port));
        const proxy = await startLatencyProxy(gate.port, { rttMs: rtt }, 959);
        const sequence: Array<{
            at: number;
            direction: string;
            type: string;
            path?: string;
            cursor?: number;
            bytes: number;
        }> = [];
        const sockets = new Set<WebSocket>();
        let payloadBytesIn = 0;
        let payloadBytesOut = 0;
        const transport = new HttpTransport({
            url: `http://127.0.0.1:${proxy.port}`,
            token: h.config.token,
            openSocket: (url, protocols) => {
                const socket = new WebSocket(url, protocols);
                sockets.add(socket);
                socket.addEventListener('close', () => sockets.delete(socket));
                socket.addEventListener('message', event => {
                    const raw = String(event.data);
                    payloadBytesIn += Buffer.byteLength(raw);
                    const data = JSON.parse(raw);
                    sequence.push({
                        at: performance.now(),
                        direction: 'in',
                        type: data.type,
                        bytes: Buffer.byteLength(raw),
                    });
                });
                const send = socket.send.bind(socket);
                socket.send = data => {
                    if (typeof data === 'string') {
                        const frame = JSON.parse(data);
                        const bytes = Buffer.byteLength(data);
                        payloadBytesOut += bytes;
                        sequence.push({
                            at: performance.now(),
                            direction: 'out',
                            type: frame.type,
                            path: frame.path,
                            cursor: frame.cursor,
                            bytes,
                        });
                    }
                    send(data);
                };
                return socket as unknown as SocketLike;
            },
        });
        const daemonId = 'enrolled:live:remote';
        const root = new RootStore(createUnavailableTransport('Scratch peer only', false), {
            cloudOnly: true,
            storage: undefined,
            ensureWorkspace: async () => ({
                daemonId,
                url: `http://127.0.0.1:${proxy.port}`,
                token: h.config.token,
                status: 'connected',
                backendTunnel: true,
            }),
            createEnrolledTransport: () => transport,
        });
        let release = () => {};
        let releaseStall: ReturnType<typeof setTimeout> | undefined;
        try {
            await root.load();
            const connectAt = performance.now();
            const peer = await root.openEnrolledDaemon({ connectionId: 'live', machineId: 'remote' });
            if (peer.phase !== 'ready') throw new Error(`Peer did not open: ${peer.loadError}`);
            await wait(() => peer.cursor === h.store.headCursor(), 'initial feed cursor');
            const connectMs = performance.now() - connectAt;
            const state = new ProjectState(
                peer.gatedTransport,
                peer.projects.find(candidate => candidate.id === project.id)!
            );
            peer.states.set(project.id, state);
            if (!(await state.load())) throw new Error('Peer project did not load');
            const stream = peer.streams.of(runId);
            release = peer.streams.hold(stream);
            await stream.load();
            const initialIds = [...stream.ids];
            if (!stream.items.some(item => item.id === edited.id)) throw new Error('Edited item outside loaded page');
            await Bun.sleep(rtt + 30);
            const beforeCursor = peer.cursor;
            const beforeBoundary = stream.olderBefore;
            root.applyWorkspaceStatus({ daemonId, status: 'offline' });
            proxy.dropAll();
            await wait(() => sockets.size === 0, 'transport closed');
            const updatedText = `Updated during RTT ${rtt} outage`;
            updateItem(h.store, runId, edited.seq, { kind: 'note', text: updatedText });
            cutStream(h.store, h.run(runId), removed.seq);
            const replacement = appendItem(h.store, runId, { kind: 'note', text: `Replacement at RTT ${rtt}` });
            h.ok('chat.rename', { chatId: chat.id, title: `Recovered RTT ${rtt}` });
            const afterCursor = h.store.headCursor();
            sequence.length = 0;
            payloadBytesIn = 0;
            payloadBytesOut = 0;
            proxy.reset();
            const recoveryAt = performance.now();
            if (stallMs) {
                gate.hold(true);
                releaseStall = setTimeout(() => gate.hold(false), stallMs);
            }
            root.applyWorkspaceStatus({ daemonId, status: 'connected' });
            await wait(
                () =>
                    peer.phase === 'ready' &&
                    sequence.some(frame => frame.direction === 'in' && frame.type === 'subscribed') &&
                    peer.cursor >= afterCursor &&
                    stream.status === 'ready' &&
                    stream.item(edited.id)?.body.text === updatedText &&
                    stream.item(replacement.id) !== undefined &&
                    !stream.item(removed.id) &&
                    state.chats.get(chat.id)?.title === `Recovered RTT ${rtt}`,
                'authoritative stream and chat recovery'
            );
            const recoveryMs = performance.now() - recoveryAt;
            if (new Set(stream.ids).size !== stream.ids.length) throw new Error('Duplicated stream item');
            const expected = initialIds.filter(id => id !== removed.id);
            expected.push(replacement.id);
            if (JSON.stringify(stream.ids) !== JSON.stringify(expected))
                throw new Error('Lost or reordered stream item');
            if (beforeBoundary !== stream.olderBefore) throw new Error('Lost earlier-page boundary');
            results.push({
                rtt,
                stallMs,
                sample,
                connectMs,
                recoveryMs,
                beforeCursor,
                afterCursor,
                requests: sequence.filter(frame => frame.direction === 'out' && frame.type === 'request').length,
                snapshots: sequence.filter(frame => frame.direction === 'out' && frame.path?.includes('snapshot'))
                    .length,
                payloadBytesIn,
                payloadBytesOut,
                link: proxy.counters(),
                sequence: sequence.map(frame => ({ ...frame, at: frame.at - recoveryAt })),
                initialRows: initialIds.length,
                assertions: [
                    'allLoadedIDsInOrder',
                    'updatedItem',
                    'removedItemAbsent',
                    'replacementAtReusedSeq',
                    'chatRename',
                    'noDuplicateIDs',
                    'olderBoundaryRetained',
                ],
            });
            removed = replacement;
            console.log(
                JSON.stringify({
                    rtt,
                    stallMs,
                    connectMs,
                    recoveryMs,
                    requests: sequence.filter(frame => frame.type === 'request').length,
                    payloadBytesIn,
                })
            );
        } finally {
            clearTimeout(releaseStall);
            release();
            root.dispose();
            transport.close();
            await proxy.close();
            await gate.close();
        }
    }
    writeFileSync(
        process.argv[2] ?? '/tmp/clo959-remote-live.json',
        JSON.stringify(
            {
                stores: process.argv[3] ?? 'current',
                samples,
                scope: 'Real isolated scratch daemon; production RootStore/ProjectState/HttpTransport/StreamStore under Bun; loopback TCP latency proxy; synthetic notes only; no Electron renderer, production data, or cloud',
                results,
            },
            null,
            2
        )
    );
} finally {
    await h.stop();
    await cleanTempDirs();
}
