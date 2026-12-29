import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BackendAuth } from '../src/backend/auth';
import { buildAuthCookieNames } from '../src/backend/auth/schemas';
import { BackendMachines } from '../src/backend/machines';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';

import type { BackendAccountSession, BackendDesktopAuthorization, BackendDesktopPoll } from '@clowdy/protocol';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture() {
    const directory = mkdtempSync(join(tmpdir(), 'backend-session-device-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const store = await BackendStore.openSqlite(directory);
    cleanup.push(() => store.close());
    const local = (await store.db.write(tx => store.bootstrap(tx)))!;
    const auth = new BackendAuth(store);
    const machines = new BackendMachines(store);
    const server = startBackend(store, { web: { respond: () => undefined } });
    cleanup.push(() => server.stop(true));
    const origin = `http://127.0.0.1:${server.port}`;
    const browser = await store.db.write(tx => auth.openSession(tx, local.user.id, origin));
    const names = buildAuthCookieNames(store.backendId, origin, false);
    const browserHeaders = {
        origin,
        cookie: `${names.sessionName}=${browser.token}`,
        'x-clowdy-proof': browser.proof,
        'x-clowdy-csrf': browser.csrf,
        'content-type': 'application/json',
    };
    const call = (path: string, method = 'GET', body?: unknown, token = local.client.token) =>
        fetch(origin + path, {
            method,
            headers: {
                authorization: `Bearer ${token}`,
                'x-clowdy-backend-protocol': '1',
                'content-type': 'application/json',
                'user-agent': 'Clowdy desktop fixture',
            },
            ...(body !== undefined && { body: JSON.stringify(body) }),
        });
    const browserCall = (path: string, body?: unknown) =>
        fetch(origin + path, {
            method: body === undefined ? 'GET' : 'POST',
            headers: browserHeaders,
            ...(body !== undefined && { body: JSON.stringify(body) }),
        });
    const pair = (actor = local.client.principal) =>
        store.db.write(async tx => {
            const pairing = await machines.createPairing(tx, actor);
            return machines.pair(tx, {
                code: pairing.code,
                machineKey: crypto.randomUUID(),
                name: 'Fixture machine',
                platform: 'linux',
                arch: 'x64',
            });
        });
    const sessions = async (token = local.client.token) =>
        (await (await call('/v1/credentials', 'GET', undefined, token)).json()) as BackendAccountSession[];
    return { store, local, auth, machines, browser, call, browserCall, pair, sessions };
}

test('desktop sign-in carries the device name and platform into browser and native session lists', async () => {
    const f = await fixture();
    const started = await f.call('/auth/desktop/start', 'POST', {
        state: 's'.repeat(43),
        deviceName: '  Work laptop  ',
        platform: 'darwin',
    });
    expect(started.status).toBe(200);
    const authorization = (await started.json()) as BackendDesktopAuthorization;
    const authorized = await f.browserCall('/auth/desktop/authorize', {
        id: authorization.id,
        state: authorization.state,
        consent: true,
        code: authorization.verificationCode,
    });
    expect(authorized.status).toBe(200);
    const completed = await f.call('/auth/desktop/poll', 'POST', {
        id: authorization.id,
        state: authorization.state,
        pollSecret: authorization.pollSecret,
    });
    expect(completed.status).toBe(200);
    const result = (await completed.json()) as BackendDesktopPoll;
    if (result.status !== 'complete') throw new Error('Desktop sign-in did not complete');
    const id = await f.store.db.read(tx => f.store.credentialId(tx, result.credential.token));
    const metadata = { id, name: 'Work laptop', platform: 'darwin', userAgent: 'Clowdy desktop fixture' };
    expect(await f.sessions(result.credential.token)).toContainEqual(
        expect.objectContaining({ ...metadata, current: true })
    );
    const listed = await f.browserCall('/auth/credentials');
    expect(listed.status).toBe(200);
    expect(await listed.json()).toContainEqual(expect.objectContaining({ ...metadata, current: false }));
});

test('desktop device updates link the owned machine and preserve omitted metadata and recorded activity', async () => {
    const f = await fixture();
    const paired = await f.pair();
    expect(
        (
            await f.call('/v1/session/device', 'PUT', {
                deviceName: '  Personal laptop  ',
                platform: 'darwin',
                machineId: paired.machine.id,
            })
        ).status
    ).toBe(200);
    const id = (await f.sessions()).find(session => session.current)!.id;
    await f.store.db.write(tx => f.auth.recordSessionActivity(tx, id, 'Updated agent'));
    expect((await f.call('/v1/session/device', 'PUT', { deviceName: 'Renamed laptop' })).status).toBe(200);
    expect(await f.sessions()).toContainEqual(
        expect.objectContaining({
            id,
            name: 'Renamed laptop',
            platform: 'darwin',
            machineId: paired.machine.id,
            userAgent: 'Updated agent',
            current: true,
        })
    );
});

test('desktop device updates cannot link a machine owned by another account', async () => {
    const f = await fixture();
    const other = await f.store.db.write(tx => f.store.createUser(tx, f.local.admin.principal, 'Other'));
    const paired = await f.pair(other.credential.principal);
    expect((await f.call('/v1/session/device', 'PUT', { machineId: paired.machine.id })).status).toBe(404);
    expect(await f.sessions()).not.toContainEqual(expect.objectContaining({ machineId: paired.machine.id }));
});

test('desktop device updates cannot link a revoked machine', async () => {
    const f = await fixture();
    const paired = await f.pair();
    await f.store.db.write(tx => f.machines.revoke(tx, f.local.client.principal, paired.machine.id));
    expect((await f.call('/v1/session/device', 'PUT', { machineId: paired.machine.id })).status).toBe(404);
    expect(await f.sessions()).not.toContainEqual(expect.objectContaining({ machineId: paired.machine.id }));
});

test.each(['browser', 'admin', 'worker'] as const)('desktop device updates reject %s credentials', async kind => {
    const f = await fixture();
    const paired = await f.pair();
    const tokens = { browser: f.browser.apiToken, admin: f.local.admin.token, worker: paired.credential.token };
    expect((await f.call('/v1/session/device', 'PUT', { deviceName: 'Forged name' }, tokens[kind])).status).toBe(403);
    expect(await f.sessions()).not.toContainEqual(expect.objectContaining({ name: 'Forged name' }));
});

test.each([
    ['empty name', { deviceName: '   ' }],
    ['oversized name', { deviceName: 'x'.repeat(201) }],
    ['unknown platform', { platform: 'unsupported' }],
    ['unexpected field', { unexpected: true }],
] as const)('desktop metadata rejects %s at sign-in and device update', async (_name, metadata) => {
    const f = await fixture();
    expect((await f.call('/auth/desktop/start', 'POST', { state: 's'.repeat(43), ...metadata })).status).toBe(400);
    expect((await f.call('/v1/session/device', 'PUT', metadata)).status).toBe(400);
});
