import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import {
    BACKEND_WORKSPACE_LIVE_OPERATIONS,
    INTERACTIVE_SUBPROTOCOL,
    WORKSPACE_CONTRACT_REVISION,
} from '@clowdy/protocol';

import { BackendClientTrust } from '../src/backend/clientTrust';
import { BackendGitHub } from '../src/backend/github';
import { BackendMachines } from '../src/backend/machines';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { BackendTasks } from '../src/backend/tasks';
import { assertChatOwner } from '../src/backend/tasks/context';
import { BackendDaemonTunnel } from '../src/backend/workspace/tunnel';
import { cleanup, closeFixtures, confirmFixtureClient, fixture } from './backend-workspace-fixture';
import { openFolder } from './fs-helpers';
import { cleanTempDirs, tempDir, waitFor } from './helpers';

import type { BackendMachineView, BackendOrganizationMachineView, BackendResourceAccessMode } from '@clowdy/protocol';
import type { TeamGitHubIssuer } from '../src/backend/github';
import type { BackendServeOptions } from '../src/backend/server';
import type { TunnelPeer } from '../src/backend/workspace/authorization';

afterAll(cleanTempDirs);
afterEach(closeFixtures);

async function sharedFixture(options: BackendServeOptions = {}) {
    const store = await BackendStore.openSqlite(tempDir('backend-shared-machines-'));
    cleanup.push(() => store.close());
    const machines = new BackendMachines(store);
    const setup = await store.db.write(async tx => {
        const { admin } = (await store.bootstrap(tx))!;
        const alice = await store.createUser(tx, admin.principal, 'Alice');
        const bob = await store.createUser(tx, admin.principal, 'Bob');
        const carol = await store.createUser(tx, admin.principal, 'Carol');
        const outsider = await store.createUser(tx, admin.principal, 'Outsider');
        const orgA = await store.createTeam(tx, admin.principal, 'A', alice.user.id);
        const orgB = await store.createTeam(tx, admin.principal, 'B', alice.user.id);
        const orgC = await store.createTeam(tx, admin.principal, 'C', bob.user.id);
        await store.setMembership(tx, admin.principal, orgA.id, carol.user.id, 'admin');
        await store.setMembership(tx, admin.principal, orgA.id, bob.user.id, 'member');
        await store.setMembership(tx, admin.principal, orgB.id, bob.user.id, 'member');
        const spaceA = await store.createSpace(tx, alice.credential.principal, orgA.id, 'A');
        const spaceB = await store.createSpace(tx, alice.credential.principal, orgB.id, 'B');
        const spaceC = await store.createSpace(tx, bob.credential.principal, orgC.id, 'C');
        const personalTeam = await store.ensurePersonalOrganization(tx, bob.user.id);
        const personal = await store.createSpace(tx, bob.credential.principal, personalTeam, 'Personal', {
            personal: true,
        });
        const pairing = await machines.createPairing(tx, alice.credential.principal);
        const paired = await machines.pair(tx, {
            code: pairing.code,
            machineKey: crypto.randomUUID(),
            name: 'Shared host',
            platform: 'linux',
            arch: 'x64',
            remoteAccess: true,
        });
        return {
            admin,
            alice,
            bob,
            carol,
            outsider,
            orgA,
            orgB,
            orgC,
            spaceA,
            spaceB,
            spaceC,
            personalTeam,
            personal,
            paired,
        };
    });
    const server = startBackend(store, { ...options, port: 0 });
    cleanup.push(() => server.stop(true));
    async function call<T = Record<string, unknown>>(token: string, method: string, path: string, body?: unknown) {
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
    }
    const share = (teamId: string, mode: BackendResourceAccessMode = 'all', userIds?: string[]) =>
        store.db.write(tx =>
            store.resourceAccess.setAccess(
                tx,
                setup.alice.credential.principal,
                teamId,
                'machine',
                setup.paired.machine.id,
                {
                    mode,
                    ...(userIds && { userIds }),
                }
            )
        );
    return {
        ...setup,
        store,
        machines,
        call,
        share,
        machine: setup.paired.machine,
        worker: setup.paired.credential.principal,
    };
}

type SharedFixture = Awaited<ReturnType<typeof sharedFixture>>;

