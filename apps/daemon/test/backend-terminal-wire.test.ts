import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { WorkerStore } from '../src/backend/worker/store';
import { createWorkerTunnelHandler } from '../src/backend/worker/tunnel';
import {
    TunnelSocketBridge,
    tunnelFrame as terminalFrame,
    tunnelFrames as terminalFrames,
    isValidTerminalInput as terminalInput,
} from '../src/backend/workspace/socket';

test('terminal framing preserves split text and binary and rejects malformed or oversized input', async () => {
    const binary = new Uint8Array([0, 255, 128, 13]);
    const text = JSON.stringify({ type: 'resize', cols: 80, rows: 24 });
    const first = terminalFrame(text);
    const second = terminalFrame(binary);
    const stream = new ReadableStream<Uint8Array>({
        start(c) {
            c.enqueue(first.slice(0, 3));
            c.enqueue(first.slice(3));
            c.enqueue(second);
            c.close();
        },
    });
    const result = [];
    for await (const frame of terminalFrames(stream)) result.push(frame);
    expect(result).toEqual([text, binary]);
    expect(terminalInput(text)).toBe(true);
    expect(terminalInput(binary)).toBe(true);
    expect(terminalInput(new Uint8Array(65537))).toBe(false);
    expect(terminalInput('{"type":"resize","cols":501,"rows":24}')).toBe(false);
    expect(terminalInput('{"type":"command","command":"sh"}')).toBe(false);
    const broken = new ReadableStream<Uint8Array>({
        start(c) {
            c.enqueue(new Uint8Array([1, 255, 255, 255, 255]));
            c.close();
        },
    });
    await expect(
        (async () => {
            for await (const frame of terminalFrames(broken)) void frame;
        })()
    ).rejects.toThrow();
});

test('TunnelSocketBridge handles 1–4 MiB interactive frames and pauses on output backpressure until drain', async () => {
    const bridge = new TunnelSocketBridge('interactive');
    const bigInput = JSON.stringify({ v: 1, type: 'request', payload: 'x'.repeat(1_500_000) });
    bridge.message(bigInput);
    const decoded: (string | Uint8Array)[] = [];
    const readInput = (async () => {
        for await (const frame of terminalFrames(bridge.input)) {
            decoded.push(frame);
            break;
        }
    })();
    await readInput;
    expect(decoded).toEqual([bigInput]);

    const bigOutput = 'y'.repeat(1_600_000);
    const secondOutput = 'after-drain';
    const outputStream = new ReadableStream<Uint8Array>({
        start(c) {
            c.enqueue(terminalFrame(bigOutput));
            c.enqueue(terminalFrame(secondOutput));
            c.close();
        },
    });
    const sent: (string | Uint8Array)[] = [];
    let buffered = 0;
    let closedCode: number | undefined;
    const openDone = bridge.open(
        {
            send(data) {
                sent.push(data);
                if (sent.length === 1) {
                    buffered = 1_600_000;
                    return -1;
                }
                return typeof data === 'string' ? data.length : data.length;
            },
            close(code) {
                closedCode = code;
            },
            getBufferedAmount: () => buffered,
        },
        new Response(outputStream)
    );

    // Wait briefly: first frame is sent, second waits for drain without closing the bridge.
    await Bun.sleep(20);
    expect(sent).toEqual([bigOutput]);
    expect(closedCode).toBeUndefined();

    buffered = 0;
    bridge.drain();
    await openDone;
    expect(sent).toEqual([bigOutput, secondOutput]);
    expect(closedCode).toBe(1001);
});

