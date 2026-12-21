import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKEND_WORKSPACE_CONFIRMATION } from '@clowdy/protocol';

import { BackendMachines } from '../src/backend/machines';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { confirmFixtureClient } from './backend-workspace-fixture';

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
async function fixture(dir = mkdtempSync(join(tmpdir(), 'clowdy-machine-workspace-'))) {
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = await BackendStore.openSqlite(dir);
    let closed = false;
    const close = async () => {
        if (!closed) {
            closed = true;
            await store.close();
        }
    };
    cleanup.push(close);
    const { admin, client: alice, user: aliceUser } = (await store.db.write(tx => store.bootstrap(tx)))!;
    const user = async (name: string) => await store.db.write(tx => store.createUser(tx, admin.principal, name));
    const olga = await user('Olga');
    const bob = await user('Bob');
    const carol = await user('Carol');
    const eve = await user('Eve');
    const team = await store.db.write(tx => store.createTeam(tx, admin.principal, 'Engineering', aliceUser.id));
    for (const member of [olga, bob, carol])
        await store.db.write(tx => store.setMembership(tx, admin.principal, team.id, member.user.id, 'member'));
    const elsewhere = await store.db.write(tx => store.createTeam(tx, admin.principal, 'Elsewhere', eve.user.id));
    const space = await store.db.write(tx => store.createSpace(tx, alice.principal, team.id, 'Clowdy'));
    const machines = new BackendMachines(store);
    const principal = (who: {
        credential: {
            principal: BackendPrincipal;
        };
    }) => who.credential.principal;
    const pair = async (key: string) => {
        const { code } = await store.db.write(tx => machines.createPairing(tx, principal(olga)));
        const { machine } = await store.db.write(tx =>
            machines.pair(tx, { code, machineKey: key, name: key, platform: 'linux', arch: 'x64' })
        );
        await store.db.write(tx =>
            machines.hello(tx, machine.id, {
                type: 'hello',
                platform: 'linux',
                arch: 'x64',
                capabilities: { version: '1', ops: ['machine.ping'] },
            })
        );
        return machine.id;
    };
    const machineId = await pair('box');
    await store.db.write(tx => machines.update(tx, principal(olga), machineId, { teamId: team.id }, false));
    await store.db.write(tx => machines.setSpaceGrant(tx, principal(olga), machineId, space.id, true));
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
        code: async (call: () => unknown) => {
            try {
                await call();
                return 'ok';
            } catch (error) {
                return (
                    (
                        error as {
                            code?: string;
                        }
                    ).code ?? String(error)
                );
            }
        },
        audit: async (action: string) =>
            (await store.db.read(tx => store.auditEvents(tx, admin.principal, {}))).events
                .filter(event => event.action === action)
                .map(({ userId, teamId, detail }) => ({ userId, teamId, detail })),
        close,
    };
}
test('an active owner has full access to their own machine; it stays private by default', async () => {
    const f = await fixture();
    const personal = await f.pair('personal');
    expect(await f.store.db.write(tx => f.machines.authorizeWorkspace(tx, f.olga.principal, personal))).toEqual({
        machineId: personal,
        ownerUserId: f.olga.id,
        userId: f.olga.id,
        access: 'owner',
    });
    expect((await f.store.db.write(tx => f.machines.get(tx, f.olga.principal, personal, false))).workspace).toEqual({
        access: 'owner',
        grants: [],
    });
    // A personal machine does not exist for anyone else, and no grant can be made on it.
    expect(
        await f.code(
            async () => await f.store.db.write(tx => f.machines.authorizeWorkspace(tx, f.bob.principal, personal))
        )
    ).toBe('not_found');
    expect(
        await f.code(
            async () =>
                await f.store.db.write(tx =>
                    f.machines.grantWorkspace(tx, f.olga.principal, personal, f.bob.id, confirmed)
                )
        )
    ).toBe('conflict');
});
test('the scoped team share and Space grants confer no workspace access and keep working as before', async () => {
    const f = await fixture();
    // Bob uses the shared machine exactly as before: he sees it and may send a user operation.
    const view = await f.store.db.write(tx => f.machines.get(tx, f.bob.principal, f.machineId, false));
    expect(view.workspace).toEqual({ access: 'none' });
    expect(view.allowedUserIds).toBeUndefined();
    expect(
        (
            await f.store.db.write(tx =>
                f.machines.createRequest(tx, f.bob.principal, f.machineId, { requestId: 'ping-1', op: 'machine.ping' })
            )
        ).state
    ).toBe('pending');
    // ...but the share does not reach the workspace, and neither do the server administrator nor a worker credential.
    expect(
        await f.code(
            async () => await f.store.db.write(tx => f.machines.authorizeWorkspace(tx, f.bob.principal, f.machineId))
        )
    ).toBe('forbidden');
    expect(
        await f.code(async () => await f.store.db.write(tx => f.machines.authorizeWorkspace(tx, f.admin, f.machineId)))
    ).toBe('forbidden');
    expect(
        await f.code(async () => await f.store.db.write(tx => f.machines.authorizeWorkspace(tx, f.alice, f.machineId)))
    ).toBe('forbidden');
    expect(
        await f.code(
            async () =>
                await f.store.db.write(tx => f.machines.authorizeWorkspace(tx, f.worker(f.machineId), f.machineId))
        )
    ).toBe('forbidden');
    expect(
        await f.code(
            async () => await f.store.db.write(tx => f.machines.authorizeWorkspace(tx, f.eve.principal, f.machineId))
        )
    ).toBe('not_found');
    expect({
        n: (await f.store.db.write(tx => f.machines.get(tx, f.olga.principal, f.machineId, false))).workspace!.grants!
            .length,
    }).toEqual({ n: 0 });
});
test('only the owner grants, after confirming the warning, and only to an active member allowed on the machine', async () => {
    const f = await fixture();
    const grant = async (actor: BackendPrincipal, userId: string, body: Record<string, unknown> = confirmed) =>
        await f.code(
            async () => await f.store.db.write(tx => f.machines.grantWorkspace(tx, actor, f.machineId, userId, body))
        );
    expect(await grant(f.olga.principal, f.bob.id, {})).toBe('invalid');
    expect(await grant(f.olga.principal, f.bob.id, { confirmation: 'yes' })).toBe('invalid');
    expect(await grant(f.admin, f.bob.id)).toBe('forbidden');
    expect(await grant(f.alice, f.bob.id)).toBe('forbidden');
    expect(await grant(f.carol.principal, f.bob.id)).toBe('forbidden');
    expect(await grant(f.bob.principal, f.bob.id)).toBe('forbidden');
    expect(await grant(f.eve.principal, f.bob.id)).toBe('not_found');
    expect(await grant(f.olga.principal, f.olga.id)).toBe('invalid');
    expect(await grant(f.olga.principal, f.eve.id)).toBe('invalid');
    expect(await grant(f.olga.principal, 'usr_unknown')).toBe('invalid');
    await f.store.db.write(tx =>
        f.machines.update(tx, f.olga.principal, f.machineId, { allowedUserIds: [f.bob.id] }, false)
    );
    expect(await grant(f.olga.principal, f.carol.id)).toBe('invalid');
    expect({
        n: (await f.store.db.write(tx => f.machines.get(tx, f.olga.principal, f.machineId, false))).workspace!.grants!
            .length,
    }).toEqual({ n: 0 });
    const made = await f.store.db.write(tx =>
        f.machines.grantWorkspace(tx, f.olga.principal, f.machineId, f.bob.id, confirmed)
    );
    expect(made).toEqual({
        userId: f.bob.id,
        teamId: f.team.id,
        grantedByUserId: f.olga.id,
        grantedAt: expect.any(Number),
        confirmation: BACKEND_WORKSPACE_CONFIRMATION,
    });
    // Granting again returns the same grant and records nothing new.
    expect(
        await f.store.db.write(tx => f.machines.grantWorkspace(tx, f.olga.principal, f.machineId, f.bob.id, confirmed))
    ).toEqual(made);
    expect(await f.audit('machine.workspace-granted')).toEqual([
        {
            userId: f.bob.id,
            teamId: f.team.id,
            detail: { machineId: f.machineId, confirmation: BACKEND_WORKSPACE_CONFIRMATION },
        },
    ]);
    expect(await f.store.db.write(tx => f.machines.authorizeWorkspace(tx, f.bob.principal, f.machineId))).toMatchObject(
        { access: 'granted' }
    );
    expect((await f.store.db.write(tx => f.machines.get(tx, f.bob.principal, f.machineId, false))).workspace).toEqual({
        access: 'granted',
    });
    expect((await f.store.db.write(tx => f.machines.get(tx, f.olga.principal, f.machineId, false))).workspace).toEqual({
        access: 'owner',
        grants: [made],
    });
    // The server administrator reads the grants but has no access through them.
    expect((await f.store.db.write(tx => f.machines.get(tx, f.admin, f.machineId, false))).workspace).toEqual({
        access: 'none',
        grants: [made],
    });
    expect(
        await f.code(
            async () => await f.store.db.write(tx => f.machines.authorizeWorkspace(tx, f.carol.principal, f.machineId))
        )
    ).toBe('not_found');
});
test('a grant persists across a restart and stays bound to its own machine', async () => {
    const f = await fixture();
    const other = await f.pair('other');
    await f.store.db.write(tx => f.machines.update(tx, f.olga.principal, other, { teamId: f.team.id }, false));
    await f.store.db.write(tx => f.machines.grantWorkspace(tx, f.olga.principal, f.machineId, f.bob.id, confirmed));
    expect(
        await f.code(
            async () => await f.store.db.write(tx => f.machines.authorizeWorkspace(tx, f.bob.principal, other))
        )
    ).toBe('forbidden');
    await f.close();
    const reopened = await BackendStore.openSqlite(f.dir);
    cleanup.push(async () => await reopened.close());
    const machines = new BackendMachines(reopened);
    expect(await reopened.db.write(tx => machines.authorizeWorkspace(tx, f.bob.principal, f.machineId))).toMatchObject({
        access: 'granted',
    });
    expect(
        await f.code(async () => await reopened.db.write(tx => machines.authorizeWorkspace(tx, f.bob.principal, other)))
    ).toBe('forbidden');
});
/** Each way access ends deletes the grant with an audit row, and restoring that access does not bring the grant back. */
const revocations: [
    string,
    string,
    (f: Awaited<ReturnType<typeof fixture>>) => Promise<unknown>,
    ((f: Awaited<ReturnType<typeof fixture>>) => Promise<unknown>) | null,
][] = [
    [
        'the owner withdraws it',
        'owner',
        async f =>
            await f.store.db.write(tx => f.machines.revokeWorkspace(tx, f.olga.principal, f.machineId, f.bob.id)),
        null,
    ],
    [
        'the machine is unshared',
        'unshared',
        async f =>
            await f.store.db.write(tx => f.machines.update(tx, f.olga.principal, f.machineId, { teamId: null }, false)),
        async f =>
            await f.store.db.write(tx =>
                f.machines.update(tx, f.olga.principal, f.machineId, { teamId: f.team.id }, false)
            ),
    ],
    [
        'a restriction excludes the member',
        'access-removed',
        async f =>
            await f.store.db.write(tx =>
                f.machines.update(tx, f.olga.principal, f.machineId, { allowedUserIds: [f.carol.id] }, false)
            ),
        async f =>
            await f.store.db.write(tx =>
                f.machines.update(tx, f.olga.principal, f.machineId, { allowedUserIds: null }, false)
            ),
    ],
    [
        'the member leaves the Organization',
        'membership-removed',
        async f => await f.store.db.write(tx => f.store.setMembership(tx, f.alice, f.team.id, f.bob.id, null)),
        async f => await f.store.db.write(tx => f.store.setMembership(tx, f.admin, f.team.id, f.bob.id, 'member')),
    ],
    [
        "the member's account is disabled",
        'account-disabled',
        async f => await f.store.db.write(tx => f.store.setUserDisabled(tx, f.admin, f.bob.id, true)),
        async f => await f.store.db.write(tx => f.store.setUserDisabled(tx, f.admin, f.bob.id, false)),
    ],
    [
        "the owner's account is disabled",
        'account-disabled',
        async f => await f.store.db.write(tx => f.store.setUserDisabled(tx, f.admin, f.olga.id, true)),
        async f => await f.store.db.write(tx => f.store.setUserDisabled(tx, f.admin, f.olga.id, false)),
    ],
    [
        'the owner leaves the Organization',
        'membership-removed',
        async f => await f.store.db.write(tx => f.store.setMembership(tx, f.admin, f.team.id, f.olga.id, null)),
        async f => {
            await f.store.db.write(tx => f.store.setMembership(tx, f.admin, f.team.id, f.olga.id, 'member'));
            await f.store.db.write(tx =>
                f.machines.update(tx, f.olga.principal, f.machineId, { teamId: f.team.id }, false)
            );
        },
    ],
];
for (const [name, reason, end, restore] of revocations)
    test(`a grant ends when ${name}, and restoring access does not restore it`, async () => {
        const f = await fixture();
        await f.store.db.write(tx => f.machines.grantWorkspace(tx, f.olga.principal, f.machineId, f.bob.id, confirmed));
        await f.store.db.write(tx =>
            f.machines.grantWorkspace(tx, f.olga.principal, f.machineId, f.carol.id, confirmed)
        );
        await end(f);
        expect(['not_found', 'forbidden']).toContain(
            await f.code(
                async () =>
                    await f.store.db.write(tx => f.machines.authorizeWorkspace(tx, f.bob.principal, f.machineId))
            )
        );
        expect(await f.audit('machine.workspace-revoked')).toContainEqual({
            userId: f.bob.id,
            teamId: f.team.id,
            detail: { machineId: f.machineId, reason },
        });
        await restore?.(f);
        // Bob's scoped use comes back with the restored access; full trust does not.
        expect(
            (await f.store.db.write(tx => f.machines.get(tx, f.bob.principal, f.machineId, false))).workspace
        ).toEqual({ access: 'none' });
        expect(
            await f.code(
                async () =>
                    await f.store.db.write(tx => f.machines.authorizeWorkspace(tx, f.bob.principal, f.machineId))
            )
        ).toBe('forbidden');
        expect({
            n: (
                await f.store.db.write(tx => f.machines.get(tx, f.olga.principal, f.machineId, false))
            ).workspace!.grants!.filter(g => g.userId === f.bob.id).length,
        }).toEqual({ n: 0 });
        // Only an explicit new grant trusts the member again.
        const again = await f.store.db.write(tx =>
            f.machines.grantWorkspace(tx, f.olga.principal, f.machineId, f.bob.id, confirmed)
        );
        expect(
            await f.store.db.write(tx => f.machines.authorizeWorkspace(tx, f.bob.principal, f.machineId))
        ).toMatchObject({ access: 'granted' });
        expect(again.teamId).toBe(f.team.id);
    });