async function rawTunnel(f: SharedFixture) {
    await confirmFixtureClient(f, f.bob.credential.token);
    const tunnel = new BackendDaemonTunnel(f.store, f.machines);
    cleanup.push(() => tunnel.stop());
    const sent: Record<string, unknown>[] = [];
    const peer = {
        data: { workspaceToken: f.paired.credential.token, machineId: f.machine.id, ready: false },
        send(raw: string | Uint8Array) {
            if (typeof raw === 'string') sent.push(JSON.parse(raw));
            return 1;
        },
        close() {},
    } as unknown as TunnelPeer;
    tunnel.open(peer);
    tunnel.message(
        peer,
        JSON.stringify({
            type: 'ready',
            backendId: f.store.backendId,
            machineId: f.machine.id,
            operations: BACKEND_WORKSPACE_LIVE_OPERATIONS,
            workspaceRevision: WORKSPACE_CONTRACT_REVISION,
        })
    );
    await waitFor(() => peer.data.ready, 'shared tunnel ready');
    const pending = tunnel.request(
        f.bob.credential.token,
        f.machine.id,
        new Request('http://127.0.0.1/v1/snapshot'),
        'snapshot',
        '',
        () => {}
    );
    void pending.catch(() => {});
    await waitFor(() => sent.some(frame => frame.type === 'request'), 'shared request forwarded');
    const request = sent.find(frame => frame.type === 'request')!;
    return { tunnel, peer, sent, pending, request };
}

