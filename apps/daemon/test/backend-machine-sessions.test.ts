import { afterAll, afterEach, expect, test } from 'bun:test';

import { BackendAuth } from '../src/backend/auth';
import { BackendClientTrust, clientTrustApproved } from '../src/backend/clientTrust';
import { BackendMachines } from '../src/backend/machines';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { cleanTempDirs, tempDir } from './helpers';

import type {
    BackendAccountSession,
    BackendCredential,
    BackendMachine,
    BackendMachineView,
    BackendPairing,
} from '@clowdy/protocol';

afterAll(cleanTempDirs);
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture() {
    const store = await BackendStore.openSqlite(tempDir('backend-machine-sessions-'));
    cleanup.push(() => store.close());
    const local = (await store.db.write(tx => store.bootstrap(tx)))!;
    const machines = new BackendMachines(store);
    const auth = new BackendAuth(store);
    const server = startBackend(store, { port: 0 });
    cleanup.push(() => server.stop(true));
    const call = async <T = Record<string, unknown>>(token: string, method: string, path: string, body?: unknown) => {
        const response = await fetch(`${server.url}/v1/${path}`, {
            method,
            headers: {
                authorization: `Bearer ${token}`,
                'x-clowdy-backend-protocol': '1',
                'content-type': 'application/json',
            },
            ...(body !== undefined && { body: JSON.stringify(body) }),
        });
        return { status: response.status, body: (await response.json()) as T };
    };
    const pair = async (linkClient?: boolean) => {
        const pairing = await call<BackendPairing>(
            local.client.token,
            'POST',
            'pairings',
            linkClient === undefined ? {} : { linkClient }
        );
        expect(pairing.status).toBe(200);
        const paired = await call<{ machine: BackendMachine; credential: BackendCredential }>(
            local.client.token,
            'POST',
            'pair',
            {
                code: pairing.body.code,
                machineKey: crypto.randomUUID(),
                name: 'This computer',
                platform: 'darwin',
                arch: 'arm64',
                remoteAccess: true,
            }
        );
        expect(paired.status).toBe(200);
        return paired.body;
    };
    return { store, local, machines, auth, call, pair };
}

test('explicit desktop pairing links session metadata and machine renames reach active sessions', async () => {
    const f = await fixture();
    const paired = await f.pair(true);
    const sessions = await f.call<BackendAccountSession[]>(f.local.client.token, 'GET', 'credentials');
    expect(sessions.body).toEqual([
        expect.objectContaining({
            name: 'This computer',
            platform: 'darwin',
            machineId: paired.machine.id,
        }),
    ]);
    const renamed = await f.call<BackendMachineView>(f.local.client.token, 'PATCH', `machines/${paired.machine.id}`, {
        name: 'Renamed computer',
    });
    expect(renamed.body).toMatchObject({ name: 'Renamed computer', hasDesktopSession: true });
    const updated = await f.call<BackendAccountSession[]>(f.local.client.token, 'GET', 'credentials');
    expect(updated.body).toEqual([expect.objectContaining({ name: 'Renamed computer', machineId: paired.machine.id })]);
});

test('pairing a separate server leaves the laptop session unlinked by default', async () => {
    const f = await fixture();
    const paired = await f.pair();
    const sessions = await f.call<BackendAccountSession[]>(f.local.client.token, 'GET', 'credentials');
    expect(sessions.body).toHaveLength(1);
    expect(sessions.body[0]).not.toHaveProperty('machineId');
    const machine = await f.call<BackendMachineView>(f.local.client.token, 'GET', `machines/${paired.machine.id}`);
    expect(machine.body.hasDesktopSession).toBe(false);
    await f.call(f.local.admin.token, 'DELETE', `machines/${paired.machine.id}`);
    expect((await f.call(f.local.client.token, 'GET', 'identity')).status).toBe(200);
});

test('browser and administrative callers cannot request desktop linking', async () => {
    const f = await fixture();
    const browser = await f.store.db.write(tx => f.auth.openSession(tx, f.local.user.id, 'https://example.test'));
    expect((await f.call(browser.apiToken, 'POST', 'pairings', { linkClient: true })).status).toBe(403);
    expect(
        (await f.call(f.local.admin.token, 'POST', 'pairings', { ownerUserId: f.local.user.id, linkClient: true }))
            .status
    ).toBe(403);
    expect((await f.call(browser.apiToken, 'POST', 'pairings', {})).status).toBe(200);
});

