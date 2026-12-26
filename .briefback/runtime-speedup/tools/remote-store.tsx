/** Scratch-only RootStore benchmark. Run with Bun from the repository root. JSON response bytes exclude framing. */
import { writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { Window } from 'happy-dom';
import { observe } from 'mobx';
import { observer } from 'mobx-react-lite';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { FixtureTransport } from '../../../packages/app/src/daemon/fixtureTransport';
import { RootStore } from '../../../packages/app/src/stores/RootStore';
import { ProjectState } from '../../../packages/app/src/stores/ProjectState';
import type { ClowdyEvent } from '@clowdy/protocol';
import type { FeedStatus, Transport } from '../../../packages/app/src/daemon/transport';

const dom = new Window();
Object.assign(globalThis, {
    window: dom,
    document: dom.document,
    HTMLElement: dom.HTMLElement,
    navigator: dom.navigator,
});
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const wait = async (test: () => boolean) => {
    const until = performance.now() + 8000;
    while (!test()) {
        if (performance.now() > until) throw new Error('Benchmark condition timed out');
        await sleep(2);
    }
};
const storage = () => {
    const map = new Map<string, string>();
    return {
        getItem: (k: string) => map.get(k) ?? null,
        setItem: (k: string, v: string) => void map.set(k, v),
        removeItem: (k: string) => void map.delete(k),
    };
};
const results: unknown[] = [];
for (const rtt of [0, 80, 250]) {
    for (const device of ['healthy', 'slow', 'dead', 'stall'] as const) {
        const events: Array<{ method: string; start: number; end?: number; bytes?: number }> = [];
        const base = new FixtureTransport();
        let feedAt = 0;
        let feedPayloadBytes = 0;
        let feedEvents = 0;
        let feedStatus: ((status: FeedStatus) => void) | undefined;
        let responseStall = 0;
        const remote = new Proxy(base, {
            get(target, prop: keyof Transport) {
                const value = target[prop];
                if (typeof value !== 'function') return value;
                if (prop === 'subscribe')
                    return (
                        cursor: number,
                        onEvent: (event: ClowdyEvent) => void,
                        onStatus: (status: FeedStatus) => void
                    ) => {
                        feedStatus = onStatus;
                        const entry = { method: `subscribe(${cursor})`, start: performance.now(), bytes: 0 };
                        events.push(entry);
                        let dispose: (() => void) | undefined;
                        let canceled = false;
                        void sleep(rtt + responseStall).then(() => {
                            if (canceled) return;
                            dispose = target.subscribe(
                                cursor,
                                event => {
                                    feedPayloadBytes += Buffer.byteLength(JSON.stringify(event));
                                    feedEvents++;
                                    onEvent(event);
                                },
                                status => {
                                    feedAt = performance.now();
                                    onStatus(status);
                                }
                            );
                        });
                        return () => {
                            canceled = true;
                            dispose?.();
                        };
                    };
                if (!String(prop).startsWith('get')) return value.bind(target);
                return async (...args: any[]) => {
                    const entry = { method: String(prop), start: performance.now(), end: 0, bytes: 0 };
                    events.push(entry);
                    await sleep(rtt + responseStall);
                    const result = await (value as Function).apply(target, args);
                    entry.end = performance.now();
                    entry.bytes = Buffer.byteLength(JSON.stringify(result) ?? '');
                    return result;
                };
            },
        }) as Transport;
        const started = performance.now();
        const root = new RootStore(new FixtureTransport(), {
            storage: storage(),
            ensureWorkspace: async () => {
                const entry = { method: 'ensureWorkspace', start: performance.now(), end: 0, bytes: 0 };
                events.push(entry);
                await sleep(
                    device === 'healthy' ? rtt : device === 'slow' ? 800 + rtt : device === 'stall' ? 1200 + rtt : 1500
                );
                entry.end = performance.now();
                return {
                    daemonId: 'enrolled:fixture:remote',
                    url: 'http://127.0.0.1:1',
                    token: 'fixture',
                    status: device === 'dead' ? 'offline' : 'connected',
                    backendTunnel: true,
                };
            },
            createEnrolledTransport: () => remote,
        });
        const connecting = root.openEnrolledDaemon({
            connectionId: 'fixture',
            machineId: 'remote',
            backendId: 'scratch',
        });
        await root.load();
        await wait(() => root.selectedProject?.status === 'ready');
        const localReady = performance.now() - started;
        const peer = await connecting;
        const connectMs = performance.now() - started;
        const connectSequence = events.map(event => ({
            ...event,
            start: event.start - started,
            end: event.end ? event.end - started : undefined,
        }));
        if (device === 'dead') {
            results.push({ rtt, device, localReadyMs: localReady, connectMs, status: peer.phase, sequence: events });
            root.dispose();
            continue;
        }
        await sleep(rtt + 10);
        const project = peer.projects.find(candidate => !candidate.personal)!;
        const state = new ProjectState(peer.gatedTransport, project);
        peer.states.set(project.id, state);
        await state.load();
        const mount = dom.document.createElement('div');
        dom.document.body.append(mount);
        let renders = 0;
        const ChatList = observer(() => {
            renders++;
            return createElement(
                'ul',
                {},
                [...state.chats.values()].map(chat => createElement('li', { key: chat.id }, chat.title))
            );
        });
        const ui = createRoot(mount as unknown as HTMLElement);
        flushSync(() => ui.render(createElement(ChatList)));
        let updates = 0;
        let rootUpdates = 0;
        const disposers = [
            observe(root, () => rootUpdates++),
            observe(peer, () => updates++),
            observe(state, () => updates++),
        ];
        const beforeRenders = renders;
        events.length = 0;
        feedPayloadBytes = 0;
        feedEvents = 0;
        root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'offline' });
        const chat = [...state.chats.values()][0]!;
        await base.command({ type: 'chat.rename', chatId: chat.id, title: 'Changed while disconnected' });
        responseStall = device === 'stall' ? 1200 : 0;
        const reconnectAt = performance.now();
        feedAt = 0;
        root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'connected' });
        await wait(() => peer.phase === 'ready' && feedAt > reconnectAt);
        await sleep(rtt + responseStall + 10);
        if (state.chats.get(chat.id)?.title !== 'Changed while disconnected')
            throw new Error('Recovery lost chat update');
        if ([...state.chats.keys()].length !== new Set(state.chats.keys()).size)
            throw new Error('Recovery duplicated chat');
        const recovery = {
            ms: feedAt - reconnectAt,
            requests: events.filter(e => !e.method.startsWith('subscribe')).length,
            snapshots: events.filter(e => e.method.includes('Snapshot')).length,
            bytes: events.reduce((sum, e) => sum + (e.bytes ?? 0), 0),
            feedPayloadBytes,
            feedEvents,
            observableUpdates: updates,
            rootUpdates,
            listRenders: renders - beforeRenders,
            sequence: events.map(e => ({
                ...e,
                start: e.start - reconnectAt,
                end: e.end ? e.end - reconnectAt : undefined,
            })),
        };
        let unchanged: unknown;
        let expired: unknown;
        if (device === 'healthy') {
            events.length = 0;
            const unchangedRenders = renders;
            root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'offline' });
            const at = performance.now();
            feedAt = 0;
            root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'connected' });
            await wait(() => peer.phase === 'ready' && feedAt > at);
            await sleep(rtt + 10);
            unchanged = {
                ms: feedAt - at,
                listRenders: renders - unchangedRenders,
                snapshots: events.filter(e => e.method.includes('Snapshot')).length,
                bytes: events.reduce((sum, e) => sum + (e.bytes ?? 0), 0),
                sequence: events.map(e => ({ ...e, start: e.start - at, end: e.end ? e.end - at : undefined })),
            };
            events.length = 0;
            const expiredRenders = renders;
            const expiredAt = performance.now();
            feedAt = 0;
            feedStatus?.('resync');
            await wait(() => peer.phase === 'ready' && feedAt > expiredAt);
            await sleep(rtt + 10);
            expired = {
                ms: feedAt - expiredAt,
                listRenders: renders - expiredRenders,
                snapshots: events.filter(e => e.method.includes('Snapshot')).length,
                bytes: events.reduce((sum, e) => sum + (e.bytes ?? 0), 0),
                sequence: events.map(e => ({
                    ...e,
                    start: e.start - expiredAt,
                    end: e.end ? e.end - expiredAt : undefined,
                })),
            };
        }
        disposers.forEach(dispose => dispose());
        flushSync(() => ui.unmount());
        mount.remove();
        root.dispose();
        results.push({
            rtt,
            device,
            localReadyMs: localReady,
            connectMs,
            connectSequence,
            recovery,
            unchanged,
            expired,
        });
        console.log(
            JSON.stringify({
                rtt,
                device,
                localReadyMs: localReady,
                connectMs,
                recoveryMs: recovery.ms,
                requests: recovery.requests,
                bytes: recovery.bytes,
                updates: recovery.observableUpdates,
                renders: recovery.listRenders,
            })
        );
    }
}
writeFileSync(
    process.argv[2] ?? '/tmp/clo959-remote-store.json',
    JSON.stringify(
        {
            revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
            scope: 'Production RootStore/DaemonSession/ProjectState; synthetic FixtureTransport delays, no TCP/TLS or daemon process; actual React observer list in happy-dom; JSON response bytes exclude framing; single sample per case',
            results,
        },
        null,
        2
    )
);
await dom.happyDOM.close();
