import { Database } from 'bun:sqlite';
import { afterAll, afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { workerStoreFor } from '../src/backend/client';
import { BackendMachines } from '../src/backend/machines';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { pairWithBackend } from '../src/backend/worker/pair';
import { validBackendUrl, WorkerStore } from '../src/backend/worker/store';
import { BackendWorker, machinePlatform } from '../src/backend/worker/worker';
import { confirmFixtureClient } from './backend-workspace-fixture';
import { cleanTempDirs, startHarness } from './helpers';

import type { BackendMachineRequest, BackendMachineView } from '@clowdy/protocol';
import type { WorkerOps } from '../src/backend/worker/ops';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});
afterAll(cleanTempDirs);
function directory(prefix: string): string {
    const path = mkdtempSync(join(tmpdir(), prefix));
    cleanup.push(() => rmSync(path, { recursive: true, force: true }));
    return path;
}
async function until<T>(read: () => T | Promise<T>, done: (value: T) => boolean, ms = 8000): Promise<T> {
    const deadline = Date.now() + ms;
    for (;;) {
        const value = await read();
        if (done(value)) return value;
        if (Date.now() > deadline) throw new Error(`Timed out; last value ${JSON.stringify(value)}`);
        await Bun.sleep(25);
    }
}
type Call = (
    token: string,
    method: string,
    path: string,
    body?: unknown
) => Promise<{
    status: number;
    body: any;
}>;
function caller(url: string, ca?: string): Call {
    return async (token, method, path, body) => {
        const response = await fetch(`${url}/v1/${path}`, {
            method,
            headers: {
                authorization: `Bearer ${token}`,
                'x-clowdy-backend-protocol': '1',
                'content-type': 'application/json',
            },
            body: body === undefined ? undefined : JSON.stringify(body),
            ...(ca && { tls: { ca } }),
        });
        return { status: response.status, body: await response.json().catch(() => null) };
    };
}
/** One in-process backend: Alice and Bob in one team, Eve in another, and a Space of the team. */
async function backend(
    options: {
        tls?: {
            cert: string;
            key: string;
        };
    } = {}
) {
    const dir = directory('clowdy-machines-backend-');
    const store = await BackendStore.openSqlite(dir);
    cleanup.push(async () => await store.close());
    const { admin, client: alice, user: aliceUser } = (await store.db.write(tx => store.bootstrap(tx)))!;
    const bob = await store.db.write(tx => store.createUser(tx, admin.principal, 'Bob'));
    const eve = await store.db.write(tx => store.createUser(tx, admin.principal, 'Eve'));
    const team = await store.db.write(tx => store.createTeam(tx, admin.principal, 'Engineering'));
    await store.db.write(tx => store.setMembership(tx, admin.principal, team.id, aliceUser.id, 'admin'));
    await store.db.write(tx => store.setMembership(tx, admin.principal, team.id, bob.user.id, 'member'));
    const evesTeam = await store.db.write(tx => store.createTeam(tx, admin.principal, 'Elsewhere'));
    await store.db.write(tx => store.setMembership(tx, admin.principal, evesTeam.id, eve.user.id, 'admin'));
    const space = await store.db.write(tx => store.createSpace(tx, alice.principal, team.id, 'Clowdy'));
    const evesSpace = await store.db.write(tx => store.createSpace(tx, eve.credential.principal, evesTeam.id, 'Eve'));
    let server = startBackend(store, { ...(options.tls && { tls: options.tls }) });
    const port = server.port;
    const url = `${options.tls ? 'https' : 'http'}://127.0.0.1:${port}`;
    const handle = {
        store,
        admin,
        url,
        call: caller(url, options.tls?.cert),
        alice: { token: alice.token, id: aliceUser.id },
        bob: { token: bob.credential.token, id: bob.user.id },
        eve: { token: eve.credential.token, id: eve.user.id },
        team,
        evesTeam,
        space,
        evesSpace,
        get server() {
            return server;
        },
        /** Stops the listener and starts it again on the same port and database, as a backend restart would. */
        stop: () => server.stop(true),
        start: () => {
            server = startBackend(store, { port, ...(options.tls && { tls: options.tls }) });
        },
    };
    cleanup.push(() => server.stop(true));
    return handle;
}
/** A worker with its own data folder; `ops` replaces the default operations. */
function worker(ops?: WorkerOps, dataDir = directory('clowdy-machines-worker-')) {
    const store = new WorkerStore(dataDir);
    const instance = new BackendWorker(store, { ops, rescanMs: 50, backoffMs: 50, maxBackoffMs: 200 });
    let stopped = false;
    cleanup.push(async () => {
        if (!stopped) instance.stop();
        try {
            await store.close();
        } catch {}
    });
    return {
        store,
        dataDir,
        instance,
        start: () => {
            stopped = false;
            instance.start();
        },
        stop: () => {
            stopped = true;
            instance.stop();
        },
    };
}
async function pair(
    b: Awaited<ReturnType<typeof backend>>,
    w: ReturnType<typeof worker>,
    owner = b.alice,
    ca?: string
) {
    const { body } = await b.call(owner.token, 'POST', 'pairings', {});
    return pairWithBackend(w.store, { url: b.url, code: body.code, name: 'Build box', ca });
}
const machineOf = async (b: Awaited<ReturnType<typeof backend>>, token: string, id: string) =>
    b.call(token, 'GET', `machines/${id}`) as Promise<{
        status: number;
        body: BackendMachineView;
    }>;