describe('shared machine usage and visibility', () => {
    test.each([
        { mode: 'automations', admin: false, member: false },
        { mode: 'members', admin: true, member: true },
        { mode: 'all', admin: true, member: true },
        { mode: 'selected', admin: false, member: true },
    ] as const)('$mode drives the machine directory independently of organization management', async row => {
        const f = await sharedFixture();
        await f.share(f.orgA.id, row.mode, row.mode === 'selected' ? [f.bob.user.id] : undefined);
        const owner = await f.call<BackendMachineView[]>(f.alice.credential.token, 'GET', 'machines');
        const admin = await f.call<BackendMachineView[]>(f.carol.credential.token, 'GET', 'machines');
        const member = await f.call<BackendMachineView[]>(f.bob.credential.token, 'GET', 'machines');
        expect({
            owner: owner.body.some(machine => machine.id === f.machine.id),
            admin: admin.body.some(machine => machine.id === f.machine.id),
            member: member.body.some(machine => machine.id === f.machine.id),
        }).toEqual({ owner: true, admin: row.admin, member: row.member });
    });

    test('multi-organization usage is sorted and members see only their authorized shares', async () => {
        const f = await sharedFixture();
        await f.share(f.orgB.id, 'selected', [f.bob.user.id]);
        await f.share(f.orgA.id, 'automations');
        await confirmFixtureClient(f, f.bob.credential.token);
        const member = await f.call<BackendMachineView>(f.bob.credential.token, 'GET', `machines/${f.machine.id}`);
        const owner = await f.call<BackendMachineView>(f.alice.credential.token, 'GET', `machines/${f.machine.id}`);
        expect(member.status).toBe(200);
        expect(member.body).toMatchObject({
            ownerName: 'Alice',
            accountEnabled: true,
            workspace: { access: 'member' },
            usableTeamIds: [f.orgB.id],
            organizationShares: [{ teamId: f.orgB.id, mode: 'selected', userIds: [], canUse: true, canManage: false }],
        });
        expect(member.body).not.toHaveProperty('controllers');
        expect(owner.body.organizationShares).toHaveLength(2);
        expect(owner.body.organizationShares!.find(share => share.teamId === f.orgB.id)?.userIds).toEqual([
            f.bob.user.id,
        ]);
        await f.share(f.orgA.id, 'all');
        const both = await f.call<BackendMachineView>(f.bob.credential.token, 'GET', `machines/${f.machine.id}`);
        expect(both.body.usableTeamIds).toEqual([f.orgA.id, f.orgB.id].sort());
    });

    test('organization admins can manage a machine they cannot use without learning unrelated shares', async () => {
        const f = await sharedFixture();
        await f.share(f.orgA.id, 'selected', [f.bob.user.id]);
        await f.share(f.orgB.id, 'all');
        const admin = await f.call<BackendOrganizationMachineView[]>(
            f.carol.credential.token,
            'GET',
            `organizations/${f.orgA.id}/machines`
        );
        expect(admin.status).toBe(200);
        expect(admin.body).toMatchObject([
            {
                id: f.machine.id,
                ownerName: 'Alice',
                online: false,
                controllerRequired: true,
                accountEnabled: true,
                share: {
                    teamId: f.orgA.id,
                    mode: 'selected',
                    userIds: [f.bob.user.id],
                    canUse: false,
                    canManage: true,
                },
                organizationShares: [{ teamId: f.orgA.id }],
            },
        ]);
        expect(admin.body[0]).not.toHaveProperty('controllers');
        const direct = await f.call(f.carol.credential.token, 'GET', `machines/${f.machine.id}`);
        expect(direct.status).toBe(404);
        const member = await f.call<BackendOrganizationMachineView[]>(
            f.bob.credential.token,
            'GET',
            `organizations/${f.orgA.id}/machines`
        );
        expect(member.body[0]?.share).toEqual({
            teamId: f.orgA.id,
            mode: 'selected',
            userIds: [],
            canUse: true,
            canManage: false,
        });
    });

    test('organization lists hide denied machines, reject outsiders, and leave Personal empty', async () => {
        const f = await sharedFixture();
        await f.share(f.orgA.id, 'automations');
        expect(
            await f.call<BackendOrganizationMachineView[]>(
                f.bob.credential.token,
                'GET',
                `organizations/${f.orgA.id}/machines`
            )
        ).toEqual({
            status: 200,
            body: [],
        });
        expect((await f.call(f.outsider.credential.token, 'GET', `organizations/${f.orgA.id}/machines`)).status).toBe(
            403
        );
        expect(
            await f.call<BackendOrganizationMachineView[]>(
                f.bob.credential.token,
                'GET',
                `organizations/${f.personalTeam}/machines`
            )
        ).toEqual({
            status: 200,
            body: [],
        });
        const backendAdmin = await f.call<BackendOrganizationMachineView[]>(
            f.admin.token,
            'GET',
            `organizations/${f.orgA.id}/machines`
        );
        expect(backendAdmin.body[0]?.share.canManage).toBe(true);
    });

    test.each([{ account: 'alice' }, { account: 'bob' }] as const)(
        'remote workspace requires client trust and enabled remote access for $account',
        async ({ account }) => {
            const f = await sharedFixture();
            await f.share(f.orgA.id);
            const client = f[account];
            const get = () => f.call<BackendMachineView>(client.credential.token, 'GET', `machines/${f.machine.id}`);
            expect((await get()).body.workspace?.access).toBe('none');
            if (account === 'alice') {
                await f.store.db.write(async tx => {
                    const trust = new BackendClientTrust(f.store);
                    const id = await f.store.credentialId(tx, client.credential.token);
                    const request = await trust.request(tx, client.user.id, id);
                    const code = await trust.physicalCode(tx, f.paired.credential.token, request.id);
                    expect(await trust.confirm(tx, client.user.id, id, request.id, code.code)).toBe(true);
                });
            } else {
                await confirmFixtureClient(f, client.credential.token);
            }
            expect((await get()).body.workspace?.access).toBe(account === 'alice' ? 'owner' : 'member');
            await f.store.db.write(tx =>
                f.machines.update(tx, f.alice.credential.principal, f.machine.id, { controllerRequired: false }, false)
            );
            expect(
                await f.store.db.read(tx => f.store.resourceAccess.listSharesForResource(tx, 'machine', f.machine.id))
            ).toEqual([]);
            if (account === 'alice') {
                expect((await get()).body.workspace?.access).toBe('none');
                const internal = await f.store.db.write(tx =>
                    f.machines.authorizeWorkspace(tx, client.credential.principal, f.machine.id)
                );
                expect(internal.access).toBe('owner');
            } else {
                expect((await get()).status).toBe(404);
                await expect(
                    f.store.db.write(tx => f.machines.authorizeWorkspace(tx, client.credential.principal, f.machine.id))
                ).rejects.toMatchObject({ code: 'not_found' });
            }
            await f.store.db.write(tx =>
                f.machines.update(tx, f.alice.credential.principal, f.machine.id, { controllerRequired: true }, false)
            );
            expect((await get()).status).toBe(account === 'alice' ? 200 : 404);
            expect(
                await f.store.db.read(tx => f.store.resourceAccess.listSharesForResource(tx, 'machine', f.machine.id))
            ).toEqual([]);
        }
    );

    test.each([
        { method: 'PATCH', body: { name: 'Stolen' } },
        { method: 'DELETE', body: undefined },
    ])('members cannot $method an owned machine', async ({ method, body }) => {
        const f = await sharedFixture();
        await f.share(f.orgA.id);
        expect((await f.call(f.bob.credential.token, method, `machines/${f.machine.id}`, body)).status).toBe(404);
        const owner = await f.call<BackendMachineView>(f.alice.credential.token, 'GET', `machines/${f.machine.id}`);
        expect({ status: owner.status, name: owner.body.name }).toEqual({ status: 200, name: 'Shared host' });
    });
});

