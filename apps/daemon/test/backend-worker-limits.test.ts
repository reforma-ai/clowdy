import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { WorkerStore } from '../src/backend/worker/store';
import {
    BackendWorker,
    MAX_WORKER_GIT_IN_FLIGHT,
    MAX_WORKER_IN_FLIGHT,
    MAX_WORKER_MESSAGE_BYTES,
} from '../src/backend/worker/worker';

async function fixture(machineName?: string) {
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
        machineName,
        token: 'test',
        url: `http://127.0.0.1:${server.port}`,
        ca: null,
    });
    const releases: (() => void)[] = [];
    const gitReleases: (() => void)[] = [];
    const worker = new BackendWorker(store, {
        backoffMs: 60_000,
        ops: { 'machine.ping': () => new Promise(resolve => releases.push(() => resolve('done'))) },
        githubResolve: async () => () => new Promise<void>(resolve => gitReleases.push(resolve)),
    });
    worker.start();
    await wait(() => worker.connected('b'));
    return {
        store,
        messages,
        releases,
        gitReleases,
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
const git = (id: string) => ({
    type: 'github.git',
    id,
    backendId: 'b',
    machineId: 'm',
    spaceId: 's',
    chatId: 'c',
    folderId: 'f',
    actorUserId: 'u',
    repository: 'org/repo',
    operation: 'fetch',
    token: 'fixture-secret',
});
const reply = (f: { messages: Record<string, unknown>[] }, id: string) => f.messages.filter(m => m.id === id);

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

test('background Git cannot take the slots reserved for durable requests', async () => {
    const f = await fixture();
    try {
        for (let i = 0; i < MAX_WORKER_GIT_IN_FLIGHT; i++) f.send(git(`git-${i}`));
        await wait(() => f.gitReleases.length === MAX_WORKER_GIT_IN_FLIGHT);
        f.send(git('git-over'));
        await wait(() => reply(f, 'git-over').length > 0);
        expect(reply(f, 'git-over')).toEqual([{ type: 'github.git.result', id: 'git-over', ok: false }]);
        expect(f.gitReleases).toHaveLength(MAX_WORKER_GIT_IN_FLIGHT);

        // The remaining slots up to the shared ceiling still accept durable requests
        const reserved = MAX_WORKER_IN_FLIGHT - MAX_WORKER_GIT_IN_FLIGHT;
        for (let i = 0; i < reserved; i++) f.send(request(`req-${i}`));
        await wait(() => f.releases.length === reserved && reply(f, `req-${reserved - 1}`).length > 0);
        for (let i = 0; i < reserved; i++)
            expect(reply(f, `req-${i}`)).toEqual([{ type: 'ack', id: `req-${i}`, state: 'accepted' }]);

        // The total ceiling is unchanged, and a redelivered request is still answered from its receipt
        f.send(request('busy'));
        f.send(request('req-0'));
        await wait(() => reply(f, 'busy').length > 0 && reply(f, 'req-0').length > 1);
        expect(reply(f, 'busy')).toMatchObject([{ type: 'ack', state: 'rejected' }]);
        expect(reply(f, 'req-0')[1]).toEqual({ type: 'ack', id: 'req-0', state: 'accepted' });
        expect(f.releases).toHaveLength(reserved);

        // A finished transfer frees a Git slot; a finished request frees a request slot
        f.gitReleases[0]!();
        await wait(() => reply(f, 'git-0').length > 0);
        f.send(git('git-after'));
        await wait(() => f.gitReleases.length === MAX_WORKER_GIT_IN_FLIGHT + 1);
        f.releases[0]!();
        await wait(() => f.messages.some(m => m.type === 'result' && m.id === 'req-0'));
        f.send(request('req-after'));
        await wait(() => reply(f, 'req-after').length > 0);
        expect(reply(f, 'req-after')).toEqual([{ type: 'ack', id: 'req-after', state: 'accepted' }]);
        expect(JSON.stringify(f.messages)).not.toContain('fixture-secret');
    } finally {
        f.stop();
    }
});

test('durable requests at the ceiling still refuse Git transfers', async () => {
    const f = await fixture();
    try {
        for (let i = 0; i < MAX_WORKER_IN_FLIGHT; i++) f.send(request(String(i)));
        await wait(() => f.releases.length === MAX_WORKER_IN_FLIGHT);
        f.send(git('git-full'));
        await wait(() => reply(f, 'git-full').length > 0);
        expect(reply(f, 'git-full')).toEqual([{ type: 'github.git.result', id: 'git-full', ok: false }]);
        expect(f.gitReleases).toHaveLength(0);
    } finally {
        f.stop();
    }
});

test('the name of the device is the one Cloud tells, and none when Cloud tells none', async () => {
    const f = await fixture('Old name');
    const name = () => f.store.membership('b')!.machineName ?? null;
    try {
        // An older Cloud welcomed the worker without a name.
        expect(name()).toBeNull();
        f.send({ type: 'welcome', backendId: 'b', machineId: 'm', machineName: 'New name' });
        await wait(() => name() === 'New name');
    } finally {
        f.stop();
    }
});