const settled = (b: Awaited<ReturnType<typeof backend>>, token: string, machineId: string, requestId: string) =>
    until(
        async () =>
            (await b.call(token, 'GET', `machines/${machineId}/requests/${requestId}`)).body as BackendMachineRequest,
        request => ['completed', 'failed', 'expired'].includes(request.state)
    );
/** An operation that waits until the test lets it finish, counting how many times it ran. */
function gate() {
    let runs = 0;
    let release!: () => void;
    let started!: () => void;
    const startedPromise = new Promise<void>(done => {
        started = done;
    });
    const released = new Promise<void>(done => {
        release = done;
    });
    const ops: WorkerOps = {
        'machine.ping': async () => {
            runs++;
            started();
            await released;
            return { runs };
        },
    };
    return { ops, release, started: startedPromise, runs: () => runs };
}
test('pairing gives a persistent machine identity that only its owner sees until it is shared', async () => {
    const b = await backend();
    const w = worker();
    const paired = await pair(b, w);
    expect(paired.backendId).toBe(b.store.backendId);
    expect(paired.machine).toMatchObject({ ownerUserId: b.alice.id, platform: machinePlatform(), name: 'Build box' });
    w.start();
    const machineId = paired.machine.id;
    const view = await until(
        async () => (await machineOf(b, b.alice.token, machineId)).body,
        machine => machine.online
    );
    expect(view).toMatchObject({
        teamId: null,
        restricted: false,
        capabilities: { ops: ['machine.ping'] },
        allowedUserIds: [],
        spaceIds: [],
    });
    expect(['linux', 'darwin', 'windows']).toContain(view.platform);
    // Personal: a teammate and an outsider can neither list, read nor use it, and get the same answer as for no machine.
    for (const other of [b.bob, b.eve]) {
        expect((await b.call(other.token, 'GET', 'machines')).body).toEqual([]);
        expect((await machineOf(b, other.token, machineId)).status).toBe(404);
        expect((await machineOf(b, other.token, 'no-such-machine')).status).toBe(404);
        expect(
            (
                await b.call(other.token, 'POST', `machines/${machineId}/requests`, {
                    requestId: 'r',
                    op: 'machine.ping',
                })
            ).status
        ).toBe(404);
    }
    // A worker credential is no client: it cannot list machines or make pairing codes.
    const workerToken = w.store.membership(b.store.backendId)!.token;
    expect((await b.call(workerToken, 'GET', 'machines')).status).toBe(403);
    expect((await b.call(workerToken, 'POST', 'pairings', {})).status).toBe(403);
    // A code works once, and only until it expires.
    const { body: code } = await b.call(b.alice.token, 'POST', 'pairings', {});
    const other = worker();
    await pairWithBackend(other.store, { url: b.url, code: code.code });
    await expect(pairWithBackend(worker().store, { url: b.url, code: code.code })).rejects.toThrow('not valid');
    const { body: stale } = await b.call(b.alice.token, 'POST', 'pairings', {});
    rawBackend(b.store).run('UPDATE pairings SET expiresAt=0');
    await expect(pairWithBackend(worker().store, { url: b.url, code: stale.code })).rejects.toThrow('not valid');
    // Re-pairing by the owner keeps the machine and rotates its credential.
    const again = await pair(b, w);
    expect(again.machine.id).toBe(machineId);
    expect((await b.call(workerToken, 'GET', 'identity')).status).toBe(401);
    await until(
        async () => (await machineOf(b, b.alice.token, machineId)).body,
        machine => machine.online
    );
    // Another user cannot take over a paired machine.
    await expect(pair(b, w, b.eve)).rejects.toThrow('another user');
});
test('team sharing, restriction and Space grants decide who may send which request', async () => {
    const b = await backend();
    const w = worker();
    const { machine } = await pair(b, w);
    w.start();
    await until(
        async () => (await machineOf(b, b.alice.token, machine.id)).body,
        view => view.online
    );
    // Only the owner shares, and only with a team the owner belongs to.
    expect((await b.call(b.bob.token, 'PATCH', `machines/${machine.id}`, { teamId: b.team.id })).status).toBe(404);
    expect((await b.call(b.alice.token, 'PATCH', `machines/${machine.id}`, { teamId: b.evesTeam.id })).status).toBe(
        403
    );
    expect((await b.call(b.alice.token, 'PATCH', `machines/${machine.id}`, { teamId: b.team.id })).status).toBe(200);
    const bobsView = await machineOf(b, b.bob.token, machine.id);
    expect(bobsView.status).toBe(200);
    // Owner-only details are left out for others.
    expect(bobsView.body.allowedUserIds).toBeUndefined();
    expect(bobsView.body.spaceIds).toBeUndefined();
    expect((await b.call(b.bob.token, 'PATCH', `machines/${machine.id}`, { name: 'Mine' })).status).toBe(403);
    expect((await machineOf(b, b.eve.token, machine.id)).status).toBe(404);
    const ping = await b.call(b.bob.token, 'POST', `machines/${machine.id}/requests`, {
        requestId: 'bob-1',
        op: 'machine.ping',
    });
    expect(ping.status).toBe(200);
    const done = await settled(b, b.bob.token, machine.id, 'bob-1');
    expect(done).toMatchObject({ state: 'completed', result: { pong: true, userId: b.bob.id } });
    // Requests are the requester's own.
    expect((await b.call(b.alice.token, 'GET', `machines/${machine.id}/requests/bob-1`)).status).toBe(404);
    // Only listed operations travel.
    expect(
        (await b.call(b.bob.token, 'POST', `machines/${machine.id}/requests`, { requestId: 'x', op: 'shell.exec' }))
            .status
    ).toBe(400);
    // A request in a Space needs the machine's grant for it; a Space outside the owner's teams is not disclosed.
    const inSpace = { requestId: 'space-1', op: 'machine.ping', spaceId: b.space.id, chatId: 'cht_1' };
    expect((await b.call(b.bob.token, 'POST', `machines/${machine.id}/requests`, inSpace)).status).toBe(403);
    expect(
        (
            await b.call(b.alice.token, 'POST', `machines/${machine.id}/spaces`, {
                spaceId: b.evesSpace.id,
                granted: true,
            })
        ).status
    ).toBe(404);
    expect(
        (await b.call(b.alice.token, 'POST', `machines/${machine.id}/spaces`, { spaceId: b.space.id, granted: true }))
            .status
    ).toBe(200);
    expect((await b.call(b.bob.token, 'POST', `machines/${machine.id}/requests`, inSpace)).status).toBe(200);
    expect(await settled(b, b.bob.token, machine.id, 'space-1')).toMatchObject({
        state: 'completed',
        spaceId: b.space.id,
        chatId: 'cht_1',
    });
    // Restricted to Alice: Bob loses the machine.
    expect(
        (await b.call(b.alice.token, 'PATCH', `machines/${machine.id}`, { allowedUserIds: [b.eve.id] })).status
    ).toBe(400);
    expect(
        (await b.call(b.alice.token, 'PATCH', `machines/${machine.id}`, { allowedUserIds: [b.alice.id] })).body
    ).toMatchObject({ restricted: true, allowedUserIds: [b.alice.id] });
    expect((await machineOf(b, b.bob.token, machine.id)).status).toBe(404);
    // Leaving the team ends the share for good.
    expect((await b.call(b.alice.token, 'PATCH', `machines/${machine.id}`, { allowedUserIds: null })).status).toBe(200);
    expect((await machineOf(b, b.bob.token, machine.id)).status).toBe(200);
    await b.store.db.write(tx => b.store.setMembership(tx, b.admin.principal, b.team.id, b.bob.id, null));
    expect((await machineOf(b, b.bob.token, machine.id)).status).toBe(404);
    // Unpairing stops the credential and the connection.
    const token = w.store.membership(b.store.backendId)!.token;
    expect((await b.call(b.alice.token, 'DELETE', `machines/${machine.id}`)).status).toBe(200);
    expect((await b.call(token, 'GET', 'identity')).status).toBe(401);
    expect((await b.call(b.alice.token, 'GET', 'machines')).body).toEqual([]);
    await until(
        () => w.instance.connected(b.store.backendId),
        connected => !connected
    );
});
test('one machine serves two backends with separate identities, and two workers stay apart', async () => {
    const one = await backend();
    const two = await backend();
    const laptop = worker();
    const server = worker();
    const onOne = await pair(one, laptop);
    const onTwo = await pair(two, laptop);
    const serverOnOne = await pair(one, server, one.bob);
    laptop.start();
    server.start();
    expect(onOne.machine.id).not.toBe(onTwo.machine.id);
    expect(
        laptop.store
            .memberships()
            .map(m => m.backendId)
            .sort()
    ).toEqual([one.store.backendId, two.store.backendId].sort());
    for (const [b, id, owner] of [
        [one, onOne.machine.id, one.alice],
        [two, onTwo.machine.id, two.alice],
        [one, serverOnOne.machine.id, one.bob],
    ] as const) {
        await until(
            async () => (await machineOf(b, owner.token, id)).body,
            view => view?.online === true
        );
        expect(
            (await b.call(owner.token, 'POST', `machines/${id}/requests`, { requestId: 'p', op: 'machine.ping' }))
                .status
        ).toBe(200);
        expect(await settled(b, owner.token, id, 'p')).toMatchObject({
            state: 'completed',
            result: { userId: owner.id },
        });
    }
    // Credentials and machine IDs of one backend mean nothing on the other.
    expect((await two.call(one.alice.token, 'GET', 'machines')).status).toBe(401);
    expect((await two.call(two.alice.token, 'GET', `machines/${onOne.machine.id}`)).status).toBe(404);
    // On the shared backend each owner sees only their own personal machine.
    expect(((await one.call(one.alice.token, 'GET', 'machines')).body as BackendMachineView[]).map(m => m.id)).toEqual([
        onOne.machine.id,
    ]);
    expect(((await one.call(one.bob.token, 'GET', 'machines')).body as BackendMachineView[]).map(m => m.id)).toEqual([
        serverOnOne.machine.id,
    ]);
    // Leaving one backend leaves the other connection alone.
    laptop.store.removeMembership(one.store.backendId);
    await until(
        async () => (await machineOf(one, one.alice.token, onOne.machine.id)).body.online,
        online => !online
    );
    expect((await machineOf(two, two.alice.token, onTwo.machine.id)).body.online).toBe(true);
});
test('requests are idempotent, survive lost acknowledgments, backend restarts and never run twice', async () => {
    const b = await backend();
    const g = gate();
    const w = worker(g.ops);
    const { machine } = await pair(b, w);
    w.start();
    await until(
        async () => (await machineOf(b, b.alice.token, machine.id)).body,
        view => view.online
    );
    const path = `machines/${machine.id}/requests`;
    const first = await b.call(b.alice.token, 'POST', path, { requestId: 'r1', op: 'machine.ping', payload: { n: 1 } });
    expect(first.status).toBe(200);
    // The same key with the same content is the same request; with other content it is refused.
    expect(
        (await b.call(b.alice.token, 'POST', path, { requestId: 'r1', op: 'machine.ping', payload: { n: 1 } })).body.id
    ).toBe('r1');
    expect(
        (await b.call(b.alice.token, 'POST', path, { requestId: 'r1', op: 'machine.ping', payload: { n: 2 } })).status
    ).toBe(409);
    await g.started;
    await until(
        async () => (await b.call(b.alice.token, 'GET', `${path}/r1`)).body.state,
        state => state === 'accepted'
    );
    // The acknowledgment is lost and the connection drops: the backend delivers again, the worker answers from its receipt.
    rawBackend(b.store).run("UPDATE machine_requests SET state='delivered' WHERE id='r1'");
    b.server.workers.sockets.get(machine.id)?.close();
    await until(
        async () => (await b.call(b.alice.token, 'GET', `${path}/r1`)).body.state,
        state => state === 'accepted'
    );
    // The backend goes away while the request runs; the result waits in the worker's outbox until it is back.
    await b.stop();
    g.release();
    await until(
        // The wire ID is the backend's sequence number: this is the first request it stored.
        () => w.store.receipt(b.store.backendId, '1')?.state,
        state => state === 'completed'
    );
    b.start();
    expect(await settled(b, b.alice.token, machine.id, 'r1')).toMatchObject({
        state: 'completed',
        result: { runs: 1 },
    });
    expect(g.runs()).toBe(1);
    expect(w.store.outbox(b.store.backendId)).toEqual([]);
});
test('re-pairing while a request runs preserves its result', async () => {
    const b = await backend();
    const g = gate();
    const w = worker(g.ops);
    const { machine } = await pair(b, w);
    w.start();
    await until(async () => (await machineOf(b, b.alice.token, machine.id)).body.online, Boolean);
    await b.call(b.alice.token, 'POST', `machines/${machine.id}/requests`, { requestId: 'rotate', op: 'machine.ping' });
    await g.started;
    await pair(b, w);
    await until(async () => (await machineOf(b, b.alice.token, machine.id)).body.online, Boolean);
    g.release();
    expect((await settled(b, b.alice.token, machine.id, 'rotate')).state).toBe('completed');
    expect(g.runs()).toBe(1);
});
test('a delivered request remains eligible after its deadline', async () => {
    const b = await backend();
    const w = worker();
    const { machine } = await pair(b, w);
    w.start();
    await until(async () => (await machineOf(b, b.alice.token, machine.id)).body.online, Boolean);
    w.stop();
    await until(
        async () => (await machineOf(b, b.alice.token, machine.id)).body.online,
        online => !online
    );
    const path = `machines/${machine.id}/requests`;
    await b.call(b.alice.token, 'POST', path, { requestId: 'delivered', op: 'machine.ping' });
    rawBackend(b.store).run("UPDATE machine_requests SET state='delivered', expiresAt=0 WHERE id='delivered'");
    w.start();
    expect((await settled(b, b.alice.token, machine.id, 'delivered')).state).toBe('completed');
});
test('a worker restart fails the request it was running, and stale or revoked requests never run', async () => {
    const b = await backend();
    const g = gate();
    const dataDir = directory('clowdy-machines-restart-');
    const w = worker(g.ops, dataDir);
    const { machine } = await pair(b, w);
    await b.call(b.alice.token, 'PATCH', `machines/${machine.id}`, { teamId: b.team.id });
    w.start();
    await until(
        async () => (await machineOf(b, b.alice.token, machine.id)).body,
        view => view.online
    );
    const path = `machines/${machine.id}/requests`;
    await b.call(b.alice.token, 'POST', path, { requestId: 'long', op: 'machine.ping' });
    await g.started;
    // The worker dies mid-run and comes back: the outcome is unknown, so the request fails and does not run again.
    w.stop();
    w.store.close();
    const restarted = worker(g.ops, dataDir);
    restarted.start();
    expect(await settled(b, b.alice.token, machine.id, 'long')).toMatchObject({
        state: 'failed',
        error: 'The worker restarted before the request finished',
    });
    expect(g.runs()).toBe(1);
    // Offline: a request that outlives its time expires, and one whose sender lost the machine fails; neither runs.
    restarted.stop();
    await until(
        async () => (await machineOf(b, b.alice.token, machine.id)).body.online,
        online => !online
    );
    await b.call(b.alice.token, 'POST', path, { requestId: 'short', op: 'machine.ping', ttlMs: 1000 });
    await b.call(b.bob.token, 'POST', path, { requestId: 'bobs', op: 'machine.ping' });
    await b.call(b.alice.token, 'PATCH', `machines/${machine.id}`, { teamId: null });
    await Bun.sleep(1100);
    expect((await b.call(b.alice.token, 'GET', `${path}/short`)).body.state).toBe('expired');
    g.release();
    const again = worker(g.ops, dataDir);
    again.start();
    await until(
        () =>
            b.store.db.read(tx =>
                tx.one<{ state: string }>('SELECT state FROM machine_requests WHERE id=$1', ['bobs'])
            ),
        row => row?.state === 'failed'
    );
    expect((await b.call(b.bob.token, 'GET', `${path}/bobs`)).status).toBe(404);
    expect(g.runs()).toBe(1);
});
test('the execution daemon connects to the backends its machine is paired with', async () => {
    const b = await backend();
    const harness = await startHarness();
    cleanup.push(() => harness.stop());
    const store = workerStoreFor(harness.config.dataDir);
    const { body } = await b.call(b.alice.token, 'POST', 'pairings', {});
    const { machine } = await pairWithBackend(store, { url: b.url, code: body.code });
    await until(
        async () => (await machineOf(b, b.alice.token, machine.id)).body,
        view => view.online,
        10000
    );
    await b.call(b.alice.token, 'POST', `machines/${machine.id}/requests`, { requestId: 'd', op: 'machine.ping' });
    expect(await settled(b, b.alice.token, machine.id, 'd')).toMatchObject({ state: 'completed' });
});
test('beyond loopback the backend requires TLS, and a worker pins a self-signed certificate', async () => {
    expect(validBackendUrl('http://127.0.0.1:4000')).toBe(true);
    expect(validBackendUrl('http://100.64.0.2:4000')).toBe(false);
    expect(validBackendUrl('https://mini.tailnet.ts.net:4000')).toBe(true);
    const store = await BackendStore.openSqlite(directory('clowdy-machines-tls-store-'));
    cleanup.push(async () => await store.close());
    expect(() => startBackend(store, { hostname: '100.64.0.2' })).toThrow('TLS');
    const dir = directory('clowdy-machines-tls-');
    const openssl = Bun.spawnSync([
        'openssl',
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=127.0.0.1',
        '-addext',
        'subjectAltName=IP:127.0.0.1',
        '-keyout',
        join(dir, 'key.pem'),
        '-out',
        join(dir, 'cert.pem'),
    ]);
    if (openssl.exitCode !== 0) throw new Error(`openssl failed: ${openssl.stderr}`);
    const tls = { cert: readFileSync(join(dir, 'cert.pem'), 'utf8'), key: readFileSync(join(dir, 'key.pem'), 'utf8') };
    const b = await backend({ tls });
    const w = worker();
    // Without the pinned certificate the worker does not trust the backend.
    const { body } = await b.call(b.alice.token, 'POST', 'pairings', {});
    await expect(pairWithBackend(w.store, { url: b.url, code: body.code })).rejects.toThrow();
    const { machine } = await pairWithBackend(w.store, { url: b.url, code: body.code, ca: tls.cert });
    w.start();
    await until(
        async () => (await machineOf(b, b.alice.token, machine.id)).body,
        view => view.online
    );
    await b.call(b.alice.token, 'POST', `machines/${machine.id}/requests`, { requestId: 't', op: 'machine.ping' });
    expect(await settled(b, b.alice.token, machine.id, 't')).toMatchObject({ state: 'completed' });
});
test('real processes: two backends, two workers, restarts of each, and access isolation', async () => {
    const main = resolve(import.meta.dir, '../src/backend/main.ts');
    const admin = resolve(import.meta.dir, '../src/backend/admin.ts');
    const workerMain = resolve(import.meta.dir, '../src/backend/worker/main.ts');
    const workerCli = resolve(import.meta.dir, '../src/backend/worker/cli.ts');
    const children: Bun.Subprocess[] = [];
    cleanup.push(async () => {
        for (const child of children) child.kill();
        await Promise.all(children.map(child => child.exited));
    });
    async function launch(entry: string, env: Record<string, string>) {
        const child = Bun.spawn([process.execPath, entry], {
            env: { ...process.env, ...env },
            stdout: 'pipe',
            stderr: 'pipe',
        });
        children.push(child);
        const reader = child.stdout.getReader();
        const { value } = await reader.read();
        reader.releaseLock();
        return { child, info: JSON.parse(new TextDecoder().decode(value).trim()) };
    }
    async function runText(entry: string, env: Record<string, string>, ...args: string[]) {
        const child = Bun.spawn([process.execPath, entry, ...args], {
            env: { ...process.env, ...env },
            stdout: 'pipe',
            stderr: 'pipe',
        });
        const [stdout, stderr, code] = await Promise.all([
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
            child.exited,
        ]);
        if (code !== 0) throw new Error(`${args[0]} failed: ${stderr}`);
        return stdout.trim();
    }
    async function run(entry: string, env: Record<string, string>, ...args: string[]) {
        const stdout = await runText(entry, env, ...args);
        return stdout ? JSON.parse(stdout) : null;
    }
    async function startBackendProcess(dir: string, port = '0') {
        const launched = await launch(main, { CLOWDY_BACKEND_DATA_DIR: dir, CLOWDY_BACKEND_PORT: port });
        return { ...launched, call: caller(launched.info.url) };
    }
    const dirOne = directory('clowdy-proc-backend-1-');
    const dirTwo = directory('clowdy-proc-backend-2-');
    let one = await startBackendProcess(dirOne);
    const two = await startBackendProcess(dirTwo);
    const aliceOne = JSON.parse(readFileSync(join(dirOne, 'local-credentials.json'), 'utf8')).client;
    const aliceTwo = JSON.parse(readFileSync(join(dirTwo, 'local-credentials.json'), 'utf8')).client;
    const bob = await run(admin, { CLOWDY_BACKEND_DATA_DIR: dirOne }, 'user-create', 'Bob');
    const laptopDir = directory('clowdy-proc-worker-1-');
    const serverDir = directory('clowdy-proc-worker-2-');
    const pairing = async (call: (typeof one)['call'], token: string) =>
        (await call(token, 'POST', 'pairings', {})).body.code;
    // The laptop pairs with both backends; the server pairs with the first, for Bob. Pairing runs in the worker's own CLI.
    const laptopOne = await run(
        workerCli,
        { CLOWDY_DATA_DIR: laptopDir },
        'pair',
        '--json',
        one.info.url,
        await pairing(one.call, aliceOne.token),
        'Laptop'
    );
    const laptopTwo = await run(
        workerCli,
        { CLOWDY_DATA_DIR: laptopDir },
        'pair',
        '--json',
        two.info.url,
        await pairing(two.call, aliceTwo.token),
        'Laptop'
    );
    const serverOne = await run(
        workerCli,
        { CLOWDY_DATA_DIR: serverDir },
        'pair',
        '--json',
        one.info.url,
        await pairing(one.call, bob.credential.token),
        'Server'
    );
    const memberships = await run(workerCli, { CLOWDY_DATA_DIR: laptopDir }, 'memberships', '--json');
    expect(memberships).toHaveLength(2);
    expect(JSON.stringify(memberships)).not.toContain(aliceOne.token);
    const workerEnv = (dir: string) => ({
        CLOWDY_DATA_DIR: dir,
        CLOWDY_WORKER_RESCAN_MS: '100',
        CLOWDY_WORKER_MAX_BACKOFF_MS: '300',
    });
    let laptop = await launch(workerMain, workerEnv(laptopDir));
    // The same data folder cannot be served twice.
    const duplicate = Bun.spawn([process.execPath, workerMain], {
        env: { ...process.env, ...workerEnv(laptopDir) },
        stdout: 'pipe',
        stderr: 'pipe',
    });
    expect(await duplicate.exited).not.toBe(0);
    await launch(workerMain, workerEnv(serverDir));
    const ping = async (call: (typeof one)['call'], token: string, machineId: string, requestId: string) => {
        await until(
            async () => (await call(token, 'GET', `machines/${machineId}`)).body?.online,
            online => online === true
        );
        expect(
            (await call(token, 'POST', `machines/${machineId}/requests`, { requestId, op: 'machine.ping' })).status
        ).toBe(200);
        return until(
            async () =>
                (await call(token, 'GET', `machines/${machineId}/requests/${requestId}`)).body as BackendMachineRequest,
            request => request.state === 'completed' || request.state === 'failed'
        );
    };
    expect(await ping(one.call, aliceOne.token, laptopOne.machine.id, 'a1')).toMatchObject({ state: 'completed' });
    expect(await ping(two.call, aliceTwo.token, laptopTwo.machine.id, 'a2')).toMatchObject({ state: 'completed' });
    expect(await ping(one.call, bob.credential.token, serverOne.machine.id, 'b1')).toMatchObject({
        state: 'completed',
    });
    // Bob cannot see Alice's personal laptop, and Alice cannot see Bob's server.
    expect((await one.call(bob.credential.token, 'GET', `machines/${laptopOne.machine.id}`)).status).toBe(404);
    expect((await one.call(aliceOne.token, 'GET', 'machines')).body.map((m: BackendMachineView) => m.id)).toEqual([
        laptopOne.machine.id,
    ]);
    expect((await two.call(aliceOne.token, 'GET', 'machines')).status).toBe(401);
    // Backend one restarts on its port: both workers come back, acknowledged results stay.
    one.child.kill();
    await one.child.exited;
    one = await startBackendProcess(dirOne, String(new URL(one.info.url).port));
    expect((await one.call(aliceOne.token, 'GET', `machines/${laptopOne.machine.id}/requests/a1`)).body.state).toBe(
        'completed'
    );
    expect(await ping(one.call, aliceOne.token, laptopOne.machine.id, 'a3')).toMatchObject({ state: 'completed' });
    expect(await ping(one.call, bob.credential.token, serverOne.machine.id, 'b2')).toMatchObject({
        state: 'completed',
    });
    // The laptop worker restarts: same machine on both backends; a request sent while it was down is delivered once.
    laptop.child.kill();
    await laptop.child.exited;
    await until(
        async () => (await one.call(aliceOne.token, 'GET', `machines/${laptopOne.machine.id}`)).body.online,
        online => online === false
    );
    expect(
        (
            await one.call(aliceOne.token, 'POST', `machines/${laptopOne.machine.id}/requests`, {
                requestId: 'queued',
                op: 'machine.ping',
            })
        ).body.state
    ).toBe('pending');
    laptop = await launch(workerMain, workerEnv(laptopDir));
    expect(
        await until(
            async () =>
                (await one.call(aliceOne.token, 'GET', `machines/${laptopOne.machine.id}/requests/queued`)).body.state,
            state => state === 'completed'
        )
    ).toBe('completed');
    expect(await ping(two.call, aliceTwo.token, laptopTwo.machine.id, 'a4')).toMatchObject({ state: 'completed' });
    const receipts = new WorkerStore(laptopDir);
    try {
        expect(
            (
                receipts.db.query('SELECT COUNT(*) AS n FROM receipts').get() as {
                    n: number;
                }
            ).n
        ).toBe(5);
    } finally {
        receipts.close();
    }
    const humanDir = directory('clowdy-proc-human-');
    expect(await runText(workerCli, { CLOWDY_DATA_DIR: humanDir }, 'memberships')).toBe('Not paired with any backend');
    expect(
        await runText(
            workerCli,
            { CLOWDY_DATA_DIR: humanDir },
            'pair',
            one.info.url,
            await pairing(one.call, aliceOne.token),
            'HumanBox'
        )
    ).toBe(`Paired HumanBox with ${one.info.url}`);
    expect(await runText(workerCli, { CLOWDY_DATA_DIR: humanDir }, 'memberships')).toContain(one.info.url);
}, 60000);
test('pairing after removal keeps identity within an account and separates different accounts', async () => {
    const b = await backend();
    const w = worker();
    const first = await pair(b, w);
    expect((await b.call(b.alice.token, 'DELETE', `machines/${first.machine.id}`)).status).toBe(200);
    const same = await pair(b, w);
    expect(same.machine.id).toBe(first.machine.id);
    expect((await b.call(b.alice.token, 'DELETE', `machines/${same.machine.id}`)).status).toBe(200);
    const next = await pair(b, w, b.bob);
    expect(next.machine.id).not.toBe(first.machine.id);
    expect((await machineOf(b, b.bob.token, first.machine.id)).status).toBe(404);
    expect((await machineOf(b, b.alice.token, next.machine.id)).status).toBe(404);
    expect(rawBackend(b.store).query('SELECT ownerUserId FROM machines WHERE id=?').get(first.machine.id)).toEqual({
        ownerUserId: first.machine.ownerUserId,
    });
});
test('opportunistic cleanup removes expired pairings and old settled requests while preserving active records', async () => {
    const b = await backend();
    const { store } = b;
    const principal = (await store.db.read(tx => store.authenticate(tx, b.alice.token)))!;
    const old = Date.now() - 8 * 24 * 60 * 60 * 1000;
    rawBackend(store).run('INSERT INTO pairings VALUES (?,?,?)', ['expired', b.alice.id, old]);
    rawBackend(store).run('INSERT INTO pairings VALUES (?,?,?)', ['active', b.alice.id, Date.now() + 60000]);
    rawBackend(store).run(
        `INSERT INTO machines (id,machineKey,name,ownerUserId,platform,arch,createdAt) VALUES ('retention','key','Test',?,'linux','arm64',?)`,
        [b.alice.id, old]
    );
    for (const [id, state, updated] of [
        ['old', 'completed', old],
        ['history', 'completed', old],
        ['pending', 'pending', old],
        ['accepted', 'accepted', old],
        ['delivered', 'delivered', old],
        ['recent', 'failed', Date.now()],
    ] as const) {
        rawBackend(store).run(
            `INSERT INTO machine_requests (id,machineId,requesterUserId,op,payload,state,createdAt,updatedAt,expiresAt) VALUES (?,'retention',?,'machine.ping','null',?,?,?,?)`,
            [id, b.alice.id, state, old, updated, Date.now() + 60000]
        );
    }
    await store.db.write(tx => new BackendMachines(store).createPairing(tx, principal));
    expect(rawBackend(store).query("SELECT hash FROM pairings WHERE hash IN ('expired','active')").all()).toEqual([
        { hash: 'active' },
    ]);
    expect(rawBackend(store).query('SELECT id FROM machine_requests ORDER BY id').all()).toEqual([
        { id: 'accepted' },
        { id: 'delivered' },
        { id: 'pending' },
        { id: 'recent' },
    ]);
});
test('exposes spaceIds filtered by user access when workspace access is granted to a member', async () => {
    const b = await backend();
    const w = worker();
    const { machine } = await pair(b, w);
    w.start();
    await until(
        async () => (await machineOf(b, b.alice.token, machine.id)).body,
        view => view.online
    );
    expect((await b.call(b.alice.token, 'PATCH', `machines/${machine.id}`, { teamId: b.team.id })).status).toBe(200);
    const alicePrincipal = (await b.store.db.read(tx => b.store.authenticate(tx, b.alice.token)))!;
    await b.store.db.write(tx =>
        b.store.setMembership(tx, b.admin.principal, b.team.id, b.alice.id, { role: 'admin', spaceAccess: 'all' })
    );
    const secondSpace = await b.store.db.write(tx =>
        b.store.createSpace(tx, alicePrincipal, b.team.id, 'Restricted space')
    );
    await b.store.db.write(tx =>
        b.store.setMembership(tx, b.admin.principal, b.team.id, b.bob.id, {
            role: 'member',
            spaceAccess: 'selected',
            spaceIds: [b.space.id],
        })
    );
    expect(
        (await b.call(b.alice.token, 'POST', `machines/${machine.id}/spaces`, { spaceId: b.space.id, granted: true }))
            .status
    ).toBe(200);
    expect(
        (
            await b.call(b.alice.token, 'POST', `machines/${machine.id}/spaces`, {
                spaceId: secondSpace.id,
                granted: true,
            })
        ).status
    ).toBe(200);
    // Without workspace grant, Bob still sees no spaceIds.
    expect((await machineOf(b, b.bob.token, machine.id)).body.spaceIds).toBeUndefined();
    await confirmFixtureClient({ store: b.store, machines: new BackendMachines(b.store) }, b.bob.token);
    await b.call(b.alice.token, 'PATCH', `machines/${machine.id}`, { controllerRequired: true });
    // Once workspace access is granted, Bob sees only granted spaces he can use.
    await b.store.db.write(tx =>
        new BackendMachines(b.store).grantWorkspace(tx, alicePrincipal, machine.id, b.bob.id, {
            confirmation: 'machine-workspace-os-account-v1',
        })
    );
    expect((await machineOf(b, b.bob.token, machine.id)).body.spaceIds).toEqual([b.space.id]);
});