describe('account machine preferences', () => {
    test('a preference belongs only to the caller and does not revoke shared workspace authority', async () => {
        const f = await sharedFixture();
        await f.share(f.orgA.id);
        await confirmFixtureClient(f, f.bob.credential.token);
        const changed = await f.call<BackendMachineView>(
            f.bob.credential.token,
            'PUT',
            `machines/${f.machine.id}/account-preference`,
            { enabled: false }
        );
        const owner = await f.call<BackendMachineView>(f.alice.credential.token, 'GET', `machines/${f.machine.id}`);
        const member = await f.call<BackendMachineView>(f.bob.credential.token, 'GET', `machines/${f.machine.id}`);
        expect({
            changed: changed.body.accountEnabled,
            member: member.body.accountEnabled,
            owner: owner.body.accountEnabled,
            access: member.body.workspace?.access,
        }).toEqual({ changed: false, member: false, owner: true, access: 'member' });
        const enabled = await f.call<BackendMachineView>(
            f.bob.credential.token,
            'PUT',
            `machines/${f.machine.id}/account-preference`,
            { enabled: true }
        );
        expect(enabled.body.accountEnabled).toBe(true);
    });

    test('an organization admin can mute a managed machine without usage access, outsiders cannot', async () => {
        const f = await sharedFixture();
        await f.share(f.orgA.id, 'automations');
        const admin = await f.call<BackendMachineView>(
            f.carol.credential.token,
            'PUT',
            `machines/${f.machine.id}/account-preference`,
            { enabled: false }
        );
        expect({ status: admin.status, enabled: admin.body.accountEnabled }).toEqual({ status: 200, enabled: false });
        expect(
            (
                await f.call(f.outsider.credential.token, 'PUT', `machines/${f.machine.id}/account-preference`, {
                    enabled: false,
                })
            ).status
        ).toBe(404);
    });

    test.each([{ enabled: 'false' }, { enabled: false, userId: 'other-account' }])(
        'strict input rejects $enabled and extra fields',
        async body => {
            const f = await sharedFixture();
            expect(
                (await f.call(f.alice.credential.token, 'PUT', `machines/${f.machine.id}/account-preference`, body))
                    .status
            ).toBe(400);
            const owner = await f.call<BackendMachineView>(f.alice.credential.token, 'GET', `machines/${f.machine.id}`);
            expect(owner.body.accountEnabled).toBe(true);
        }
    );
});

