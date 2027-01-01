import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKEND_PROTOCOL_VERSION } from '@clowdy/protocol';

import { BackendMachines } from '../src/backend/machines';
import { BackendMcpService } from '../src/backend/mcp';
import { SQLITE_SCHEMA, TABLES } from '../src/backend/postgres/sqliteSchema';
import { BackendProfiles } from '../src/backend/profiles';
import { startBackend } from '../src/backend/server';
import { SCHEMA_VERSION } from '../src/backend/sqlite';
import { BackendStore } from '../src/backend/store';
import { findOrganizationServiceUserId } from '../src/backend/store/serviceUsers';

import type { BackendResourceAccess, BackendResourceAccessInput } from '@clowdy/protocol';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});

const normalizeSql = (sql: string) => {
    const tokens = (sql.match(/'(?:''|[^'])*'|"(?:""|[^"])*"|`[^`]*`|\[[^\]]*\]|\w+|[^\s]/g) ?? []).map(token =>
        token.startsWith("'") ? token : token.replace(/^["`[]|["`\]]$/g, '').toLowerCase()
    );
    return JSON.stringify(
        tokens.filter(
            (token, index) =>
                token !== ';' &&
                !(token === 'if' && tokens[index + 1] === 'not' && tokens[index + 2] === 'exists') &&
                !(token === 'not' && tokens[index - 1] === 'if' && tokens[index + 1] === 'exists') &&
                !(token === 'exists' && tokens[index - 2] === 'if' && tokens[index - 1] === 'not')
        )
    );
};

async function createFixture() {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-resource-access-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const store = await BackendStore.openSqlite(directory);
    cleanup.push(() => store.close());
    const machines = new BackendMachines(store);

    const setup = await store.db.write(async tx => {
        const { admin } = (await store.bootstrap(tx))!;
        const alice = await store.createUser(tx, admin.principal, 'Alice');
        const carol = await store.createUser(tx, admin.principal, 'Carol');
        const bob = await store.createUser(tx, admin.principal, 'Bob');
        const dave = await store.createUser(tx, admin.principal, 'Dave');
        const outsider = await store.createUser(tx, admin.principal, 'Outsider');

        const orgA = await store.createTeam(tx, admin.principal, 'Org A', alice.user.id);
        await store.setMembership(tx, admin.principal, orgA.id, carol.user.id, { role: 'admin' });
        await store.setMembership(tx, admin.principal, orgA.id, bob.user.id, { role: 'member' });
        await store.setMembership(tx, admin.principal, orgA.id, dave.user.id, { role: 'member' });

        const orgB = await store.createTeam(tx, admin.principal, 'Org B', alice.user.id);
        await store.setMembership(tx, admin.principal, orgB.id, bob.user.id, { role: 'member' });

        const personalTeamId = await store.ensurePersonalOrganization(tx, alice.user.id);

        const pairMachine = async (owner: typeof alice, name: string) => {
            const pairing = await machines.createPairing(tx, owner.credential.principal);
            return await machines.pair(tx, {
                code: pairing.code,
                machineKey: crypto.randomUUID(),
                name,
                platform: 'darwin',
                arch: 'arm64',
            });
        };

        const aliceMachine = await pairMachine(alice, 'Alice Mac');
        const aliceSecondMachine = await pairMachine(alice, 'Alice Mini');
        const bobMachine = await pairMachine(bob, 'Bob Box');

        return {
            admin,
            alice,
            carol,
            bob,
            dave,
            outsider,
            orgA,
            orgB,
            personalTeamId,
            aliceMachine: aliceMachine.machine,
            aliceSecondMachine: aliceSecondMachine.machine,
            bobMachine: bobMachine.machine,
        };
    });

    return { directory, store, machines, ...setup };
}

describe('BackendResourceAccess service', () => {
    test('enforces all four machine usage modes, Automations service user, and separates admin management from usage', async () => {
        const f = await createFixture();
        const ra = f.store.resourceAccess;
        const orgAAutomationsId = await f.store.db.read(tx => findOrganizationServiceUserId(tx, f.orgA.id));
        const orgBAutomationsId = await f.store.db.read(tx => findOrganizationServiceUserId(tx, f.orgB.id));
        const personalAutomationsId = await f.store.db.read(tx => findOrganizationServiceUserId(tx, f.personalTeamId));
        expect(orgAAutomationsId).toBeTruthy();
        expect(orgBAutomationsId).toBeTruthy();
        expect(orgAAutomationsId).not.toBe(orgBAutomationsId);
        expect(personalAutomationsId).toBeNull();

        // 1. automations mode: owner + Org A Automations service user can use; other org admin Carol, human members, and Org B Automations cannot.
        const automationsPolicy = await f.store.db.write(tx =>
            ra.setAccess(tx, f.alice.credential.principal, f.orgA.id, 'machine', f.aliceMachine.id, {
                mode: 'automations',
            })
        );
        expect(automationsPolicy).toMatchObject({
            teamId: f.orgA.id,
            resourceType: 'machine',
            resourceId: f.aliceMachine.id,
            mode: 'automations',
            userIds: [],
        });
        expect(
            await f.store.db.read(async tx => ({
                alice: await ra.canUseResource(tx, f.orgA.id, 'machine', f.aliceMachine.id, f.alice.user.id),
                automationsA: await ra.canUseResource(tx, f.orgA.id, 'machine', f.aliceMachine.id, orgAAutomationsId!),
                automationsB: await ra.canUseResource(tx, f.orgA.id, 'machine', f.aliceMachine.id, orgBAutomationsId!),
                carol: await ra.canUseResource(tx, f.orgA.id, 'machine', f.aliceMachine.id, f.carol.user.id),
                bob: await ra.canUseResource(tx, f.orgA.id, 'machine', f.aliceMachine.id, f.bob.user.id),
                outsider: await ra.canUseResource(tx, f.orgA.id, 'machine', f.aliceMachine.id, f.outsider.user.id),
                carolCanRead: (
                    await ra.getAccess(tx, f.carol.credential.principal, f.orgA.id, 'machine', f.aliceMachine.id)
                ).mode,
            }))
        ).toEqual({
            alice: true,
            automationsA: true,
            automationsB: false,
            carol: false,
            bob: false,
            outsider: false,
            carolCanRead: 'automations',
        });

        // 2. members mode: Carol (org admin, not machine owner) can edit an existing share; human members can use, Automations cannot.
        const membersPolicy = await f.store.db.write(tx =>
            ra.setAccess(tx, f.carol.credential.principal, f.orgA.id, 'machine', f.aliceMachine.id, {
                mode: 'members',
            })
        );
        expect(membersPolicy.mode).toBe('members');
        expect(membersPolicy.userIds).toEqual([]);
        expect(
            await f.store.db.read(async tx => ({
                alice: await ra.canUseResource(tx, f.orgA.id, 'machine', f.aliceMachine.id, f.alice.user.id),
                carol: await ra.canUseResource(tx, f.orgA.id, 'machine', f.aliceMachine.id, f.carol.user.id),
                bob: await ra.canUseResource(tx, f.orgA.id, 'machine', f.aliceMachine.id, f.bob.user.id),
                automationsA: await ra.canUseResource(tx, f.orgA.id, 'machine', f.aliceMachine.id, orgAAutomationsId!),
            }))
        ).toEqual({ alice: true, carol: true, bob: true, automationsA: false });

        // 3. all mode: every active org member (including newly joined members AND Automations) can use; disabled/outsider cannot.
        await f.store.db.write(tx =>
            ra.setAccess(tx, f.carol.credential.principal, f.orgA.id, 'machine', f.aliceMachine.id, { mode: 'all' })
        );
        const eve = await f.store.db.write(async tx => {
            const created = await f.store.createUser(tx, f.admin.principal, 'Eve');
            await f.store.setMembership(tx, f.admin.principal, f.orgA.id, created.user.id, { role: 'member' });
            return created;
        });
        expect(
            await f.store.db.read(async tx => ({
                alice: await ra.canUseResource(tx, f.orgA.id, 'machine', f.aliceMachine.id, f.alice.user.id),
                carol: await ra.canUseResource(tx, f.orgA.id, 'machine', f.aliceMachine.id, f.carol.user.id),
                bob: await ra.canUseResource(tx, f.orgA.id, 'machine', f.aliceMachine.id, f.bob.user.id),
                eve: await ra.canUseResource(tx, f.orgA.id, 'machine', f.aliceMachine.id, eve.user.id),
                automationsA: await ra.canUseResource(tx, f.orgA.id, 'machine', f.aliceMachine.id, orgAAutomationsId!),
                outsider: await ra.canUseResource(tx, f.orgA.id, 'machine', f.aliceMachine.id, f.outsider.user.id),
            }))
        ).toEqual({ alice: true, carol: true, bob: true, eve: true, automationsA: true, outsider: false });

        // 4. selected mode: deduplicates userIds; admins and Automations are NOT included unless explicitly selected.
        const selectedPolicy = await f.store.db.write(tx =>
            ra.setAccess(tx, f.carol.credential.principal, f.orgA.id, 'machine', f.aliceMachine.id, {
                mode: 'selected',
                userIds: [f.bob.user.id, f.bob.user.id],
            })
        );
        expect(selectedPolicy.mode).toBe('selected');
        expect(selectedPolicy.userIds).toEqual([f.bob.user.id]);
        expect(
            await f.store.db.read(async tx => ({
                alice: await ra.canUseResource(tx, f.orgA.id, 'machine', f.aliceMachine.id, f.alice.user.id),
                carol: await ra.canUseResource(tx, f.orgA.id, 'machine', f.aliceMachine.id, f.carol.user.id),
                bob: await ra.canUseResource(tx, f.orgA.id, 'machine', f.aliceMachine.id, f.bob.user.id),
                dave: await ra.canUseResource(tx, f.orgA.id, 'machine', f.aliceMachine.id, f.dave.user.id),
                automationsA: await ra.canUseResource(tx, f.orgA.id, 'machine', f.aliceMachine.id, orgAAutomationsId!),
            }))
        ).toEqual({ alice: true, carol: false, bob: true, dave: false, automationsA: false });

        // Explicitly selecting admin Carol and Org A's Automations user grants them usage access; Org B's Automations is rejected.
        const selectedWithAdminAndAutomations = await f.store.db.write(tx =>
            ra.setAccess(tx, f.carol.credential.principal, f.orgA.id, 'machine', f.aliceMachine.id, {
                mode: 'selected',
                userIds: [f.carol.user.id, f.bob.user.id, orgAAutomationsId!],
            })
        );
        expect(selectedWithAdminAndAutomations.userIds).toEqual(
            [f.bob.user.id, f.carol.user.id, orgAAutomationsId!].sort()
        );
        expect(
            await f.store.db.read(async tx => ({
                carol: await ra.canUseResource(tx, f.orgA.id, 'machine', f.aliceMachine.id, f.carol.user.id),
                automationsA: await ra.canUseResource(tx, f.orgA.id, 'machine', f.aliceMachine.id, orgAAutomationsId!),
            }))
        ).toEqual({ carol: true, automationsA: true });
        await expect(
            f.store.db.write(tx =>
                ra.setAccess(tx, f.carol.credential.principal, f.orgA.id, 'machine', f.aliceMachine.id, {
                    mode: 'selected',
                    userIds: [orgBAutomationsId!],
                })
            )
        ).rejects.toMatchObject({ code: 'invalid' });

        // Switching away from selected clears organization_resource_members rows.
        await f.store.db.write(tx =>
            ra.setAccess(tx, f.carol.credential.principal, f.orgA.id, 'machine', f.aliceMachine.id, {
                mode: 'automations',
            })
        );
        const remainingMemberRows = await f.store.db.read(tx =>
            tx.all('SELECT * FROM organization_resource_members WHERE "teamId"=$1 AND "resourceId"=$2', [
                f.orgA.id,
                f.aliceMachine.id,
            ])
        );
        expect(remainingMemberRows).toEqual([]);
    });

    test('protects Automations service user from human mutations and exposes it only in serviceUsers', async () => {
        const f = await createFixture();
        const profiles = new BackendProfiles(f.store);
        const mcp = new BackendMcpService(f.store, f.machines);
        const automationsId = (await f.store.db.read(tx => findOrganizationServiceUserId(tx, f.orgA.id)))!;

        // Hidden from human user/membership/space directories, exposed via profiles.members().serviceUsers.
        const orgUsers = await f.store.db.read(tx => f.store.users(tx, f.alice.credential.principal, f.orgA.id));
        const allUsers = await f.store.db.read(tx => f.store.users(tx, f.admin.principal));
        const memberships = await f.store.db.read(tx =>
            f.store.memberships(tx, f.alice.credential.principal, f.orgA.id)
        );
        const membersView = await f.store.db.read(tx => profiles.members(tx, f.alice.credential.principal, f.orgA.id));
        expect(orgUsers.some(user => user.id === automationsId)).toBe(false);
        expect(allUsers.some(user => user.id === automationsId)).toBe(false);
        expect(memberships.some(member => member.userId === automationsId)).toBe(false);
        expect(membersView.users.some(user => user.id === automationsId)).toBe(false);
        expect(membersView.memberships.some(member => member.userId === automationsId)).toBe(false);
        expect(membersView.serviceUsers).toEqual([
            { id: automationsId, name: 'Automations', serviceKind: 'automations' },
        ]);

        // Service account cannot be mutated, removed, disabled, or credential-reset.
        await expect(
            f.store.db.write(tx =>
                f.store.setMembership(tx, f.admin.principal, f.orgA.id, automationsId, { role: 'admin' })
            )
        ).rejects.toMatchObject({ code: 'invalid' });
        await expect(
            f.store.db.write(tx => f.store.setMembership(tx, f.admin.principal, f.orgA.id, automationsId, null))
        ).rejects.toMatchObject({ code: 'invalid' });
        await expect(
            f.store.db.write(tx => f.store.setUserDisabled(tx, f.admin.principal, automationsId, true))
        ).rejects.toMatchObject({ code: 'invalid' });
        await expect(
            f.store.db.write(tx => f.store.resetCredential(tx, f.admin.principal, automationsId))
        ).rejects.toMatchObject({ code: 'invalid' });

        // MCP servers only allow `all` and `selected` with human members, and deny service users in every mode.
        const server = await f.store.db.write(tx =>
            mcp.create(tx, f.alice.credential.principal, f.orgA.id, {
                name: 'SharedTool',
                transport: 'http',
                url: 'https://tool.example.com',
            })
        );
        expect(
            await f.store.db.read(async tx => ({
                bob: await f.store.resourceAccess.canUseResource(tx, f.orgA.id, 'mcp', server.id, f.bob.user.id),
                automations: await f.store.resourceAccess.canUseResource(
                    tx,
                    f.orgA.id,
                    'mcp',
                    server.id,
                    automationsId
                ),
            }))
        ).toEqual({ bob: true, automations: false });
        for (const mode of ['automations', 'members', 'admins'] as const) {
            await expect(
                f.store.db.write(tx =>
                    f.store.resourceAccess.setAccess(tx, f.alice.credential.principal, f.orgA.id, 'mcp', server.id, {
                        mode: mode as never,
                    })
                )
            ).rejects.toMatchObject({ code: 'invalid' });
        }
        await expect(
            f.store.db.write(tx =>
                f.store.resourceAccess.setAccess(tx, f.alice.credential.principal, f.orgA.id, 'mcp', server.id, {
                    mode: 'selected',
                    userIds: [automationsId],
                })
            )
        ).rejects.toMatchObject({ code: 'invalid' });
    });

    test('initial attachment does not disclose foreign machine IDs', async () => {
        const f = await createFixture();
        const server = startBackend(f.store, 0);
        cleanup.push(() => server.stop(true));
        const attach = async (id: string) => {
            const response = await fetch(`${server.url}/v1/organizations/${f.orgA.id}/resources/machine/${id}/access`, {
                method: 'PUT',
                headers: {
                    authorization: `Bearer ${f.carol.credential.token}`,
                    'content-type': 'application/json',
                    'x-clowdy-backend-protocol': '1',
                },
                body: JSON.stringify({ mode: 'automations' }),
            });
            return { status: response.status, body: await response.json() };
        };
        const foreign = await attach(f.aliceMachine.id);
        const missing = await attach('missing-machine');
        expect(foreign.status).toBe(404);
        expect(foreign).toEqual(missing);
    });

    test('enforces initial attach, update, detach, Personal org, and member validation rules', async () => {
        const f = await createFixture();
        const ra = f.store.resourceAccess;

        // Personal organizations reject attachments with `invalid`.
        await expect(
            f.store.db.write(tx =>
                ra.setAccess(tx, f.alice.credential.principal, f.personalTeamId, 'machine', f.aliceMachine.id, {
                    mode: 'automations',
                })
            )
        ).rejects.toMatchObject({ code: 'invalid' });

        // Non-owner org admin Carol cannot initially attach Alice's machine.
        await expect(
            f.store.db.write(tx =>
                ra.setAccess(tx, f.carol.credential.principal, f.orgA.id, 'machine', f.aliceMachine.id, {
                    mode: 'automations',
                })
            )
        ).rejects.toMatchObject({ code: 'not_found' });

        // Non-admin member Bob cannot attach his own machine to Org A.
        await expect(
            f.store.db.write(tx =>
                ra.setAccess(tx, f.bob.credential.principal, f.orgA.id, 'machine', f.bobMachine.id, {
                    mode: 'automations',
                })
            )
        ).rejects.toMatchObject({ code: 'forbidden' });

        // Owner + org admin Alice attaches her machine.
        await f.store.db.write(tx =>
            ra.setAccess(tx, f.alice.credential.principal, f.orgA.id, 'machine', f.aliceMachine.id, {
                mode: 'automations',
            })
        );

        // Non-selected mode rejects non-empty userIds.
        await expect(
            f.store.db.write(tx =>
                ra.setAccess(tx, f.alice.credential.principal, f.orgA.id, 'machine', f.aliceMachine.id, {
                    mode: 'all',
                    userIds: [f.bob.user.id],
                })
            )
        ).rejects.toMatchObject({ code: 'invalid' });

        // Selected mode rejects non-members.
        await expect(
            f.store.db.write(tx =>
                ra.setAccess(tx, f.alice.credential.principal, f.orgA.id, 'machine', f.aliceMachine.id, {
                    mode: 'selected',
                    userIds: [f.outsider.user.id],
                })
            )
        ).rejects.toMatchObject({ code: 'invalid' });

        // Selected mode rejects disabled members.
        await f.store.db.write(tx => f.store.setUserDisabled(tx, f.admin.principal, f.dave.user.id, true));
        await expect(
            f.store.db.write(tx =>
                ra.setAccess(tx, f.alice.credential.principal, f.orgA.id, 'machine', f.aliceMachine.id, {
                    mode: 'selected',
                    userIds: [f.dave.user.id],
                })
            )
        ).rejects.toMatchObject({ code: 'invalid' });

        // Regular member Bob cannot read, update, or detach Alice's machine.
        await expect(
            f.store.db.read(tx => ra.getAccess(tx, f.bob.credential.principal, f.orgA.id, 'machine', f.aliceMachine.id))
        ).rejects.toMatchObject({ code: 'forbidden' });
        await expect(
            f.store.db.write(tx =>
                ra.removeAccess(tx, f.bob.credential.principal, f.orgA.id, 'machine', f.aliceMachine.id)
            )
        ).rejects.toMatchObject({ code: 'forbidden' });

        // Demoted machine owner Alice can still read and detach her own device, but cannot update its policy.
        await f.store.db.write(tx =>
            f.store.setMembership(tx, f.carol.credential.principal, f.orgA.id, f.alice.user.id, { role: 'member' })
        );
        expect(
            (
                await f.store.db.read(tx =>
                    ra.getAccess(tx, f.alice.credential.principal, f.orgA.id, 'machine', f.aliceMachine.id)
                )
            ).mode
        ).toBe('automations');
        await expect(
            f.store.db.write(tx =>
                ra.setAccess(tx, f.alice.credential.principal, f.orgA.id, 'machine', f.aliceMachine.id, {
                    mode: 'all',
                })
            )
        ).rejects.toMatchObject({ code: 'forbidden' });
        await f.store.db.write(tx =>
            ra.removeAccess(tx, f.alice.credential.principal, f.orgA.id, 'machine', f.aliceMachine.id)
        );
        await expect(
            f.store.db.read(tx =>
                ra.getAccess(tx, f.carol.credential.principal, f.orgA.id, 'machine', f.aliceMachine.id)
            )
        ).rejects.toMatchObject({ code: 'not_found' });

        // Backend admin can attach, update, and detach any active machine.
        const byAdmin = await f.store.db.write(tx =>
            ra.setAccess(tx, f.admin.principal, f.orgA.id, 'machine', f.bobMachine.id, { mode: 'members' })
        );
        expect(byAdmin.mode).toBe('members');
        await f.store.db.write(tx => ra.removeAccess(tx, f.admin.principal, f.orgA.id, 'machine', f.bobMachine.id));
    });

    test('bumps epochs monotonically, records audit events, and cleans up shares on member/owner/resource removal', async () => {
        const f = await createFixture();
        const ra = f.store.resourceAccess;

        // Attach Alice's two machines to Org A and one also to Org B.
        await f.store.db.write(async tx => {
            await ra.setAccess(tx, f.alice.credential.principal, f.orgA.id, 'machine', f.aliceMachine.id, {
                mode: 'selected',
                userIds: [f.bob.user.id, f.dave.user.id],
            });
            await ra.setAccess(tx, f.alice.credential.principal, f.orgA.id, 'machine', f.aliceSecondMachine.id, {
                mode: 'members',
            });
            await ra.setAccess(tx, f.alice.credential.principal, f.orgB.id, 'machine', f.aliceMachine.id, {
                mode: 'all',
            });
        });

        expect(await f.store.db.read(tx => ra.resourceEpochsFor(tx, 'machine', f.aliceMachine.id))).toEqual(
            [
                { teamId: f.orgA.id, epoch: 1 },
                { teamId: f.orgB.id, epoch: 1 },
            ].sort((a, b) => a.teamId.localeCompare(b.teamId))
        );
        expect(
            (await f.store.db.read(tx => ra.listSharesForResource(tx, 'machine', f.aliceMachine.id))).map(s => s.teamId)
        ).toEqual([f.orgA.id, f.orgB.id].sort());
        expect(
            (await f.store.db.read(tx => ra.listResourcesForTeam(tx, f.orgA.id, 'machine'))).map(s => s.resourceId)
        ).toEqual([f.aliceMachine.id, f.aliceSecondMachine.id].sort());

        // removeMemberFromTeamResources removes Bob from selected list in Org A and bumps affected epochs (including members mode).
        await f.store.db.write(tx => ra.removeMemberFromTeamResources(tx, f.orgA.id, f.bob.user.id));
        expect(await f.store.db.read(tx => ra.resourceEpochsFor(tx, 'machine', f.aliceSecondMachine.id))).toEqual([
            { teamId: f.orgA.id, epoch: 2 },
        ]);
        expect(
            (
                await f.store.db.read(tx =>
                    ra.getAccess(tx, f.alice.credential.principal, f.orgA.id, 'machine', f.aliceMachine.id)
                )
            ).userIds
        ).toEqual([f.dave.user.id]);
        expect(await f.store.db.read(tx => ra.resourceEpochsFor(tx, 'machine', f.aliceMachine.id))).toEqual(
            [
                { teamId: f.orgA.id, epoch: 2 },
                { teamId: f.orgB.id, epoch: 1 },
            ].sort((a, b) => a.teamId.localeCompare(b.teamId))
        );
        expect(await f.store.db.read(tx => ra.resourceEpochsFor(tx, 'machine', f.aliceSecondMachine.id))).toEqual([
            { teamId: f.orgA.id, epoch: 2 },
        ]);

        // detachOwnerMachinesFromTeam detaches both of Alice's machines from Org A, leaving Org B intact.
        const detached = await f.store.db.write(tx => ra.detachOwnerMachinesFromTeam(tx, f.orgA.id, f.alice.user.id));
        expect(detached).toEqual([f.aliceMachine.id, f.aliceSecondMachine.id].sort());
        expect(await f.store.db.read(tx => ra.listResourcesForTeam(tx, f.orgA.id, 'machine'))).toEqual([]);
        expect(
            (await f.store.db.read(tx => ra.listSharesForResource(tx, 'machine', f.aliceMachine.id))).map(s => s.teamId)
        ).toEqual([f.orgB.id]);
        expect(await f.store.db.read(tx => ra.resourceEpochsFor(tx, 'machine', f.aliceMachine.id))).toEqual(
            [
                { teamId: f.orgA.id, epoch: 3 },
                { teamId: f.orgB.id, epoch: 1 },
            ].sort((a, b) => a.teamId.localeCompare(b.teamId))
        );

        // removeResourceEverywhere removes remaining Org B share and bumps its epoch.
        await f.store.db.write(tx => ra.removeResourceEverywhere(tx, 'machine', f.aliceMachine.id));
        expect(await f.store.db.read(tx => ra.listSharesForResource(tx, 'machine', f.aliceMachine.id))).toEqual([]);
        expect(await f.store.db.read(tx => ra.resourceEpochsFor(tx, 'machine', f.aliceMachine.id))).toEqual(
            [
                { teamId: f.orgA.id, epoch: 3 },
                { teamId: f.orgB.id, epoch: 2 },
            ].sort((a, b) => a.teamId.localeCompare(b.teamId))
        );

        // Audit trail includes resource_access.set events in Org A.
        const audit = await f.store.db.read(tx => f.store.auditEvents(tx, f.admin.principal, { teamId: f.orgA.id }));
        const resourceEvents = audit.events.filter(event => event.action === 'resource_access.set');
        expect(resourceEvents).toHaveLength(2);
        expect(resourceEvents[0]?.detail).toMatchObject({
            resourceType: 'machine',
            resourceId: f.aliceMachine.id,
            mode: 'selected',
            userIds: [f.bob.user.id, f.dave.user.id].sort(),
        });
    });
});

describe('HTTP /v1/organizations/:teamId/resources/:resourceType/:resourceId/access routes', () => {
    test('supports GET, PUT, DELETE with validation, auth, and audit logging', async () => {
        const f = await createFixture();
        const server = startBackend(f.store, 0);
        cleanup.push(() => server.stop(true));

        const call = async (method: string, path: string, token: string, body?: unknown) => {
            const response = await fetch(`${server.url}${path}`, {
                method,
                headers: {
                    authorization: `Bearer ${token}`,
                    'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
                    ...(body !== undefined && { 'content-type': 'application/json' }),
                },
                ...(body !== undefined && { body: JSON.stringify(body) }),
            });
            return { status: response.status, json: (await response.json()) as Record<string, unknown> };
        };

        const route = `/v1/organizations/${f.orgA.id}/resources/machine/${f.aliceMachine.id}/access`;

        // Unattached returns 404 to org admin and 403 to non-admin member.
        expect((await call('GET', route, f.alice.credential.token)).status).toBe(404);
        expect((await call('GET', route, f.bob.credential.token)).status).toBe(403);

        // Non-owner admin Carol cannot initially attach Alice's machine.
        expect((await call('PUT', route, f.carol.credential.token, { mode: 'automations' })).status).toBe(404);

        // Extra unknown body property is rejected by strict Zod schema.
        expect(
            (await call('PUT', route, f.alice.credential.token, { mode: 'automations', extra: true } as unknown)).status
        ).toBe(400);

        // Unsupported resource type is rejected with 400.
        expect(
            (
                await call(
                    'PUT',
                    `/v1/organizations/${f.orgA.id}/resources/unknown/${f.aliceMachine.id}/access`,
                    f.alice.credential.token,
                    { mode: 'automations' }
                )
            ).status
        ).toBe(400);

        // Personal organization rejects attachment with 400.
        expect(
            (
                await call(
                    'PUT',
                    `/v1/organizations/${f.personalTeamId}/resources/machine/${f.aliceMachine.id}/access`,
                    f.alice.credential.token,
                    { mode: 'automations' }
                )
            ).status
        ).toBe(400);

        // Owner + org admin Alice attaches with selected mode.
        const created = await call('PUT', route, f.alice.credential.token, {
            mode: 'selected',
            userIds: [f.bob.user.id],
        } satisfies BackendResourceAccessInput);
        expect(created.status).toBe(200);
        expect(created.json as unknown as BackendResourceAccess).toMatchObject({
            teamId: f.orgA.id,
            resourceType: 'machine',
            resourceId: f.aliceMachine.id,
            mode: 'selected',
            userIds: [f.bob.user.id],
        });

        // Another org admin Carol reads and updates the share.
        const fetched = await call('GET', route, f.carol.credential.token);
        expect(fetched.status).toBe(200);
        expect(fetched.json).toMatchObject({ mode: 'selected', userIds: [f.bob.user.id] });

        const updated = await call('PUT', route, f.carol.credential.token, { mode: 'all' });
        expect(updated.status).toBe(200);
        expect(updated.json).toMatchObject({ mode: 'all', userIds: [] });

        // Carol detaches the resource; audit records resource_access.removed.
        const removed = await call('DELETE', route, f.carol.credential.token);
        expect(removed.status).toBe(200);
        expect(removed.json).toEqual({ ok: true });
        expect((await call('GET', route, f.carol.credential.token)).status).toBe(404);

        const audit = await f.store.db.read(tx => f.store.auditEvents(tx, f.admin.principal, { teamId: f.orgA.id }));
        expect(audit.events.map(event => event.action)).toContain('resource_access.set');
        expect(audit.events.map(event => event.action)).toContain('resource_access.removed');
    });
});

describe('SQLite schema v42 -> latest migration and SQLITE_SCHEMA parity', () => {
    test('upgrades a v42 database to the current schema with a private backup and matches SQLITE_SCHEMA and TABLES exactly', async () => {
        const directory = mkdtempSync(join(tmpdir(), 'clowdy-v42-upgrade-'));
        cleanup.push(() => rmSync(directory, { recursive: true, force: true }));

        const initial = await BackendStore.openSqlite(directory);
        await initial.close();

        const dbPath = join(directory, 'backend.sqlite');
        const raw = new Database(dbPath);
        raw.exec(`
            DROP TABLE user_mcp_preferences;
            DROP TABLE organization_mcp_servers;
            DROP TABLE organization_icons;
            DROP TABLE user_machine_preferences;
            DROP TABLE organization_resource_epochs;
            DROP TABLE organization_resource_members;
            DROP TABLE organization_resource_access;
            DROP TABLE organization_service_users;
            PRAGMA user_version=42;
        `);
        raw.close();

        const upgraded = await BackendStore.openSqlite(directory);
        cleanup.push(() => upgraded.close());

        expect(upgraded.upgradeBackup).toMatch(/backend\.v42-\d+-[0-9a-f]{8}\.sqlite$/);
        expect(statSync(upgraded.upgradeBackup!).mode & 0o777).toBe(0o600);

        const checkDb = new Database(dbPath, { readonly: true });
        try {
            expect((checkDb.query('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(
                SCHEMA_VERSION
            );

            const upgradedEvent = checkDb
                .query("SELECT detail FROM audit_events WHERE action='backend.upgraded' ORDER BY seq DESC LIMIT 1")
                .get() as { detail: string };
            expect(JSON.parse(upgradedEvent.detail)).toMatchObject({
                from: SCHEMA_VERSION - 1,
                to: SCHEMA_VERSION,
            });

            // Verify exact normalized SQL parity with postgres/sqliteSchema.ts (same check importSqlite.ts uses).
            const actual = checkDb
                .query("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name")
                .all() as { type: string; name: string; tbl_name: string; sql: string }[];
            const expected = new Map(SQLITE_SCHEMA.map(object => [object.name, object]));
            for (const object of actual) {
                const canonical = expected.get(object.name);
                expect(canonical).toBeDefined();
                expect(canonical?.type).toBe(object.type);
                expect(normalizeSql(canonical!.sql)).toBe(normalizeSql(object.sql));
                expected.delete(object.name);
            }
            expect(expected.size).toBe(0);

            // Verify TABLES column metadata in postgres/sqliteSchema.ts matches PRAGMA table_info for all tables.
            const actualTableNames = actual
                .filter(object => object.type === 'table')
                .map(object => object.name)
                .sort();
            expect(TABLES.map(table => table.name).sort()).toEqual(actualTableNames);
            for (const table of TABLES) {
                const columns = checkDb.query(`PRAGMA table_info("${table.name}")`).all() as {
                    name: string;
                    type: string;
                    pk: number;
                }[];
                expect(columns.map(({ name, type, pk }) => ({ name, type, pk }))).toEqual(table.columns);
            }
        } finally {
            checkDb.close();
        }
    });

    test('enforces ON DELETE CASCADE on organization_resource_members and constraints on user_machine_preferences', async () => {
        const f = await createFixture();
        await f.store.db.write(tx =>
            f.store.resourceAccess.setAccess(
                tx,
                f.alice.credential.principal,
                f.orgA.id,
                'machine',
                f.aliceMachine.id,
                {
                    mode: 'selected',
                    userIds: [f.bob.user.id],
                }
            )
        );
        // Deleting the parent organization_resource_access row cascades to organization_resource_members.
        await f.store.db.write(tx =>
            tx.execute(
                'DELETE FROM organization_resource_access WHERE "teamId"=$1 AND "resourceType"=$2 AND "resourceId"=$3',
                [f.orgA.id, 'machine', f.aliceMachine.id]
            )
        );
        expect(await f.store.db.read(tx => tx.all('SELECT * FROM organization_resource_members'))).toEqual([]);

        // user_machine_preferences enforces default enabled=1 and boolean CHECK(enabled IN (0, 1)).
        await f.store.db.write(tx =>
            tx.execute('INSERT INTO user_machine_preferences ("userId", "machineId", "updatedAt") VALUES ($1,$2,$3)', [
                f.alice.user.id,
                f.aliceMachine.id,
                Date.now(),
            ])
        );
        expect(
            await f.store.db.read(tx =>
                tx.one<{ enabled: number | bigint }>(
                    'SELECT enabled FROM user_machine_preferences WHERE "userId"=$1 AND "machineId"=$2',
                    [f.alice.user.id, f.aliceMachine.id]
                )
            )
        ).toEqual({ enabled: 1n });
        await expect(
            f.store.db.write(tx =>
                tx.execute('UPDATE user_machine_preferences SET enabled=2 WHERE "userId"=$1 AND "machineId"=$2', [
                    f.alice.user.id,
                    f.aliceMachine.id,
                ])
            )
        ).rejects.toThrow();
    });
});
