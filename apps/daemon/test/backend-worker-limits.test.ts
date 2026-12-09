import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { WorkerStore } from '../src/backend/worker/store';
import { BackendWorker, MAX_WORKER_IN_FLIGHT, MAX_WORKER_MESSAGE_BYTES } from '../src/backend/worker/worker';

async function fixture() {
    const messages: Record<string, unknown>[] = [];
    let peer: { send(data: string): unknown };
    let closed = false;
    const server = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        fetch(request, server) {
            return server.upgrade(request) ? undefined : new Response(null, { status: 400 });
        },
        websocket: {
            open(ws) {
                peer = ws;
                ws.send(JSON.stringify({ type: 'welcome', backendId: 'b', machineId: 'm' }));
            },
            message(_ws, data) {
                messages.push(JSON.parse(String(data)));
            },
            close() {
                closed = true;
            },
        },
    });
    const dir = mkdtempSync(join(tmpdir(), 'worker-limits-'));
    const store = new WorkerStore(dir);
    store.saveMembership({
        backendId: 'b',
        machineId: 'm',
        token: 'test',
        url: `http://127.0.0.1:${server.port}`,
        ca: null,
    });
    const releases: (() => void)[] = [];
    const worker = new BackendWorker(store, {
        backoffMs: 60_000,
        ops: { 'machine.ping': () => new Promise(resolve => releases.push(() => resolve('done'))) },
    });
    worker.start();
    await wait(() => worker.connected('b'));
    return {
        messages,
        releases,
        closed: () => closed,
        send: (value: unknown) => peer.send(JSON.stringify(value)),
        stop() {
            worker.stop();
            server.stop(true);
            store.close();
            rmSync(dir, { recursive: true, force: true });
        },
    };
}
async function wait(predicate: () => boolean) {
    for (let i = 0; i < 500; i++) {
        if (predicate()) return;
        await Bun.sleep(10);
    }
    throw new Error('Timed out');
}
const request = (id: string) => ({
    type: 'request',
    id,
    op: 'machine.ping',
    payload: null,
    actor: { userId: 'u', owner: true },
    scope: { backendId: 'b', machineId: 'm' },
    expiresAt: Date.now() + 60_000,
});

test('oversized worker message closes without dispatch', async () => {
    const f = await fixture();
    try {
        f.send({ ...request('large'), payload: 'x'.repeat(MAX_WORKER_MESSAGE_BYTES) });
        await wait(f.closed);
        expect(f.releases).toHaveLength(0);
        expect(f.messages.some(m => m.type === 'ack')).toBe(false);
    } finally {
        f.stop();
    }
});

test('worker refuses malformed envelopes before dispatch', async () => {
    const f = await fixture();
    try {
        f.send({ ...request('invalid'), actor: null });
        await wait(f.closed);
        expect(f.releases).toHaveLength(0);
    } finally {
        f.stop();
    }
});

test('worker ceiling rejects busy requests and recovers after completion', async () => {
    const f = await fixture();
    try {
        for (let i = 0; i < MAX_WORKER_IN_FLIGHT; i++) f.send(request(String(i)));
        await wait(() => f.releases.length === MAX_WORKER_IN_FLIGHT);
        f.send(request('busy'));
        await wait(() => f.messages.some(m => m.id === 'busy'));
        expect(f.messages.find(m => m.id === 'busy')).toMatchObject({ type: 'ack', state: 'rejected' });
        f.releases[0]!();
        await wait(() => f.messages.some(m => m.type === 'result'));
        f.send(request('recovered'));
        await wait(() => f.messages.some(m => m.id === 'recovered'));
        expect(f.messages.find(m => m.id === 'recovered')).toMatchObject({ type: 'ack', state: 'accepted' });
    } finally {
        f.stop();
    }
});