describe('Space execution and membership cleanup', () => {
    test('a shared worker serves allowed organization Spaces after owner demotion but rejects acting across organizations', async () => {
        const f = await sharedFixture();
        await f.share(f.orgA.id);
        await f.store.db.write(tx =>
            f.store.setMembership(tx, f.carol.credential.principal, f.orgA.id, f.alice.user.id, {
                role: 'member',
                spaceAccess: 'selected',
                spaceIds: [],
            })
        );
        const resolved = await f.store.db.read(tx => f.store.spaceFor(tx, f.worker, f.spaceA.id));
        expect(resolved.space.id).toBe(f.spaceA.id);
        await f.store.db.read(tx => assertChatOwner(f.store, f.machines, tx, f.machine.id, f.bob.user.id, f.spaceA.id));
        await expect(
            f.store.db.read(tx => assertChatOwner(f.store, f.machines, tx, f.machine.id, f.bob.user.id, f.spaceC.id))
        ).rejects.toMatchObject({ code: 'forbidden' });
        await expect(
            f.store.db.read(tx => assertChatOwner(f.store, f.machines, tx, f.machine.id, f.bob.user.id, f.personal.id))
        ).rejects.toMatchObject({ code: 'forbidden' });
        const shares = await f.store.db.read(tx =>
            f.store.resourceAccess.listSharesForResource(tx, 'machine', f.machine.id)
        );
        expect(shares.map(share => share.teamId)).toEqual([f.orgA.id]);
    });

    test('removing the machine owner detaches only that organization and releases its live task claims', async () => {
        const f = await sharedFixture();
        await f.share(f.orgA.id);
        await f.share(f.orgB.id);
        const tasks = new BackendTasks(f.store);
        const task = await f.store.db.write(tx =>
            tasks.create(tx, f.bob.credential.principal, f.spaceA.id, { title: 'Shared work' })
        );
        await f.store.db.write(tx =>
            tasks.registerMachineChat(tx, f.worker, f.spaceA.id, 'shared-chat', {}, { ownerUserId: f.bob.user.id })
        );
        await f.store.db.write(tx =>
            tasks.claim(tx, f.worker, f.spaceA.id, task.id, { chatId: 'shared-chat', ownerUserId: f.bob.user.id })
        );
        await f.store.db.write(tx =>
            f.store.setMembership(tx, f.carol.credential.principal, f.orgA.id, f.alice.user.id, null)
        );
        const shares = await f.store.db.read(tx =>
            f.store.resourceAccess.listSharesForResource(tx, 'machine', f.machine.id)
        );
        expect(shares.map(share => share.teamId)).toEqual([f.orgB.id]);
        expect(
            (await f.store.db.write(tx => tasks.detail(tx, f.carol.credential.principal, f.spaceA.id, task.id))).task
                .claim
        ).toBeNull();
        await expect(f.store.db.read(tx => f.store.spaceFor(tx, f.worker, f.spaceA.id))).rejects.toMatchObject({
            code: 'forbidden',
        });
    });

    test('removal clears selected grants so rejoining does not restore machine usage', async () => {
        const f = await sharedFixture();
        await f.share(f.orgA.id, 'selected', [f.bob.user.id]);
        await f.store.db.write(tx => f.store.setMembership(tx, f.admin.principal, f.orgA.id, f.bob.user.id, null));
        await f.store.db.write(tx => f.store.setMembership(tx, f.admin.principal, f.orgA.id, f.bob.user.id, 'member'));
        const access = await f.store.db.read(tx =>
            f.store.resourceAccess.getAccess(tx, f.alice.credential.principal, f.orgA.id, 'machine', f.machine.id)
        );
        expect(access.userIds).toEqual([]);
        expect((await f.call(f.bob.credential.token, 'GET', `machines/${f.machine.id}`)).status).toBe(404);
    });

    test('disabled owners deny shared callers and workers', async () => {
        const f = await sharedFixture();
        await f.share(f.orgA.id);
        await f.store.db.write(tx => f.store.setMembership(tx, f.admin.principal, f.orgB.id, f.carol.user.id, 'admin'));
        await f.store.db.write(tx => f.store.setUserDisabled(tx, f.admin.principal, f.alice.user.id, true));
        expect((await f.call(f.bob.credential.token, 'GET', `machines/${f.machine.id}`)).status).toBe(404);
        await expect(f.store.db.read(tx => f.store.spaceFor(tx, f.worker, f.spaceA.id))).rejects.toMatchObject({
            code: 'forbidden',
        });
    });

    test('machine revocation removes all organization attachments and account preferences', async () => {
        const f = await sharedFixture();
        await f.share(f.orgA.id);
        await f.call(f.bob.credential.token, 'PUT', `machines/${f.machine.id}/account-preference`, { enabled: false });
        expect((await f.call(f.alice.credential.token, 'DELETE', `machines/${f.machine.id}`)).status).toBe(200);
        expect(
            await f.store.db.read(tx => f.store.resourceAccess.listSharesForResource(tx, 'machine', f.machine.id))
        ).toEqual([]);
        expect(
            await f.store.db.read(tx =>
                tx.one('SELECT 1 FROM user_machine_preferences WHERE "machineId"=$1', [f.machine.id])
            )
        ).toBeNull();
    });
});

