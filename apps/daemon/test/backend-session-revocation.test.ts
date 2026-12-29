import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BackendAuth } from '../src/backend/auth';
import { buildAuthCookieNames } from '../src/backend/auth/schemas';
import { BackendMachines } from '../src/backend/machines';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { waitFor } from './helpers';

import type { BackendCredential } from '@clowdy/protocol';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture() {
    const dir = mkdtempSync(join(tmpdir(), 'backend-session-revocation-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = await BackendStore.openSqlite(dir);
    cleanup.push(() => store.close());
    const auth = new BackendAuth(store);
    const machines = new BackendMachines(store);
    const local = (await store.db.write(tx => store.bootstrap(tx)))!;
    const setup = await store.db.write(async tx => {
        const desktop = await store.issue(tx, local.client.principal);
        const pairing = await machines.createPairing(tx, local.client.principal);
        const paired = await machines.pair(tx, {
            code: pairing.code,
            machineKey: crypto.randomUUID(),
            name: 'Laptop',
            platform: 'darwin',
            arch: 'arm64',
            remoteAccess: true,
        });
        const org = await store.createTeam(tx, local.admin.principal, 'Shared organization', local.user.id);
        await store.resourceAccess.setAccess(tx, local.client.principal, org.id, 'machine', paired.machine.id, {
            mode: 'all',
        });
        return { desktop, paired, org };
    });
    const server = startBackend(store, { web: { respond: () => undefined } });
    cleanup.push(() => server.stop(true));
    const origin = `http://127.0.0.1:${server.port}`;
    const call = (credential: BackendCredential, path: string, body?: unknown, method = 'POST') =>
        fetch(origin + path, {
            method,
            headers: {
                authorization: `Bearer ${credential.token}`,
                'x-clowdy-backend-protocol': '1',
                'content-type': 'application/json',
            },
            ...(body !== undefined && { body: JSON.stringify(body) }),
        });
    expect(
        (await call(setup.desktop, '/v1/session/device', { machineId: setup.paired.machine.id }, 'PUT')).status
    ).toBe(200);
    const desktopId = (await store.db.read(tx => store.credentialId(tx, setup.desktop.token)))!;
    const browser = await store.db.write(tx => auth.openSession(tx, local.user.id, origin));
    const browserCall = (path: string, body: unknown) =>
        fetch(origin + path, {
            method: 'POST',
            headers: {
                origin,
                cookie: `${buildAuthCookieNames(store.backendId, origin, false).sessionName}=${browser.token}`,
                'x-clowdy-proof': browser.proof,
                'x-clowdy-csrf': browser.csrf,
                'content-type': 'application/json',
            },
            body: JSON.stringify(body),
        });
    const socket = new WebSocket(`${origin.replace('http:', 'ws:')}/v1/worker/connect`, {
        headers: { authorization: `Bearer ${setup.paired.credential.token}`, 'x-clowdy-backend-protocol': '1' },
    } as never);
    cleanup.push(() => socket.close());
    let ready = false;
    let closed = false;
    socket.onopen = () =>
        socket.send(
            JSON.stringify({
                type: 'hello',
                platform: 'darwin',
                arch: 'arm64',
                capabilities: { version: '1.0.0', ops: ['machine.ping'] },
            })
        );
    socket.onmessage = event => {
        if (typeof event.data === 'string' && JSON.parse(event.data).type === 'welcome') ready = true;
    };
    socket.onclose = () => {
        closed = true;
    };
    await waitFor(() => ready, 'linked worker connected');
    return { store, auth, local, ...setup, desktopId, call, browserCall, closed: () => closed };
}

// Existing backend-auth tests cover independent credential revocation. This suite adds enrollment and live-worker effects.
test.each([
    '/auth/credential-revoke',
    '/auth/revoke-others',
    '/v1/credentials/revoke',
    '/v1/sessions/revoke-others',
    '/v1/session/revoke',
])('%s removes the last linked desktop session and its machine shares and disconnects its worker', async path => {
    const f = await fixture();
    const response = path.startsWith('/auth/')
        ? await f.browserCall(path, path.endsWith('credential-revoke') ? { id: f.desktopId } : {})
        : await f.call(
              path.endsWith('/session/revoke') ? f.desktop : f.local.client,
              path,
              path.endsWith('/credentials/revoke') ? { id: f.desktopId } : {}
          );
    expect(response.status).toBe(200);
    await waitFor(f.closed, 'revoked worker disconnected');
    expect((await f.call(f.desktop, '/v1/identity', undefined, 'GET')).status).toBe(401);
    expect((await f.call(f.paired.credential, '/v1/identity', undefined, 'GET')).status).toBe(401);
    expect(
        await f.store.db.read(tx => f.store.resourceAccess.listSharesForResource(tx, 'machine', f.paired.machine.id))
    ).toEqual([]);
    expect(await f.store.db.read(tx => f.auth.credentials(tx, f.local.user.id))).not.toContainEqual(
        expect.objectContaining({ id: f.desktopId })
    );
});

test.each(['/v1/credentials/revoke', '/v1/sessions/revoke-others', '/v1/session/revoke'])(
    '%s keeps a machine while another active desktop credential is linked',
    async path => {
        const f = await fixture();
        expect(
            (await f.call(f.local.client, '/v1/session/device', { machineId: f.paired.machine.id }, 'PUT')).status
        ).toBe(200);
        const response = await f.call(
            path.endsWith('/session/revoke') ? f.desktop : f.local.client,
            path,
            path.endsWith('/credentials/revoke') ? { id: f.desktopId } : {}
        );
        expect(response.status).toBe(200);
        expect((await f.call(f.local.client, `/v1/machines/${f.paired.machine.id}`, undefined, 'GET')).status).toBe(
            200
        );
        expect((await f.call(f.paired.credential, '/v1/identity', undefined, 'GET')).status).toBe(200);
        expect(
            await f.store.db.read(tx =>
                f.store.resourceAccess.listSharesForResource(tx, 'machine', f.paired.machine.id)
            )
        ).toHaveLength(1);
        expect(f.closed()).toBe(false);
    }
);

test('an expired desktop link does not keep a machine enrolled when its last active session is revoked', async () => {
    const f = await fixture();
    const expired = await f.store.db.write(async tx => {
        const credential = await f.store.issue(tx, f.local.client.principal);
        return { credential, id: (await f.store.credentialId(tx, credential.token))! };
    });
    expect(
        (await f.call(expired.credential, '/v1/session/device', { machineId: f.paired.machine.id }, 'PUT')).status
    ).toBe(200);
    await f.store.db.write(tx =>
        tx.execute('UPDATE credential_lifecycle SET "expiresAt"=$1 WHERE id=$2', [Date.now() - 1, expired.id])
    );
    expect((await f.call(f.local.client, '/v1/credentials/revoke', { id: f.desktopId })).status).toBe(200);
    await waitFor(f.closed, 'last active credential revoked');
    expect((await f.call(f.local.client, `/v1/machines/${f.paired.machine.id}`, undefined, 'GET')).status).toBe(404);
});
