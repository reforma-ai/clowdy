import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKEND_WORKSPACE_CONFIRMATION } from '@clowdy/protocol';

import { BackendMachines } from '../src/backend/machines';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';

import type { BackendPrincipal } from '@clowdy/protocol';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});

const confirmed = { confirmation: BACKEND_WORKSPACE_CONFIRMATION };

/**
 * Alice administers the Organization; Olga, a plain member, owns the machines; Bob and Carol are members; Eve belongs to another
 * Organization. The machine is shared with the Organization and granted one Space: the scoped access that existed before.
 */
function fixture(dir = mkdtempSync(join(tmpdir(), 'clowdy-machine-workspace-'))) {
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new BackendStore(dir);
    const { admin, client: alice, user: aliceUser } = store.bootstrap()!;
    const user = (name: string) => store.createUser(admin.principal, name);
    const olga = user('Olga');
    const bob = user('Bob');
    const carol = user('Carol');
    const eve = user('Eve');
    const team = store.createTeam(admin.principal, 'Engineering', aliceUser.id);
    for (const member of [olga, bob, carol]) store.setMembership(admin.principal, team.id, member.user.id, 'member');
    const elsewhere = store.createTeam(admin.principal, 'Elsewhere', eve.user.id);
    const space = store.createSpace(alice.principal, team.id, 'Clowdy');
    const machines = new BackendMachines(store);
    const principal = (who: { credential: { principal: BackendPrincipal } }) => who.credential.principal;
    const pair = (key: string) => {
        const { code } = machines.createPairing(principal(olga));
        const { machine } = machines.pair({ code, machineKey: key, name: key, platform: 'linux', arch: 'x64' });
        machines.hello(machine.id, {
            type: 'hello',
            platform: 'linux',
            arch: 'x64',
            capabilities: { version: '1', ops: ['machine.ping'] },
        });
        return machine.id;
    };
    const machineId = pair('box');
    machines.update(principal(olga), machineId, { teamId: team.id }, false);
    machines.setSpaceGrant(principal(olga), machineId, space.id, true);
    return {
        dir,
        store,
        machines,
        admin: admin.principal,
        alice: alice.principal,
        olga: { principal: principal(olga), id: olga.user.id, token: olga.credential.token },
        bob: { principal: principal(bob), id: bob.user.id, token: bob.credential.token },
        carol: { principal: principal(carol), id: carol.user.id },
        eve: { principal: principal(eve), id: eve.user.id },
        team,
        elsewhere,
        space,
        machineId,
        pair,
        worker: (id: string): BackendPrincipal => ({ backendId: store.backendId, kind: 'worker', machineId: id }),
        /** The error code a call fails with, or `ok`. */
        code: (call: () => unknown) => {
            try {
                call();
                return 'ok';
            } catch (error) {
                return (error as { code?: string }).code ?? String(error);
            }
        },
        audit: (action: string) =>
            (
                store.db
                    .query('SELECT userId, teamId, detail FROM audit_events WHERE action=? ORDER BY seq')
                    .all(action) as { userId: string; teamId: string; detail: string }[]
            ).map(row => ({ ...row, detail: JSON.parse(row.detail) })),
    };
}

test('an active owner has full access to their own machine; it stays private by default', () => {
    const f = fixture();
    const personal = f.pair('personal');
    expect(f.machines.authorizeWorkspace(f.olga.principal, personal)).toEqual({
        machineId: personal,
        ownerUserId: f.olga.id,
        userId: f.olga.id,
        access: 'owner',
    });
    expect(f.machines.get(f.olga.principal, personal, false).workspace).toEqual({ access: 'owner', grants: [] });
    // A personal machine does not exist for anyone else, and no grant can be made on it.
    expect(f.code(() => f.machines.authorizeWorkspace(f.bob.principal, personal))).toBe('not_found');
    expect(f.code(() => f.machines.grantWorkspace(f.olga.principal, personal, f.bob.id, confirmed))).toBe('conflict');
});