describe('shared workspace tunnel isolation and revocation', () => {
    test('tunnel actors include only accessible Spaces in organizations that grant machine usage', async () => {
        const f = await sharedFixture();
        await f.share(f.orgA.id);
        const live = await rawTunnel(f);
        expect(live.request.actor).toMatchObject({ userId: f.bob.user.id, owner: false, spaceIds: [f.spaceA.id] });
        await live.tunnel.stop();
        await expect(live.pending).rejects.toMatchObject({ code: 'conflict' });
    });

    test.each([
        { change: 'resource access' },
        { change: 'selected Spaces' },
        { change: 'selected Space list' },
        { change: 'admin demotion' },
    ] as const)('$change changes revoke a live request even when some machine access remains', async ({ change }) => {
        const f = await sharedFixture();
        await f.share(f.orgA.id);
        await f.share(f.orgB.id);
        if (change === 'admin demotion')
            await f.store.db.write(tx =>
                f.store.setMembership(tx, f.admin.principal, f.orgA.id, f.bob.user.id, 'admin')
            );
        if (change === 'selected Space list')
            await f.store.db.write(tx =>
                f.store.setMembership(tx, f.admin.principal, f.orgA.id, f.bob.user.id, {
                    role: 'member',
                    spaceAccess: 'selected',
                    spaceIds: [f.spaceA.id],
                })
            );
        const live = await rawTunnel(f);
        if (change === 'resource access')
            await f.store.db.write(tx =>
                f.store.resourceAccess.removeAccess(
                    tx,
                    f.alice.credential.principal,
                    f.orgA.id,
                    'machine',
                    f.machine.id
                )
            );
        if (change === 'selected Spaces' || change === 'selected Space list')
            await f.store.db.write(tx =>
                f.store.setMembership(tx, f.admin.principal, f.orgA.id, f.bob.user.id, {
                    role: 'member',
                    spaceAccess: 'selected',
                    spaceIds: [],
                })
            );
        if (change === 'admin demotion')
            await f.store.db.write(tx =>
                f.store.setMembership(tx, f.admin.principal, f.orgA.id, f.bob.user.id, 'member')
            );
        await live.tunnel.sweep();
        await expect(live.pending).rejects.toMatchObject({ code: 'conflict' });
        const current = await f.store.db.write(tx =>
            f.machines.authorizeWorkspace(tx, f.bob.credential.principal, f.machine.id)
        );
        expect(current.access).toBe('member');
    });

    test('Space ensure permits an attached organization after owner demotion and hides other organizations and Personal Spaces', async () => {
        const f = await fixture();
        const bob = await f.store.db.write(tx => f.store.createUser(tx, f.admin.principal, 'Bob'));
        const setup = await f.store.db.write(async tx => {
            const org = await f.store.createTeam(tx, f.admin.principal, 'Shared', f.user.id);
            await f.store.setMembership(tx, f.admin.principal, org.id, bob.user.id, 'admin');
            const space = await f.store.createSpace(tx, f.client.principal, org.id, 'Shared');
            const personalTeam = await f.store.ensurePersonalOrganization(tx, bob.user.id);
            const personal = await f.store.createSpace(tx, bob.credential.principal, personalTeam, 'Personal', {
                personal: true,
            });
            await f.store.setMembership(tx, f.admin.principal, f.team.id, bob.user.id, 'member');
            await f.store.resourceAccess.setAccess(tx, f.client.principal, org.id, 'machine', f.machine.id, {
                mode: 'all',
            });
            await f.store.setMembership(tx, bob.credential.principal, org.id, f.user.id, {
                role: 'member',
                spaceAccess: 'selected',
                spaceIds: [],
            });
            return { org, space, personal };
        });
        await confirmFixtureClient(f, bob.credential.token);
        const project = openFolder(f.h, { 'main.ts': 'export const ok = true;' });
        await f.h.fetch(`/v1/backend-worker/links/${project.project.id}`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ backendId: f.backendId, spaceId: setup.space.id }),
        });
        const ensured = await f.call(
            bob.credential.token,
            `/v1/machines/${f.machine.id}/spaces/${setup.space.id}/ensure`,
            'POST'
        );
        expect(ensured.status).toBe(200);
        expect(await ensured.json()).toMatchObject({ projectId: project.project.id });
        expect(
            (await f.call(bob.credential.token, `/v1/machines/${f.machine.id}/spaces/${f.space.id}/ensure`, 'POST'))
                .status
        ).toBe(404);
        expect(
            (
                await f.call(
                    bob.credential.token,
                    `/v1/machines/${f.machine.id}/spaces/${setup.personal.id}/ensure`,
                    'POST'
                )
            ).status
        ).toBe(404);
    });

    test.each([
        { change: 'policy' },
        { change: 'detach' },
        { change: 'members' },
        { change: 'memberships' },
        { change: 'remoteAccess' },
    ] as const)('$change route changes sweep existing interactive tunnels immediately', async ({ change }) => {
        const f = await fixture();
        const bob = await f.store.db.write(tx => f.store.createUser(tx, f.admin.principal, 'Bob'));
        const org = await f.store.db.write(async tx => {
            const org = await f.store.createTeam(tx, f.admin.principal, 'Shared', f.user.id);
            await f.store.setMembership(tx, f.admin.principal, org.id, bob.user.id, 'member');
            await f.store.resourceAccess.setAccess(tx, f.client.principal, org.id, 'machine', f.machine.id, {
                mode: 'all',
            });
            return org;
        });
        await confirmFixtureClient(f, bob.credential.token);
        const socket = new WebSocket(
            `${f.url.replace(/^http/, 'ws')}/v1/machines/${f.machine.id}/daemon/v1/interactive`,
            {
                protocols: [INTERACTIVE_SUBPROTOCOL],
                headers: { authorization: `Bearer ${bob.credential.token}`, 'x-clowdy-backend-protocol': '1' },
            } as never
        );
        cleanup.push(() => socket.close());
        let ready = false;
        let closed = false;
        socket.onmessage = event => {
            if (typeof event.data === 'string' && JSON.parse(event.data).type === 'ready') ready = true;
        };
        socket.onclose = () => {
            closed = true;
        };
        await waitFor(() => ready, 'shared interactive ready');
        const mutations = {
            remoteAccess: {
                path: `/v1/machines/${f.machine.id}`,
                method: 'PATCH',
                body: { controllerRequired: false },
            },
            policy: {
                path: `/v1/organizations/${org.id}/resources/machine/${f.machine.id}/access`,
                method: 'PUT',
                body: { mode: 'selected', userIds: [bob.user.id] },
            },
            detach: {
                path: `/v1/organizations/${org.id}/resources/machine/${f.machine.id}/access`,
                method: 'DELETE',
                body: {},
            },
            members: {
                path: '/v1/members',
                method: 'POST',
                body: {
                    teamId: org.id,
                    userId: bob.user.id,
                    membership: { role: 'member', spaceAccess: 'selected', spaceIds: [] },
                },
            },
            memberships: {
                path: '/v1/memberships',
                method: 'POST',
                body: { teamId: org.id, userId: bob.user.id, role: null },
            },
        };
        const mutation = mutations[change];
        const response = await f.call(f.client.token, mutation.path, mutation.method, {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(mutation.body),
        });
        expect(response.status).toBe(200);
        await waitFor(() => closed, 'interactive revoked after policy mutation', 2000);
    });
});

