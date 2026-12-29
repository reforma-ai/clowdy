import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PREFERENCE_LIMITS } from '@clowdy/protocol';

import { BackendMachines } from '../src/backend/machines';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});

async function backend() {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-preferences-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const store = await BackendStore.openSqlite(directory);
    cleanup.push(() => store.close());
    const { admin, client, user } = (await store.db.write(tx => store.bootstrap(tx)))!;
    const bob = await store.db.write(tx => store.createUser(tx, admin.principal, 'Bob'));
    const machines = new BackendMachines(store);
    const { code } = await store.db.write(tx => machines.createPairing(tx, admin.principal, user.id));
    const machine = await store.db.write(tx =>
        machines.pair(tx, { code, machineKey: crypto.randomUUID(), name: 'Box', platform: 'linux', arch: 'x64' })
    );
    const server = startBackend(store);
    cleanup.push(() => server.stop(true));
    const as = (token: string) => async (change?: unknown) => {
        const response = await fetch(`http://127.0.0.1:${server.port}/v1/preferences`, {
            method: change === undefined ? 'GET' : 'PATCH',
            headers: {
                authorization: `Bearer ${token}`,
                'x-clowdy-backend-protocol': '1',
                'content-type': 'application/json',
            },
            ...(change !== undefined && { body: JSON.stringify(change) }),
        });
        return { status: response.status, body: await response.json() };
    };
    return { ada: as(client.token), bob: as(bob.credential.token), machine: as(machine.credential.token) };
}

test('each person keeps their own preferences, changed one by one', async () => {
    const { ada, bob } = await backend();
    expect((await ada()).body).toEqual({ values: {}, revision: 0 });

    await ada({ values: { theme: 'dark', 'side-panel-order': ['info', 'files'] } });
    // Another device that only knows of the theme leaves the order alone.
    expect((await ada({ values: { theme: 'light' } })).body).toEqual({
        values: { theme: 'light', 'side-panel-order': ['info', 'files'] },
        revision: 2,
    });
    expect((await ada({ values: { theme: 'light' } })).body.revision).toBe(2);
    expect((await bob()).body).toEqual({ values: {}, revision: 0 });
});

test('a device that offers its choices fills only what is missing, null included', async () => {
    const { ada } = await backend();
    await ada({ values: { theme: 'dark', 'new-chat-engine': null } });
    const offered = await ada({
        values: { theme: 'light', 'new-chat-engine': 'codex', recaps: false },
        onlyIfUnset: true,
    });
    expect(offered.body.values).toEqual({ theme: 'dark', 'new-chat-engine': null, recaps: false });
});

test('a machine has no access, and a bad or oversized change is refused whole', async () => {
    const { ada, machine } = await backend();
    expect((await machine()).status).toBe(403);
    expect((await machine({ values: { theme: 'dark' } })).status).toBe(403);
    expect((await ada({ values: { 'No Name': 1 } })).status).toBe(400);
    expect((await ada({ values: { __proto__x: 1 } })).status).toBe(400);
    expect((await ada({ theme: 'dark' })).status).toBe(400);
    expect((await ada({ values: { big: 'x'.repeat(PREFERENCE_LIMITS.bytes) } })).status).toBe(400);
    const many = Object.fromEntries(Array.from({ length: PREFERENCE_LIMITS.names + 1 }, (_, i) => [`p${i}`, i]));
    expect((await ada({ values: many })).status).toBe(400);
    expect((await ada()).body).toEqual({ values: {}, revision: 0 });
});