test('the scoped team share and Space grants confer no workspace access and keep working as before', () => {
    const f = fixture();
    // Bob uses the shared machine exactly as before: he sees it and may send a user operation.
    const view = f.machines.get(f.bob.principal, f.machineId, false);
    expect(view.workspace).toEqual({ access: 'none' });
    expect(view.allowedUserIds).toBeUndefined();
    expect(
        f.machines.createRequest(f.bob.principal, f.machineId, { requestId: 'ping-1', op: 'machine.ping' }).state
    ).toBe('pending');
    // ...but the share does not reach the workspace, and neither do the server administrator nor a worker credential.
    expect(f.code(() => f.machines.authorizeWorkspace(f.bob.principal, f.machineId))).toBe('forbidden');
    expect(f.code(() => f.machines.authorizeWorkspace(f.admin, f.machineId))).toBe('forbidden');
    expect(f.code(() => f.machines.authorizeWorkspace(f.alice, f.machineId))).toBe('forbidden');
    expect(f.code(() => f.machines.authorizeWorkspace(f.worker(f.machineId), f.machineId))).toBe('forbidden');
    expect(f.code(() => f.machines.authorizeWorkspace(f.eve.principal, f.machineId))).toBe('not_found');
    expect(f.store.db.query('SELECT COUNT(*) AS n FROM machine_workspace_grants').get()).toEqual({ n: 0 });
});

test('only the owner grants, after confirming the warning, and only to an active member allowed on the machine', () => {
    const f = fixture();
    const grant = (actor: BackendPrincipal, userId: string, body: Record<string, unknown> = confirmed) =>
        f.code(() => f.machines.grantWorkspace(actor, f.machineId, userId, body));
    expect(grant(f.olga.principal, f.bob.id, {})).toBe('invalid');
    expect(grant(f.olga.principal, f.bob.id, { confirmation: 'yes' })).toBe('invalid');
    expect(grant(f.admin, f.bob.id)).toBe('forbidden');
    expect(grant(f.alice, f.bob.id)).toBe('forbidden');
    expect(grant(f.carol.principal, f.bob.id)).toBe('forbidden');
    expect(grant(f.bob.principal, f.bob.id)).toBe('forbidden');
    expect(grant(f.eve.principal, f.bob.id)).toBe('not_found');
    expect(grant(f.olga.principal, f.olga.id)).toBe('invalid');
    expect(grant(f.olga.principal, f.eve.id)).toBe('invalid');
    expect(grant(f.olga.principal, 'usr_unknown')).toBe('invalid');
    f.machines.update(f.olga.principal, f.machineId, { allowedUserIds: [f.bob.id] }, false);
    expect(grant(f.olga.principal, f.carol.id)).toBe('invalid');
    expect(f.store.db.query('SELECT COUNT(*) AS n FROM machine_workspace_grants').get()).toEqual({ n: 0 });

    const made = f.machines.grantWorkspace(f.olga.principal, f.machineId, f.bob.id, confirmed);
    expect(made).toEqual({
        userId: f.bob.id,
        teamId: f.team.id,
        grantedByUserId: f.olga.id,
        grantedAt: expect.any(Number),
        confirmation: BACKEND_WORKSPACE_CONFIRMATION,
    });
    // Granting again returns the same grant and records nothing new.
    expect(f.machines.grantWorkspace(f.olga.principal, f.machineId, f.bob.id, confirmed)).toEqual(made);
    expect(f.audit('machine.workspace-granted')).toEqual([
        {
            userId: f.bob.id,
            teamId: f.team.id,
            detail: { machineId: f.machineId, confirmation: BACKEND_WORKSPACE_CONFIRMATION },
        },
    ]);
    expect(f.machines.authorizeWorkspace(f.bob.principal, f.machineId)).toMatchObject({ access: 'granted' });
    expect(f.machines.get(f.bob.principal, f.machineId, false).workspace).toEqual({ access: 'granted' });
    expect(f.machines.get(f.olga.principal, f.machineId, false).workspace).toEqual({ access: 'owner', grants: [made] });
    // The server administrator reads the grants but has no access through them.
    expect(f.machines.get(f.admin, f.machineId, false).workspace).toEqual({ access: 'none', grants: [made] });
    expect(f.code(() => f.machines.authorizeWorkspace(f.carol.principal, f.machineId))).toBe('not_found');
});