test('DR8: openTerminalTunnel keeps screen, busy, and exit frames even when output fills the 1 MiB window', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'clowdy-dr8-'));
    const workerStore = new WorkerStore(dir);
    try {
        workerStore.saveMembership({
            backendId: 'b_dr8',
            url: 'http://127.0.0.1:1',
            machineId: 'm_dr8',
            token: 't_dr8',
            ca: null,
        });
        const membership = workerStore.membership('b_dr8')!;
        let attached: import('../src/terminals/session').TerminalListener | undefined;
        let attachCount = 0;
        const fakeSession = {
            attach: async (listener: import('../src/terminals/session').TerminalListener) => {
                attached = listener;
                attachCount++;
                listener.screen({
                    type: 'screen',
                    screen: `screen-${attachCount}`,
                    cols: 80,
                    rows: 24,
                    state: 'running',
                    busy: false,
                });
            },
            detach: () => {},
            write: () => {},
            resize: () => {},
        };
        const services = {
            terminals: { find: () => fakeSession },
        } as unknown as import('../src/commands').Services;
        const handler = createWorkerTunnelHandler(services, workerStore, async () => new Response('ok'));
        const input = new ReadableStream<Uint8Array>({ start() {} });
        const abort = new AbortController();
        const response = await handler(
            {
                operation: 'terminal-stream',
                transport: 'websocket',
                method: 'GET',
                target: '/v1/terminals/trm_dr8/stream',
            },
            {
                headers: {},
                body: input,
                signal: abort.signal,
                membership,
                actor: { userId: 'u_1', owner: true, spaceIds: [] },
            }
        );
        expect(response.status).toBe(200);
        await Bun.sleep(10);
        expect(attached).toBeDefined();

        // Fill right up to the 1 MiB stream window without reading from response.body.
        const chunk = new Uint8Array(1024).fill(65);
        for (let i = 0; i < 1100; i++) attached!.output(chunk);

        // Even while backpressured, busy, screen, and exit must NOT be dropped.
        const snapshotAfter = `screen-after-backpressure-${'x'.repeat(2048)}`;
        attached!.busy?.(true);
        attached!.screen({
            type: 'screen',
            screen: snapshotAfter,
            cols: 80,
            rows: 24,
            state: 'running',
            busy: true,
        });
        attached!.exit(0);
        attached!.gone();

        const frames: (string | Uint8Array)[] = [];
        for await (const frame of terminalFrames(response.body!)) {
            frames.push(frame);
        }
        const texts = frames.filter((f): f is string => typeof f === 'string').map(t => JSON.parse(t));
        expect(texts).toContainEqual({ type: 'busy', busy: true });
        expect(texts).toContainEqual({
            type: 'screen',
            screen: snapshotAfter,
            cols: 80,
            rows: 24,
            state: 'running',
            busy: true,
        });
        expect(texts).toContainEqual({ type: 'exit', exitCode: 0 });
    } finally {
        workerStore.close();
        rmSync(dir, { recursive: true, force: true });
    }
});

test('openTerminalTunnel cancels input on daemon-side close and on 404 without leaking reader tasks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'clowdy-tunnel-leak-'));
    const workerStore = new WorkerStore(dir);
    try {
        workerStore.saveMembership({
            backendId: 'b_leak',
            url: 'http://127.0.0.1:1',
            machineId: 'm_1',
            token: 't_leak',
            ca: null,
        });
        const membership = workerStore.membership('b_leak')!;
        let attached: import('../src/terminals/session').TerminalListener | undefined;
        let goneCanceled = false;
        let missingCanceled = false;
        const fakeSession = {
            attach: async (listener: import('../src/terminals/session').TerminalListener) => {
                attached = listener;
            },
            detach: () => {},
            write: () => {},
            resize: () => {},
        };
        const services = {
            terminals: { find: (id: string) => (id === 'trm_live' ? fakeSession : undefined) },
        } as unknown as import('../src/commands').Services;
        const handler = createWorkerTunnelHandler(services, workerStore, async () => new Response('ok'));

        const goneInput = new ReadableStream<Uint8Array>({
            cancel: () => {
                goneCanceled = true;
            },
        });
        const liveRes = await handler(
            {
                operation: 'terminal-stream',
                transport: 'websocket',
                method: 'GET',
                target: '/v1/terminals/trm_live/stream',
            },
            {
                headers: {},
                body: goneInput,
                signal: new AbortController().signal,
                membership,
                actor: { userId: 'u_1', owner: true, spaceIds: [] },
            }
        );
        expect(liveRes.status).toBe(200);
        await Bun.sleep(10);
        attached!.gone();
        await Bun.sleep(10);
        expect(goneCanceled).toBe(true);

        const missingInput = new ReadableStream<Uint8Array>({
            cancel: () => {
                missingCanceled = true;
            },
        });
        const missingRes = await handler(
            {
                operation: 'terminal-stream',
                transport: 'websocket',
                method: 'GET',
                target: '/v1/terminals/trm_missing/stream',
            },
            {
                headers: {},
                body: missingInput,
                signal: new AbortController().signal,
                membership,
                actor: { userId: 'u_1', owner: true, spaceIds: [] },
            }
        );
        expect(missingRes.status).toBe(404);
        await Bun.sleep(10);
        expect(missingCanceled).toBe(true);
    } finally {
        workerStore.close();
        rmSync(dir, { recursive: true, force: true });
    }
});

