import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKEND_WORKSPACE_CONFIRMATION } from '@clowdy/protocol';

import { BackendMachines } from '../src/backend/machines';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { startHarness } from './helpers';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture() {
    const dir = mkdtempSync(join(tmpdir(), 'workspace-pilot-'));
    const store = new BackendStore(dir);
    const { admin, client, user, team } = store.bootstrap()!;
    const server = startBackend(store);
    const url = `http://127.0.0.1:${server.port}`;
    const h = await startHarness();
    cleanup.push(
        () => rmSync(dir, { recursive: true, force: true }),
        () => store.close(),
        () => server.stop(true),
        () => h.stop()
    );
    const machines = new BackendMachines(store);
    const code = machines.createPairing(client.principal).code;
    const paired = await h.fetch('/v1/backend-worker/pair', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url, code, name: 'Pilot' }),
    });
    expect(paired.status).toBe(200);
    const { machine } = (await paired.json()) as { machine: { id: string } };
    const call = (token: string, path: string, method = 'GET') =>
        fetch(`${url}${path}`, {
            method,
            headers: { authorization: `Bearer ${token}`, 'x-clowdy-backend-protocol': '1' },
        });
    const open = (token: string) => call(token, `/v1/machines/${machine.id}/workspace-sessions`, 'POST');
    let session: { id: string } | undefined;
    for (let i = 0; i < 150; i++) {
        const response = await open(client.token);
        if (response.ok) {
            session = (await response.json()) as { id: string };
            break;
        }
        await Bun.sleep(20);
    }
    if (!session) throw new Error('Pilot worker did not connect');
    return { store, machines, machine, client, admin, user, team, h, call, open, session };
}

test('owner reads the native daemon health and snapshot through an enrolled workspace session', async () => {
    const f = await fixture();
    const remoteHealth = await f.call(f.client.token, `/v1/workspace-sessions/${f.session.id}/health`);
    expect(remoteHealth.status).toBe(200);
    expect(await remoteHealth.json()).toEqual(await (await f.h.fetch('/v1/health')).json());
    const remoteSnapshot = await f.call(f.client.token, `/v1/workspace-sessions/${f.session.id}/snapshot`);
    expect(remoteSnapshot.status).toBe(200);
    expect(await remoteSnapshot.json()).toEqual(await (await f.h.fetch('/v1/snapshot')).json());
});

test('scoped membership is denied; explicit member grant reads and revocation permanently closes its session', async () => {
    const f = await fixture();
    const member = f.store.createUser(f.admin.principal, 'Pilot member');
    const team = f.store.createTeam(f.admin.principal, 'Pilot team', f.user.id);
    f.store.setMembership(f.admin.principal, team.id, member.user.id, 'member');
    f.machines.update(f.client.principal, f.machine.id, { teamId: team.id }, false);
    expect((await f.open(member.credential.token)).status).toBe(403);
    f.machines.grantWorkspace(f.client.principal, f.machine.id, member.user.id, {
        confirmation: BACKEND_WORKSPACE_CONFIRMATION,
    });
    const session = (await (await f.open(member.credential.token)).json()) as { id: string };
    expect((await f.call(member.credential.token, `/v1/workspace-sessions/${session.id}/snapshot`)).status).toBe(200);
    expect((await f.call(f.client.token, `/v1/workspace-sessions/${session.id}/health`)).status).toBe(403);
    f.machines.revokeWorkspace(f.client.principal, f.machine.id, member.user.id);
    f.machines.grantWorkspace(f.client.principal, f.machine.id, member.user.id, {
        confirmation: BACKEND_WORKSPACE_CONFIRMATION,
    });
    expect((await f.call(member.credential.token, `/v1/workspace-sessions/${session.id}/health`)).status).toBe(404);
    expect((await f.open(member.credential.token)).status).toBe(200);
});

test('credential revocation closes a session and the administrator cannot open a workspace', async () => {
    const f = await fixture();
    expect((await f.open(f.admin.token)).status).toBe(403);
    expect((await f.call(f.client.token, '/v1/session/revoke', 'POST')).status).toBe(200);
    await Bun.sleep(350);
    expect((await f.call(f.client.token, `/v1/workspace-sessions/${f.session.id}/health`)).status).toBe(401);
});

test('worker credential rotation reconnects without reviving the previous session', async () => {
    const f = await fixture();
    const code = f.machines.createPairing(f.client.principal).code;
    const state = (await (await f.h.fetch('/v1/backend-worker')).json()) as { memberships: { url: string }[] };
    expect(
        (
            await f.h.fetch('/v1/backend-worker/pair', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ url: state.memberships[0]!.url, code, name: 'Pilot again' }),
            })
        ).status
    ).toBe(200);
    await Bun.sleep(400);
    expect((await f.call(f.client.token, `/v1/workspace-sessions/${f.session.id}/health`)).status).toBe(404);
    let next: { id: string } | undefined;
    for (let i = 0; i < 150; i++) {
        const response = await f.open(f.client.token);
        if (response.ok) {
            next = (await response.json()) as { id: string };
            break;
        }
        await Bun.sleep(20);
    }
    expect(next).toBeDefined();
    expect((await f.call(f.client.token, `/v1/workspace-sessions/${next!.id}/health`)).status).toBe(200);
    expect((await f.call(f.client.token, `/v1/workspace-sessions/${next!.id}`, 'DELETE')).status).toBe(200);
    expect((await f.call(f.client.token, `/v1/workspace-sessions/${next!.id}/health`)).status).toBe(404);
});

test('disabling and restoring the owner does not revive an existing session', async () => {
    const f = await fixture();
    const other = f.store.createUser(f.admin.principal, 'Another admin');
    f.store.setMembership(f.admin.principal, f.team.id, other.user.id, 'admin');
    expect(() =>
        f.store.db.transaction(() => {
            f.store.setUserDisabled(f.admin.principal, f.user.id, true);
            throw new Error('rollback');
        })()
    ).toThrow('rollback');
    expect((await f.call(f.client.token, `/v1/workspace-sessions/${f.session.id}/health`)).status).toBe(200);
    f.store.setUserDisabled(f.admin.principal, f.user.id, true);
    f.store.setUserDisabled(f.admin.principal, f.user.id, false);
    expect((await f.call(f.client.token, `/v1/workspace-sessions/${f.session.id}/health`)).status).toBe(404);
    expect((await f.open(f.client.token)).status).toBe(200);
});