test('a grant persists across a restart and stays bound to its own machine', () => {
    const f = fixture();
    const other = f.pair('other');
    f.machines.update(f.olga.principal, other, { teamId: f.team.id }, false);
    f.machines.grantWorkspace(f.olga.principal, f.machineId, f.bob.id, confirmed);
    expect(f.code(() => f.machines.authorizeWorkspace(f.bob.principal, other))).toBe('forbidden');
    f.store.close();
    const reopened = new BackendStore(f.dir);
    cleanup.push(() => reopened.close());
    const machines = new BackendMachines(reopened);
    expect(machines.authorizeWorkspace(f.bob.principal, f.machineId)).toMatchObject({ access: 'granted' });
    expect(f.code(() => machines.authorizeWorkspace(f.bob.principal, other))).toBe('forbidden');
});

/** Each way access ends deletes the grant with an audit row, and restoring that access does not bring the grant back. */
const revocations: [
    string,
    string,
    (f: ReturnType<typeof fixture>) => void,
    ((f: ReturnType<typeof fixture>) => void) | null,
][] = [
    ['the owner withdraws it', 'owner', f => f.machines.revokeWorkspace(f.olga.principal, f.machineId, f.bob.id), null],
    [
        'the machine is unshared',
        'unshared',
        f => f.machines.update(f.olga.principal, f.machineId, { teamId: null }, false),
        f => f.machines.update(f.olga.principal, f.machineId, { teamId: f.team.id }, false),
    ],
    [
        'a restriction excludes the member',
        'access-removed',
        f => f.machines.update(f.olga.principal, f.machineId, { allowedUserIds: [f.carol.id] }, false),
        f => f.machines.update(f.olga.principal, f.machineId, { allowedUserIds: null }, false),
    ],
    [
        'the member leaves the Organization',
        'membership-removed',
        f => f.store.setMembership(f.alice, f.team.id, f.bob.id, null),
        f => f.store.setMembership(f.admin, f.team.id, f.bob.id, 'member'),
    ],
    [
        "the member's account is disabled",
        'account-disabled',
        f => f.store.setUserDisabled(f.admin, f.bob.id, true),
        f => f.store.setUserDisabled(f.admin, f.bob.id, false),
    ],
    [
        "the owner's account is disabled",
        'account-disabled',
        f => f.store.setUserDisabled(f.admin, f.olga.id, true),
        f => f.store.setUserDisabled(f.admin, f.olga.id, false),
    ],
    [
        'the owner leaves the Organization',
        'membership-removed',
        f => f.store.setMembership(f.admin, f.team.id, f.olga.id, null),
        f => {
            f.store.setMembership(f.admin, f.team.id, f.olga.id, 'member');
            f.machines.update(f.olga.principal, f.machineId, { teamId: f.team.id }, false);
        },
    ],
];
for (const [name, reason, end, restore] of revocations)
    test(`a grant ends when ${name}, and restoring access does not restore it`, () => {
        const f = fixture();
        f.machines.grantWorkspace(f.olga.principal, f.machineId, f.bob.id, confirmed);
        f.machines.grantWorkspace(f.olga.principal, f.machineId, f.carol.id, confirmed);
        end(f);
        expect(['not_found', 'forbidden']).toContain(
            f.code(() => f.machines.authorizeWorkspace(f.bob.principal, f.machineId))
        );
        expect(f.audit('machine.workspace-revoked')).toContainEqual({
            userId: f.bob.id,
            teamId: f.team.id,
            detail: { machineId: f.machineId, reason },
        });
        restore?.(f);
        // Bob's scoped use comes back with the restored access; full trust does not.
        expect(f.machines.get(f.bob.principal, f.machineId, false).workspace).toEqual({ access: 'none' });
        expect(f.code(() => f.machines.authorizeWorkspace(f.bob.principal, f.machineId))).toBe('forbidden');
        expect(
            f.store.db.query('SELECT COUNT(*) AS n FROM machine_workspace_grants WHERE userId=?').get(f.bob.id)
        ).toEqual({ n: 0 });
        // Only an explicit new grant trusts the member again.
        const again = f.machines.grantWorkspace(f.olga.principal, f.machineId, f.bob.id, confirmed);
        expect(f.machines.authorizeWorkspace(f.bob.principal, f.machineId)).toMatchObject({ access: 'granted' });
        expect(again.teamId).toBe(f.team.id);
    });