test('a pairing cannot restore a desktop credential revoked before redemption', async () => {
    const f = await fixture();
    const pairing = await f.call<BackendPairing>(f.local.client.token, 'POST', 'pairings', { linkClient: true });
    const credentialId = (await f.store.db.read(tx => f.store.credentialId(tx, f.local.client.token)))!;
    await f.store.db.write(tx => f.auth.revokeCredential(tx, f.local.user.id, credentialId));
    const paired = await f.call<{ machine: BackendMachine }>(f.local.admin.token, 'POST', 'pair', {
        code: pairing.body.code,
        machineKey: crypto.randomUUID(),
        name: 'Server',
        platform: 'linux',
        arch: 'x64',
    });
    expect(paired.status).toBe(200);
    expect(
        await f.store.db.read(tx => tx.one('SELECT 1 FROM session_metadata WHERE id=$1', [credentialId]))
    ).toBeNull();
});

test('removing an enrolled desktop revokes its linked sign-ins and trust while retaining unlinked credentials and servers', async () => {
    const f = await fixture();
    const linked = await f.pair(true);
    const headless = await f.pair();
    const other = await f.store.db.write(tx => f.store.issue(tx, f.local.client.principal));
    const credentialId = (await f.store.db.read(tx => f.store.credentialId(tx, f.local.client.token)))!;
    const trust = new BackendClientTrust(f.store);
    const request = await f.store.db.write(tx => trust.request(tx, f.local.user.id, credentialId));
    const code = await f.store.db.write(tx => trust.physicalCode(tx, linked.credential.token, request.id));
    expect(await f.store.db.write(tx => trust.confirm(tx, f.local.user.id, credentialId, request.id, code.code))).toBe(
        true
    );
    expect(await f.store.db.read(tx => clientTrustApproved(tx, f.local.user.id, credentialId))).toBe(true);
    expect((await f.call(other.token, 'DELETE', `machines/${linked.machine.id}`)).status).toBe(200);
    expect((await f.call(f.local.client.token, 'GET', 'identity')).status).toBe(401);
    expect((await f.call(linked.credential.token, 'GET', 'identity')).status).toBe(401);
    expect((await f.call(headless.credential.token, 'GET', 'identity')).status).toBe(200);
    expect((await f.call(other.token, 'GET', 'identity')).status).toBe(200);
    expect(await f.store.db.read(tx => clientTrustApproved(tx, f.local.user.id, credentialId))).toBe(false);
    expect(
        await f.store.db.read(tx => tx.one('SELECT 1 FROM session_metadata WHERE id=$1', [credentialId]))
    ).toBeNull();
    expect(
        await f.store.db.read(tx =>
            tx.one('SELECT 1 FROM audit_events WHERE action=$1 AND "userId"=$2', [
                'credential.revoked',
                f.local.user.id,
            ])
        )
    ).not.toBeNull();
});

test('turning Remote access off detaches every organization share', async () => {
    const f = await fixture();
    const paired = await f.pair(true);
    await f.store.db.write(async tx => {
        const first = await f.store.createTeam(tx, f.local.admin.principal, 'First', f.local.user.id);
        const second = await f.store.createTeam(tx, f.local.admin.principal, 'Second', f.local.user.id);
        await f.store.resourceAccess.setAccess(tx, f.local.client.principal, first.id, 'machine', paired.machine.id, {
            mode: 'all',
        });
        await f.store.resourceAccess.setAccess(tx, f.local.client.principal, second.id, 'machine', paired.machine.id, {
            mode: 'all',
        });
    });
    const disabled = await f.call<BackendMachineView>(f.local.client.token, 'PATCH', `machines/${paired.machine.id}`, {
        controllerRequired: false,
    });
    expect(disabled.status).toBe(200);
    expect(disabled.body).toMatchObject({ controllerRequired: false, organizationShares: [], hasDesktopSession: true });
    expect(
        await f.store.db.read(tx => f.store.resourceAccess.listSharesForResource(tx, 'machine', paired.machine.id))
    ).toEqual([]);
});

test('desktop-session presence is visible to the owner alone', async () => {
    const f = await fixture();
    const paired = await f.pair(true);
    const other = await f.store.db.write(async tx => {
        const other = await f.store.createUser(tx, f.local.admin.principal, 'Other');
        const team = await f.store.createTeam(tx, f.local.admin.principal, 'Shared', f.local.user.id);
        await f.store.setMembership(tx, f.local.admin.principal, team.id, other.user.id, 'member');
        await f.store.resourceAccess.setAccess(tx, f.local.client.principal, team.id, 'machine', paired.machine.id, {
            mode: 'all',
        });
        return other;
    });
    const ownerView = await f.call<BackendMachineView>(f.local.client.token, 'GET', `machines/${paired.machine.id}`);
    const memberView = await f.call<BackendMachineView>(other.credential.token, 'GET', `machines/${paired.machine.id}`);
    const adminView = await f.call<BackendMachineView>(f.local.admin.token, 'GET', `machines/${paired.machine.id}`);
    expect(ownerView.body.hasDesktopSession).toBe(true);
    expect(memberView.status).toBe(200);
    expect(memberView.body).not.toHaveProperty('hasDesktopSession');
    expect(adminView.body).not.toHaveProperty('hasDesktopSession');
});
