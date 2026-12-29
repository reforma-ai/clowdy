import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BackendClientTrust } from '../src/backend/clientTrust';
import { BackendMachines } from '../src/backend/machines';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';

import type { BackendPrincipal } from '@clowdy/protocol';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});
/**
 * Alice administers the Organization; Olga, a plain member, owns the machines; Bob and Carol are members; Eve belongs to another
 * Organization. Every machine belongs strictly to its owner.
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
        const { machine, credential } = await store.db.write(tx =>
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
        return { id: machine.id, token: credential.token };
    };
    const paired = await pair('box');
    const machineId = paired.id;
    const machineToken = paired.token;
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
        machineToken,
        pair: async (key: string) => (await pair(key)).id,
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
        close,
    };
}
test('an active owner has full workspace access to their own machine, while every other user gets not_found', async () => {
    const f = await fixture();
    expect(await f.store.db.write(tx => f.machines.authorizeWorkspace(tx, f.olga.principal, f.machineId))).toEqual({
        machineId: f.machineId,
        ownerUserId: f.olga.id,
        userId: f.olga.id,
        access: 'owner',
        usableTeamIds: 'all',
    });
    expect((await f.store.db.write(tx => f.machines.get(tx, f.olga.principal, f.machineId, false))).workspace).toEqual({
        access: 'owner',
    });
    // Same-organization members, organization admins, and outsiders all get not_found.
    for (const nonOwner of [f.bob.principal, f.carol.principal, f.alice, f.eve.principal]) {
        expect(await f.store.db.read(tx => f.machines.list(tx, nonOwner, () => false))).toEqual([]);
        expect(
            await f.code(async () => await f.store.db.write(tx => f.machines.get(tx, nonOwner, f.machineId, false)))
        ).toBe('not_found');
        expect(
            await f.code(
                async () => await f.store.db.write(tx => f.machines.authorizeWorkspace(tx, nonOwner, f.machineId))
            )
        ).toBe('not_found');
        expect(
            await f.code(
                async () =>
                    await f.store.db.write(tx =>
                        f.machines.createRequest(tx, nonOwner, f.machineId, { requestId: 'ping-1', op: 'machine.ping' })
                    )
            )
        ).toBe('not_found');
    }
    // Server administrator and worker credentials have no workspace access either.
    expect(
        await f.code(async () => await f.store.db.write(tx => f.machines.authorizeWorkspace(tx, f.admin, f.machineId)))
    ).toBe('forbidden');
    expect(
        await f.code(
            async () =>
                await f.store.db.write(tx => f.machines.authorizeWorkspace(tx, f.worker(f.machineId), f.machineId))
        )
    ).toBe('forbidden');
    expect((await f.store.db.write(tx => f.machines.get(tx, f.admin, f.machineId, false))).workspace).toEqual({
        access: 'none',
    });
});
test('owner workspace access persists across a restart and stays isolated per machine', async () => {
    const f = await fixture();
    const other = await f.pair('other');
    await f.close();
    const reopened = await BackendStore.openSqlite(f.dir);
    cleanup.push(async () => await reopened.close());
    const machines = new BackendMachines(reopened);
    expect(await reopened.db.write(tx => machines.authorizeWorkspace(tx, f.olga.principal, f.machineId))).toEqual({
        machineId: f.machineId,
        ownerUserId: f.olga.id,
        userId: f.olga.id,
        access: 'owner',
        usableTeamIds: 'all',
    });
    expect(await reopened.db.write(tx => machines.authorizeWorkspace(tx, f.olga.principal, other))).toEqual({
        machineId: other,
        ownerUserId: f.olga.id,
        userId: f.olga.id,
        access: 'owner',
        usableTeamIds: 'all',
    });
    expect(
        await f.code(
            async () => await reopened.db.write(tx => machines.authorizeWorkspace(tx, f.bob.principal, f.machineId))
        )
    ).toBe('not_found');
});
test('disabling the owner suspends workspace access until the account is enabled again', async () => {
    const f = await fixture();
    await f.store.db.write(tx => f.store.setUserDisabled(tx, f.admin, f.olga.id, true));
    expect(
        await f.code(
            async () => await f.store.db.write(tx => f.machines.authorizeWorkspace(tx, f.olga.principal, f.machineId))
        )
    ).toBe('not_found');
    expect(await f.store.db.read(tx => f.machines.list(tx, f.olga.principal, () => false))).toEqual([]);
    await f.store.db.write(tx => f.store.setUserDisabled(tx, f.admin, f.olga.id, false));
    expect(
        await f.store.db.write(tx => f.machines.authorizeWorkspace(tx, f.olga.principal, f.machineId))
    ).toMatchObject({ access: 'owner' });
});
test('unpairing revokes workspace access; re-pairing restores owner-only access with the same machine ID', async () => {
    const f = await fixture();
    await f.store.db.write(tx => f.machines.revoke(tx, f.olga.principal, f.machineId));
    expect(
        await f.code(
            async () => await f.store.db.write(tx => f.machines.authorizeWorkspace(tx, f.olga.principal, f.machineId))
        )
    ).toBe('not_found');
    const again = await f.pair('box');
    expect(again).toBe(f.machineId);
    expect(await f.store.db.write(tx => f.machines.authorizeWorkspace(tx, f.olga.principal, again))).toMatchObject({
        access: 'owner',
        usableTeamIds: 'all',
    });
    expect(
        await f.code(
            async () => await f.store.db.write(tx => f.machines.authorizeWorkspace(tx, f.bob.principal, again))
        )
    ).toBe('not_found');
    expect((await f.store.db.write(tx => f.machines.get(tx, f.olga.principal, again, false))).workspace).toEqual({
        access: 'owner',
    });
});
test('HTTP workspace access requires owner + controllerRequired + approved client, and removed sharing routes return 404', async () => {
    const f = await fixture();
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
    // Before enabling remote control and client trust, remote workspace access is none for the owner; non-owners get 404.
    expect((await call(f.olga.token, 'GET', `machines/${f.machineId}`)).body.workspace).toEqual({ access: 'none' });
    expect((await call(f.bob.token, 'GET', `machines/${f.machineId}`)).status).toBe(404);
    await f.store.db.write(async tx => {
        await f.machines.update(tx, f.olga.principal, f.machineId, { controllerRequired: true }, false);
        const trust = new BackendClientTrust(f.store);
        const credentialId = await f.store.credentialId(tx, f.olga.token);
        const request = await trust.request(tx, f.olga.id, credentialId, { name: 'Olga desktop' });
        const code = await trust.physicalCode(tx, f.machineToken, request.id);
        expect(await trust.confirm(tx, f.olga.id, credentialId, request.id, code.code)).toBe(true);
    });
    expect((await call(f.olga.token, 'GET', `machines/${f.machineId}`)).body.workspace).toEqual({ access: 'owner' });
    // Turning remote control off revokes owner remote workspace access again.
    expect((await call(f.olga.token, 'PATCH', `machines/${f.machineId}`, { controllerRequired: false })).status).toBe(
        200
    );
    expect((await call(f.olga.token, 'GET', `machines/${f.machineId}`)).body.workspace).toEqual({ access: 'none' });
    // Removed workspace-grants and Space-grant endpoints answer 404.
    const grantRoute = `machines/${f.machineId}/workspace-grants/${f.bob.id}`;
    expect((await call(f.olga.token, 'PUT', grantRoute, {})).status).toBe(404);
    expect((await call(f.olga.token, 'DELETE', grantRoute)).status).toBe(404);
    expect((await call(f.olga.token, 'POST', `machines/${f.machineId}/spaces`, { spaceId: f.space.id })).status).toBe(
        404
    );
});