test('withdrawing is owner-only and idempotent, and leaves other members and scoped grants alone', () => {
    const f = fixture();
    f.machines.grantWorkspace(f.olga.principal, f.machineId, f.bob.id, confirmed);
    f.machines.grantWorkspace(f.olga.principal, f.machineId, f.carol.id, confirmed);
    expect(f.code(() => f.machines.revokeWorkspace(f.admin, f.machineId, f.bob.id))).toBe('forbidden');
    expect(f.code(() => f.machines.revokeWorkspace(f.bob.principal, f.machineId, f.carol.id))).toBe('forbidden');
    expect(f.code(() => f.machines.revokeWorkspace(f.eve.principal, f.machineId, f.bob.id))).toBe('not_found');
    f.machines.revokeWorkspace(f.olga.principal, f.machineId, f.bob.id);
    f.machines.revokeWorkspace(f.olga.principal, f.machineId, f.bob.id);
    expect(f.audit('machine.workspace-revoked')).toHaveLength(1);
    expect(f.machines.authorizeWorkspace(f.carol.principal, f.machineId)).toMatchObject({ access: 'granted' });
    expect(f.machines.get(f.olga.principal, f.machineId, false).spaceIds).toEqual([f.space.id]);
    expect(
        f.machines.createRequest(f.bob.principal, f.machineId, { requestId: 'ping-2', op: 'machine.ping' }).state
    ).toBe('pending');
});

test('unpairing deletes every grant; the machine paired again is the owner’s alone', () => {
    const f = fixture();
    f.machines.grantWorkspace(f.olga.principal, f.machineId, f.bob.id, confirmed);
    f.machines.revoke(f.olga.principal, f.machineId);
    expect(f.audit('machine.workspace-revoked')).toEqual([
        { userId: f.bob.id, teamId: f.team.id, detail: { machineId: f.machineId, reason: 'machine-removed' } },
    ]);
    const again = f.pair('box');
    expect(again).toBe(f.machineId);
    expect(f.machines.authorizeWorkspace(f.olga.principal, again)).toMatchObject({ access: 'owner' });
    expect(f.code(() => f.machines.authorizeWorkspace(f.bob.principal, again))).toBe('not_found');
    expect(f.machines.get(f.olga.principal, again, false).workspace).toEqual({ access: 'owner', grants: [] });
});

test('the grant routes answer over HTTP with the same rules', async () => {
    const f = fixture();
    const server = startBackend(f.store, {});
    cleanup.push(() => server.stop(true));
    const call = async (token: string, method: string, path: string, body?: unknown) => {
        const response = await fetch(`http://127.0.0.1:${server.port}/v1/${path}`, {
            method,
            headers: {
                authorization: `Bearer ${token}`,
                'x-clowdy-backend-protocol': '1',
                'content-type': 'application/json',
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: response.status, body: await response.json().catch(() => null) };
    };
    const route = `machines/${f.machineId}/workspace-grants/${f.bob.id}`;
    expect((await call(f.bob.token, 'PUT', route, confirmed)).status).toBe(403);
    expect((await call(f.olga.token, 'PUT', route, {})).status).toBe(400);
    const granted = await call(f.olga.token, 'PUT', route, confirmed);
    expect(granted).toMatchObject({ status: 200, body: { userId: f.bob.id, teamId: f.team.id } });
    expect((await call(f.bob.token, 'GET', `machines/${f.machineId}`)).body.workspace).toEqual({ access: 'granted' });
    expect((await call(f.bob.token, 'DELETE', route)).status).toBe(403);
    expect(await call(f.olga.token, 'DELETE', route)).toEqual({ status: 200, body: { ok: true } });
    expect((await call(f.bob.token, 'GET', `machines/${f.machineId}`)).body.workspace).toEqual({ access: 'none' });
    expect((await call(f.olga.token, 'GET', `machines/${f.machineId}`)).body.workspace).toEqual({
        access: 'owner',
        grants: [],
    });
});