test('openFsWatchSocketTunnel cancels the watch if signal aborts while opening the watch', async () => {
    const { openDatabase } = await import('../src/db/connection');
    const { addProject } = await import('../src/domain/projects');
    const { Store } = await import('../src/store');
    const dir = mkdtempSync(join(tmpdir(), 'clowdy-watch-abort-'));
    const workerStore = new WorkerStore(dir);
    const db = openDatabase(join(dir, 'clowdy.db'));
    const store = new Store(db);
    try {
        workerStore.saveMembership({
            backendId: 'b_watch',
            url: 'http://127.0.0.1:1',
            machineId: 'm_1',
            token: 't_watch',
            ca: null,
        });
        const membership = workerStore.membership('b_watch')!;
        const { project } = addProject(store, { dataDir: dir } as import('../src/config').Config, {
            name: 'P',
            folders: [dir],
        });
        const folderId = project.folders[0]!.id;
        let watchCanceled = false;
        let releaseWatch!: () => void;
        const watchPending = new Promise<void>(resolve => {
            releaseWatch = resolve;
        });
        const services = {
            store,
            fs: {
                watch: async () => {
                    await watchPending;
                    return new ReadableStream<Uint8Array>({
                        cancel: () => {
                            watchCanceled = true;
                        },
                    });
                },
            },
        } as unknown as import('../src/commands').Services;
        const handler = createWorkerTunnelHandler(services, workerStore, async () => new Response('ok'));
        const abort = new AbortController();
        const responsePromise = handler(
            {
                operation: 'fs-watch-socket',
                transport: 'websocket',
                method: 'GET',
                target: `/v1/projects/${project.id}/fs/watch-socket?folderId=${folderId}`,
            },
            {
                headers: {},
                signal: abort.signal,
                membership,
                actor: { userId: 'u_1', owner: true, spaceIds: [] },
            }
        );
        abort.abort();
        releaseWatch();
        const res = await responsePromise;
        expect(res.status).toBe(499);
        expect(watchCanceled).toBe(true);

        // Aborted once it is open, the answer ends too, so nobody waits on it.
        const abortOpen = new AbortController();
        const open = await handler(
            {
                operation: 'fs-watch-socket',
                transport: 'websocket',
                method: 'GET',
                target: `/v1/projects/${project.id}/fs/watch-socket?folderId=${folderId}`,
            },
            {
                headers: {},
                signal: abortOpen.signal,
                membership,
                actor: { userId: 'u_1', owner: true, spaceIds: [] },
            }
        );
        const pending = open.body!.getReader().read();
        abortOpen.abort();
        expect((await pending).done).toBe(true);
    } finally {
        db.close();
        workerStore.close();
        rmSync(dir, { recursive: true, force: true });
    }
});