describe('shared machine GitHub and durable request boundaries', () => {
    async function githubFixture() {
        let minted = 0;
        const issuer: TeamGitHubIssuer = {
            async withToken(_request, use) {
                minted++;
                return use('fixture-token');
            },
        };
        const f = await sharedFixture({ githubIssuer: issuer });
        const github = new BackendGitHub(f.store);
        const tasks = new BackendTasks(f.store);
        await f.share(f.orgA.id);
        await f.share(f.orgB.id);
        const setup = await f.store.db.write(async tx => {
            await github.bindInstallation(tx, f.admin.principal, 1, f.orgA.id);
            await github.bindInstallation(tx, f.admin.principal, 2, f.orgB.id);
            const config = { repository: 'org/repo', repositoryId: 1, operations: ['fetch', 'push'], revision: 0 };
            await github.put(tx, f.alice.credential.principal, f.spaceA.id, { ...config, installationId: 1 });
            await github.put(tx, f.alice.credential.principal, f.spaceB.id, { ...config, installationId: 2 });
            const folderA = await tasks.createFolder(tx, f.alice.credential.principal, f.spaceA.id, {
                name: 'A',
                gitUrl: 'https://github.com/org/repo.git',
            });
            const folderB = await tasks.createFolder(tx, f.alice.credential.principal, f.spaceB.id, {
                name: 'B',
                gitUrl: 'https://github.com/org/repo.git',
            });
            await tasks.registerMachineChat(tx, f.worker, f.spaceA.id, 'github-a', {}, { ownerUserId: f.bob.user.id });
            await tasks.registerMachineChat(tx, f.worker, f.spaceB.id, 'github-b', {}, { ownerUserId: f.bob.user.id });
            return { folderA, folderB };
        });
        return { ...f, ...setup, github, minted: () => minted };
    }

    test('GitHub authorization and consumption reject a member outside the machine sharing organizations', async () => {
        const f = await githubFixture();
        const selection = { identity: 'team', repository: 'org/repo', machineId: f.machine.id, operation: 'fetch' };
        const stale = await f.store.db.write(tx =>
            f.github.authorize(tx, f.bob.credential.principal, f.spaceB.id, selection)
        );
        await f.store.db.write(tx =>
            f.store.resourceAccess.removeAccess(tx, f.alice.credential.principal, f.orgB.id, 'machine', f.machine.id)
        );
        await expect(
            f.store.db.write(tx => f.github.authorize(tx, f.bob.credential.principal, f.spaceB.id, selection))
        ).rejects.toMatchObject({ code: 'forbidden' });
        const issuer: TeamGitHubIssuer = {
            async withToken(_request, use) {
                return use('fixture-token');
            },
        };
        await expect(f.github.execute(f.worker, stale.authorization, issuer, async () => 'ran')).rejects.toMatchObject({
            code: 'forbidden',
        });
        const allowed = await f.store.db.write(tx =>
            f.github.authorize(tx, f.bob.credential.principal, f.spaceA.id, selection)
        );
        expect(await f.github.execute(f.worker, allowed.authorization, issuer, async () => 'allowed')).toBe('allowed');
    });

    test('GitHub execute refuses a preexisting chat outside the sharing organization before minting credentials', async () => {
        const f = await githubFixture();
        await confirmFixtureClient(f, f.bob.credential.token);
        await f.store.db.write(tx =>
            f.store.resourceAccess.removeAccess(tx, f.alice.credential.principal, f.orgB.id, 'machine', f.machine.id)
        );
        const selection = { identity: 'team', repository: 'org/repo', machineId: f.machine.id, operation: 'fetch' };
        const denied = await f.call(f.bob.credential.token, 'POST', `spaces/${f.spaceB.id}/github/execute`, {
            ...selection,
            chatId: 'github-b',
            folderId: f.folderB.id,
        });
        expect(denied.status).toBe(404);
        const allowed = await f.call(f.bob.credential.token, 'POST', `spaces/${f.spaceA.id}/github/execute`, {
            ...selection,
            chatId: 'github-a',
            folderId: f.folderA.id,
        });
        expect(allowed.status).toBe(409);
        expect(f.minted()).toBe(0);
    });

    test('worker origin deletion rejects an acting member outside the machine sharing organization', async () => {
        const f = await githubFixture();
        await f.store.db.write(tx =>
            f.store.resourceAccess.removeAccess(tx, f.alice.credential.principal, f.orgB.id, 'machine', f.machine.id)
        );
        const body = {
            actorUserId: f.bob.user.id,
            operationId: 'remove-operation',
            journalId: 'remove-journal',
            fingerprint: 'a'.repeat(64),
            repository: 'org/repo',
            origin: { branch: 'feature', commit: 'b'.repeat(40), url: 'https://github.com/org/repo.git' },
        };
        const denied = await f.call(f.paired.credential.token, 'POST', 'worker/github/delete-origin', {
            ...body,
            spaceId: f.spaceB.id,
            folderId: f.folderB.id,
        });
        expect(denied.status).toBe(404);
        const allowed = await f.call(f.paired.credential.token, 'POST', 'worker/github/delete-origin', {
            ...body,
            spaceId: f.spaceA.id,
            folderId: f.folderA.id,
        });
        expect(allowed.status).toBe(409);
        expect(f.minted()).toBe(0);
    });

    test('durable requests reject cross-organization Spaces and stop queued delivery after detach', async () => {
        const f = await sharedFixture();
        await f.store.db.write(tx =>
            f.machines.hello(tx, f.machine.id, {
                type: 'hello',
                platform: 'linux',
                arch: 'x64',
                capabilities: { version: '1', ops: ['machine.ping'] },
            })
        );
        await f.share(f.orgA.id);
        const path = `machines/${f.machine.id}/requests`;
        const denied = await f.call(f.bob.credential.token, 'POST', path, {
            requestId: 'cross-org',
            op: 'machine.ping',
            payload: {},
            spaceId: f.spaceB.id,
        });
        expect(denied.status).toBe(404);
        const allowed = await f.call(f.bob.credential.token, 'POST', path, {
            requestId: 'allowed-org',
            op: 'machine.ping',
            payload: {},
            spaceId: f.spaceA.id,
        });
        expect(allowed.status).toBe(200);
        await f.store.db.write(tx =>
            f.store.resourceAccess.removeAccess(tx, f.alice.credential.principal, f.orgA.id, 'machine', f.machine.id)
        );
        await f.share(f.orgB.id);
        expect(await f.store.db.write(tx => f.machines.outgoing(tx, f.machine.id))).toEqual([]);
    });
});