test('withdrawing is owner-only and idempotent, and leaves other members and scoped grants alone', async () => {
    const f = await fixture();
    await f.store.db.write(tx => f.machines.grantWorkspace(tx, f.olga.principal, f.machineId, f.bob.id, confirmed));
    await f.store.db.write(tx => f.machines.grantWorkspace(tx, f.olga.principal, f.machineId, f.carol.id, confirmed));
    expect(
        await f.code(
            async () => await f.store.db.write(tx => f.machines.revokeWorkspace(tx, f.admin, f.machineId, f.bob.id))
        )
    ).toBe('forbidden');
    expect(
        await f.code(
            async () =>
                await f.store.db.write(tx => f.machines.revokeWorkspace(tx, f.bob.principal, f.machineId, f.carol.id))
        )
    ).toBe('forbidden');
    expect(
        await f.code(
            async () =>
                await f.store.db.write(tx => f.machines.revokeWorkspace(tx, f.eve.principal, f.machineId, f.bob.id))
        )
    ).toBe('not_found');
    await f.store.db.write(tx => f.machines.revokeWorkspace(tx, f.olga.principal, f.machineId, f.bob.id));
    await f.store.db.write(tx => f.machines.revokeWorkspace(tx, f.olga.principal, f.machineId, f.bob.id));
    expect(await f.audit('machine.workspace-revoked')).toHaveLength(1);
    expect(
        await f.store.db.write(tx => f.machines.authorizeWorkspace(tx, f.carol.principal, f.machineId))
    ).toMatchObject({ access: 'granted' });
    expect((await f.store.db.write(tx => f.machines.get(tx, f.olga.principal, f.machineId, false))).spaceIds).toEqual([
        f.space.id,
    ]);
    expect(
        (
            await f.store.db.write(tx =>
                f.machines.createRequest(tx, f.bob.principal, f.machineId, { requestId: 'ping-2', op: 'machine.ping' })
            )
        ).state
    ).toBe('pending');
});
test('unpairing deletes every grant; the machine paired again is the owner’s alone', async () => {
    const f = await fixture();
    await f.store.db.write(tx => f.machines.grantWorkspace(tx, f.olga.principal, f.machineId, f.bob.id, confirmed));
    await f.store.db.write(tx => f.machines.revoke(tx, f.olga.principal, f.machineId));
    expect(await f.audit('machine.workspace-revoked')).toEqual([
        { userId: f.bob.id, teamId: f.team.id, detail: { machineId: f.machineId, reason: 'machine-removed' } },
    ]);
    const again = await f.pair('box');
    expect(again).toBe(f.machineId);
    expect(await f.store.db.write(tx => f.machines.authorizeWorkspace(tx, f.olga.principal, again))).toMatchObject({
        access: 'owner',
    });
    expect(
        await f.code(
            async () => await f.store.db.write(tx => f.machines.authorizeWorkspace(tx, f.bob.principal, again))
        )
    ).toBe('not_found');
    expect((await f.store.db.write(tx => f.machines.get(tx, f.olga.principal, again, false))).workspace).toEqual({
        access: 'owner',
        grants: [],
    });
});
test('the grant routes answer over HTTP with the same rules', async () => {
    const f = await fixture();
    await confirmFixtureClient(f, f.bob.token);
    await f.store.db.write(tx =>
        f.machines.update(tx, f.olga.principal, f.machineId, { controllerRequired: true }, false)
    );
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
    expect((await await call(f.bob.token, 'PUT', route, confirmed)).status).toBe(403);
    expect((await await call(f.olga.token, 'PUT', route, {})).status).toBe(400);
    const granted = await await call(f.olga.token, 'PUT', route, confirmed);
    expect(granted).toMatchObject({ status: 200, body: { userId: f.bob.id, teamId: f.team.id } });
    expect((await await call(f.bob.token, 'GET', `machines/${f.machineId}`)).body.workspace).toEqual({
        access: 'granted',
    });
    expect((await await call(f.bob.token, 'DELETE', route)).status).toBe(403);
    expect(await await call(f.olga.token, 'DELETE', route)).toEqual({ status: 200, body: { ok: true } });
    expect((await await call(f.bob.token, 'GET', `machines/${f.machineId}`)).body.workspace).toEqual({
        access: 'none',
    });
    expect((await await call(f.olga.token, 'GET', `machines/${f.machineId}`)).body.workspace).toEqual({
        access: 'none',
        grants: [],
    });
});
