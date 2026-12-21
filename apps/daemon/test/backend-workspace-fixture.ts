import { expect, setSystemTime } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BackendClientTrust } from '../src/backend/clientTrust';
import { BackendMachines } from '../src/backend/machines';
import { type BackendServeOptions, startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { WorkerStore } from '../src/backend/worker/store';
import { startHarness } from './helpers';

import type { DaemonOptions } from '../src/daemon';

/** What a test opened, closed by `closeFixtures`. Each importing test file registers its own hooks (`afterEach`). */
export const cleanup: (() => unknown)[] = [];
export async function closeFixtures(): Promise<void> {
    setSystemTime();
    for (const close of cleanup.splice(0).reverse()) await close();
}

/** A disposable backend and a disposable native daemon enrolled in it as a machine. */
export async function fixture(daemon: DaemonOptions = {}, backend: BackendServeOptions = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'workspace-tunnel-'));
    const store = await BackendStore.openSqlite(dir);
    const { admin, client, user, team } = (await store.db.write(tx => store.bootstrap(tx)))!;
    const space = await store.db.write(tx => store.createSpace(tx, client.principal, team.id, 'Main'));
    const server = startBackend(store, backend);
    const url = `http://127.0.0.1:${server.port}`;
    const h = await startHarness({}, daemon);
    cleanup.push(
        () => rmSync(dir, { recursive: true, force: true }),
        () => store.close(),
        () => server.stop(true),
        () => h.stop()
    );
    const machines = new BackendMachines(store);
    const code = (await store.db.write(tx => machines.createPairing(tx, client.principal))).code;
    const paired = await h.fetch('/v1/backend-worker/pair', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url, code, name: 'Workspace' }),
    });
    expect(paired.status).toBe(200);
    const { machine } = (await paired.json()) as { machine: { id: string } };
    await store.db.write(async tx => {
        await machines.update(tx, client.principal, machine.id, { controllerRequired: true }, false);
        const trust = new BackendClientTrust(store);
        const credentialId = await store.credentialId(tx, client.token);
        const request = await trust.request(tx, user.id, credentialId, { name: 'Fixture client' });
        const workerStore = new WorkerStore(h.config.dataDir);
        const worker = workerStore.membership(store.backendId)!;
        workerStore.close();
        const code = await trust.physicalCode(tx, worker.token, request.id);
        expect(await trust.confirm(tx, user.id, credentialId, request.id, code.code)).toBe(true);
    });
    const call = (token: string, path: string, method = 'GET', init: RequestInit = {}) =>
        fetch(`${url}${path}`, {
            ...init,
            method,
            headers: {
                authorization: `Bearer ${token}`,
                'x-clowdy-backend-protocol': '1',
                ...(init.headers as Record<string, string>),
            },
        });
    const remote = (token: string, target: string, method = 'GET', init: RequestInit = {}) =>
        call(token, `/v1/machines/${machine.id}/daemon/v1/${target}`, method, init);
    const waitReady = async (token = client.token) => {
        for (let i = 0; i < 150; i++) {
            const response = await remote(token, 'health');
            if (response.ok) return;
            await Bun.sleep(20);
        }
        throw new Error('Workspace worker did not connect');
    };
    await waitReady();
    return {
        store,
        networkPort: server.network?.port,
        machines,
        machine,
        client,
        admin,
        user,
        team,
        space,
        backendId: store.backendId,
        h,
        url,
        call,
        remote,
        waitReady,
    };
}

/** Confirms a sharing member against a separately enrolled host of that member's account. */
export async function confirmFixtureClient(
    f: Pick<Awaited<ReturnType<typeof fixture>>, 'store' | 'machines'>,
    token: string
) {
    await f.store.db.write(async tx => {
        const actor = await f.store.authenticate(tx, token);
        if (actor.kind !== 'client') throw new Error('Expected account client');
        const trust = new BackendClientTrust(f.store);
        const pairing = await f.machines.createPairing(tx, actor);
        const host = await f.machines.pair(tx, {
            code: pairing.code,
            machineKey: crypto.randomUUID(),
            name: 'Member host',
            platform: 'linux',
            arch: 'x64',
        });
        const id = await f.store.credentialId(tx, token);
        const request = await trust.request(tx, actor.userId, id);
        const code = await trust.physicalCode(tx, host.credential.token, request.id);
        expect(await trust.confirm(tx, actor.userId, id, request.id, code.code)).toBe(true);
    });
}

/** Reads Server-Sent Events frames as they arrive. */
export function frames(body: ReadableStream<Uint8Array>) {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const seen: string[] = [];
    let ended = false;
    let failed = false;
    const reading = (async () => {
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                text += decoder.decode(value, { stream: true });
                let at = text.indexOf('\n\n');
                while (at >= 0) {
                    seen.push(text.slice(0, at));
                    text = text.slice(at + 2);
                    at = text.indexOf('\n\n');
                }
            }
            ended = true;
        } catch {
            failed = true;
        }
    })();
    return {
        seen,
        get closed() {
            return ended || failed;
        },
        async until(match: (frame: string) => boolean, ms = 5000): Promise<string> {
            const start = Date.now();
            for (;;) {
                const found = seen.find(match);
                if (found) return found;
                if (ended || failed || Date.now() - start > ms) throw new Error('No matching frame');
                await Bun.sleep(10);
            }
        },
        async closedWithin(ms: number): Promise<boolean> {
            await Promise.race([reading, Bun.sleep(ms)]);
            return ended || failed;
        },
        cancel: () => reader.cancel().catch(() => {}),
    };
}
export const idOf = (frame: string) => Number(/^id: (\d+)$/m.exec(frame)?.[1]);
export const isEvent = (frame: string) => /^event: clowdy$/m.test(frame);
