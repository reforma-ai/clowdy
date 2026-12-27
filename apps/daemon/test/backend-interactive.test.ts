import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { interactiveClient } from './backend-interactive-helper';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});
async function fixture() {
    const dir = mkdtempSync(join(tmpdir(), 'backend-interactive-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = await BackendStore.openSqlite(dir);
    cleanup.push(() => store.close());
    const bootstrap = (await store.db.write(tx => store.bootstrap(tx)))!;
    const server = startBackend(store);
    cleanup.push(() => server.stop(true));
    const client = await interactiveClient(`http://127.0.0.1:${server.port}`, bootstrap.client.token);
    cleanup.push(() => client.socket.close());
    return { store, bootstrap, client };
}

test('client socket uses domain validation and refuses worker and privileged routes', async () => {
    const { client, bootstrap } = await fixture();
    expect(await client.request('GET', '/v1/identity')).toMatchObject({
        type: 'response',
        status: 200,
        body: { principal: bootstrap.client.principal },
    });
    expect(await client.request('POST', '/v1/worker/connect')).toMatchObject({
        type: 'error',
        code: 'unsupported_route',
        outcome: 'not_started',
    });
    expect(await client.request('POST', '/v1/users', { name: 'Forbidden' })).toMatchObject({
        type: 'response',
        status: 403,
    });
    expect(await client.request('GET', '/v1/spaces/unknown/tasks')).toMatchObject({ type: 'response', status: 404 });
});

test('an established socket rechecks credential revocation before the next request', async () => {
    const { store, bootstrap, client } = await fixture();
    await store.db.write(tx => store.resetCredential(tx, bootstrap.admin.principal, bootstrap.user.id));
    expect(await client.request('GET', '/v1/identity')).toMatchObject({
        type: 'error',
        code: 'revoked',
        outcome: 'not_started',
    });
});

// Break: let one account hold every socket, or never give a closed one back.
test('one account holds a bounded number of sockets and others still connect', async () => {
    const { store, bootstrap, client } = await fixture();
    const url = client.socket.url.replace(/^ws/, 'http').replace('/v1/interactive', '');
    const opened = await Promise.all(Array.from({ length: 31 }, () => interactiveClient(url, bootstrap.client.token)));
    cleanup.push(() => {
        for (const item of opened) item.socket.close();
    });
    await expect(interactiveClient(url, bootstrap.client.token)).rejects.toThrow('Socket upgrade failed');
    const teammate = await store.db.write(tx => store.createUser(tx, bootstrap.admin.principal, 'Teammate'));
    const second = await interactiveClient(url, teammate.credential.token);
    cleanup.push(() => second.socket.close());
    const closed = new Promise(resolve => opened[0]!.socket.addEventListener('close', resolve));
    opened[0]!.socket.close();
    await closed;
    await Bun.sleep(50);
    const again = await interactiveClient(url, bootstrap.client.token);
    cleanup.push(() => again.socket.close());
});

test('membership removal affects the next request on an already authenticated socket', async () => {
    const { store, bootstrap, client } = await fixture();
    const { space, teammate } = await store.db.write(async tx => {
        const space = await store.createSpace(tx, bootstrap.client.principal, bootstrap.team.id, 'Shared');
        const teammate = await store.createUser(tx, bootstrap.admin.principal, 'Teammate');
        await store.setMembership(tx, bootstrap.admin.principal, bootstrap.team.id, teammate.user.id, {
            role: 'member',
        });
        return { space, teammate };
    });
    // Reuse the same server URL as the first native client.
    const url = client.socket.url.replace(/^ws/, 'http').replace('/v1/interactive', '');
    const second = await interactiveClient(url, teammate.credential.token);
    cleanup.push(() => second.socket.close());
    expect(await second.request('GET', `/v1/spaces/${space.id}/tasks`)).toMatchObject({
        type: 'response',
        status: 200,
    });
    await store.db.write(tx =>
        store.setMembership(tx, bootstrap.admin.principal, bootstrap.team.id, teammate.user.id, null)
    );
    expect(await second.request('GET', `/v1/spaces/${space.id}/tasks`)).toMatchObject({
        type: 'response',
        status: 403,
    });
});