test('worker hello reports optional Linux distro in capabilities and backend sanitizes it', async () => {
    const b = await backend();
    const dataDir = directory('clowdy-machines-distro-worker-');
    const store = new WorkerStore(dataDir);
    const instance = new BackendWorker(store, { distro: 'Ubuntu', rescanMs: 50, backoffMs: 50, maxBackoffMs: 200 });
    cleanup.push(async () => {
        instance.stop();
        try {
            await store.close();
        } catch {}
    });
    const { body } = await b.call(b.alice.token, 'POST', 'pairings', {});
    const { machine } = await pairWithBackend(store, { url: b.url, code: body.code, name: 'Ubuntu box' });
    instance.start();

    const view = await until(
        async () => (await machineOf(b, b.alice.token, machine.id)).body,
        candidate => candidate.online
    );
    expect(view.capabilities).toMatchObject({ ops: ['machine.ping'], distro: 'ubuntu' });

    // Invalid distro values in a raw hello message are dropped rather than stored.
    await b.store.db.write(tx =>
        new BackendMachines(b.store).hello(tx, machine.id, {
            type: 'hello',
            platform: 'linux',
            arch: 'x64',
            capabilities: { version: '1.0.0', ops: ['machine.ping'], distro: 'bad distro;rm -rf /' },
        })
    );
    const sanitized = (await machineOf(b, b.alice.token, machine.id)).body;
    expect(sanitized.capabilities?.distro).toBeUndefined();
});

/** Separate connection for legacy fixture writes and retention/history internals. */
function rawBackend(store: BackendStore): Database {
    const db = new Database(join(store.directory, 'backend.sqlite'));
    cleanup.push(() => db.close());
    return db;
}

test('POST /v1/backend-worker/pair forwards remoteAccess to enable controllerRequired on the paired machine', async () => {
    const b = await backend();
    const h = await startHarness();
    cleanup.push(() => h.stop());
    const { body } = await b.call(b.alice.token, 'POST', 'pairings', {});
    const response = await h.fetch('/v1/backend-worker/pair', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: b.url, code: body.code, name: 'SSH Box', remoteAccess: true }),
    });
    expect(response.status).toBe(200);
    const { machine } = (await response.json()) as { machine: { id: string } };
    expect((await machineOf(b, b.alice.token, machine.id)).body).toMatchObject({
        id: machine.id,
        controllerRequired: true,
    });
});
