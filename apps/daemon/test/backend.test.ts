import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';

const cleanup: (() => void)[] = [];
afterEach(() => {
    for (const close of cleanup.splice(0).reverse()) close();
});
function fixture() {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-backend-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const store = new BackendStore(directory);
    cleanup.push(() => store.close());
    const bootstrap = store.bootstrap()!;
    const server = startBackend(store);
    cleanup.push(() => server.stop(true));
    const request = (token: string, path: string, body?: unknown, version = '1') =>
        fetch(`http://127.0.0.1:${server.port}/v1/${path}`, {
            method: body ? 'POST' : 'GET',
            headers: {
                authorization: `Bearer ${token}`,
                'x-clowdy-backend-protocol': version,
                'content-type': 'application/json',
            },
            body: body ? JSON.stringify(body) : undefined,
        });
    return { directory, store, bootstrap, request };
}

test('backend persists local identity and independent credentials', () => {
    const { directory, store, bootstrap } = fixture();
    const reopened = new BackendStore(directory);
    try {
        expect(reopened.bootstrap()).toBeNull();
        expect(reopened.backendId).toBe(store.backendId);
        expect(reopened.authenticate(bootstrap.client.token)).toEqual({
            backendId: store.backendId,
            kind: 'client',
            userId: bootstrap.user.id,
        });
        expect(reopened.users(bootstrap.admin.principal)).toEqual([bootstrap.user]);
        expect(reopened.memberships(bootstrap.admin.principal, bootstrap.team.id)).toEqual([
            { teamId: bootstrap.team.id, userId: bootstrap.user.id, role: 'admin', spaceAccess: 'all' },
        ]);
        expect(bootstrap.admin.token).not.toBe(bootstrap.client.token);
    } finally {
        reopened.close();
    }
});

test('admin provisions users and membership removal revokes Space and assignee access', async () => {
    const { bootstrap, request } = fixture();
    const second = await (await request(bootstrap.admin.token, 'users', { name: 'Colleague' })).json();
    expect((await request(bootstrap.admin.token, 'teams', { name: 'Ownerless' })).status).toBe(400);
    const team = await (
        await request(bootstrap.admin.token, 'teams', { name: 'Team', adminUserId: bootstrap.user.id })
    ).json();
    expect((await request(bootstrap.client.token, 'users', { name: 'Intruder' })).status).toBe(403);
    expect(
        (
            await request(bootstrap.admin.token, 'memberships', {
                teamId: team.id,
                userId: bootstrap.user.id,
                role: 'admin',
            })
        ).status
    ).toBe(200);
    expect(
        (
            await request(bootstrap.admin.token, 'memberships', {
                teamId: team.id,
                userId: second.user.id,
                role: 'member',
            })
        ).status
    ).toBe(200);
    expect(await (await request(second.credential.token, 'teams')).json()).toEqual([{ ...team, role: 'member' }]);
    expect(await (await request(bootstrap.client.token, 'teams')).json()).toContainEqual({
        ...bootstrap.team,
        role: 'admin',
    });
    const space = await (await request(bootstrap.client.token, 'spaces', { teamId: team.id, name: 'Shared' })).json();
    expect((await request(second.credential.token, `spaces/${space.id}`)).status).toBe(200);
    expect((await (await request(second.credential.token, `users?teamId=${team.id}`)).json()).length).toBe(2);
    expect(
        (await request(second.credential.token, 'spaces', { teamId: bootstrap.team.id, name: 'Denied' })).status
    ).toBe(403);
    expect(
        (await request(bootstrap.admin.token, 'memberships', { teamId: team.id, userId: second.user.id, role: null }))
            .status
    ).toBe(200);
    expect(await (await request(second.credential.token, 'teams')).json()).toEqual([]);
    expect((await request(second.credential.token, `spaces/${space.id}`)).status).toBe(403);
    expect((await request(second.credential.token, `users?teamId=${team.id}`)).status).toBe(403);
});

test('backend identities and credentials do not cross instances', async () => {
    const a = fixture();
    const b = fixture();
    expect(a.store.backendId).not.toBe(b.store.backendId);
    expect((await b.request(a.bootstrap.client.token, 'identity')).status).toBe(401);
    expect((await a.request(a.bootstrap.client.token, 'identity', undefined, '2')).status).toBe(426);
    expect((await a.request('bad', 'identity')).status).toBe(401);
});

test('standalone backend survives CLI exit and restarts with persisted identity', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-backend-process-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const main = resolve(import.meta.dir, '../src/backend/main.ts');
    const admin = resolve(import.meta.dir, '../src/backend/admin.ts');
    const env = { ...process.env, CLOWDY_BACKEND_DATA_DIR: directory, CLOWDY_BACKEND_PORT: '0' };
    async function launch() {
        const child = Bun.spawn([process.execPath, main], { env, stdout: 'pipe', stderr: 'pipe' });
        cleanup.push(() => child.kill());
        const reader = child.stdout.getReader();
        const output = await reader.read();
        reader.releaseLock();
        return { child, info: JSON.parse(new TextDecoder().decode(output.value).trim()) };
    }
    const first = await launch();
    const duplicate = Bun.spawn([process.execPath, main], { env, stdout: 'pipe', stderr: 'pipe' });
    expect(await duplicate.exited).not.toBe(0);
    const cli = Bun.spawn([process.execPath, admin, 'user-create', 'Second user'], {
        env,
        stdout: 'pipe',
        stderr: 'pipe',
    });
    expect(await cli.exited).toBe(0);
    const result = JSON.parse(await new Response(cli.stdout).text());
    const headers = { authorization: `Bearer ${result.credential.token}`, 'x-clowdy-backend-protocol': '1' };
    expect((await fetch(`http://127.0.0.1:${first.info.port}/v1/identity`, { headers })).status).toBe(200);
    first.child.kill();
    await first.child.exited;
    const second = await launch();
    expect(second.info.backendId).toBe(first.info.backendId);
    expect((await fetch(`http://127.0.0.1:${second.info.port}/v1/identity`, { headers })).status).toBe(200);
    second.child.kill();
    await second.child.exited;
});

test('failed local credential persistence rolls back bootstrap and permits retry', () => {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-backend-failure-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const store = new BackendStore(directory);
    cleanup.push(() => store.close());
    expect(() =>
        store.bootstrap(() => {
            throw new Error('Disk unavailable');
        })
    ).toThrow();
    const bootstrap = store.bootstrap()!;
    expect(store.users(bootstrap.admin.principal)).toEqual([bootstrap.user]);
    expect(() =>
        store.assertTeam({ kind: 'worker', backendId: store.backendId, machineId: 'worker' }, bootstrap.team.id)
    ).toThrow();
});
