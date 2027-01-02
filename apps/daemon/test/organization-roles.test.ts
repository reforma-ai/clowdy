import { afterEach, describe, expect, test } from 'bun:test';
import { builtinRoles, MAX_ORGANIZATION_ROLES_BYTES } from '@clowdy/protocol';

import { BackendMachines } from '../src/backend/machines';
import { automationStore, DIALECTS } from './automation-store-fixture';
import { cleanup } from './backend-workspace-fixture';

import type { AutomationValidationIssue, DelegationRoleProfile, OrganizationRoles } from '@clowdy/protocol';
import type { Answer } from './automation-store-fixture';

afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});

const custom = (id: string, more: Partial<DelegationRoleProfile> = {}): DelegationRoleProfile => ({
    id,
    label: id,
    description: '',
    instructions: `Work as ${id}`,
    ...more,
});
const withRoles = (...roles: DelegationRoleProfile[]) => [
    ...builtinRoles().filter(({ id }) => !roles.some(role => role.id === id)),
    ...roles,
];
const ids = ({ roles }: OrganizationRoles) => roles.map(({ id }) => id);

describe.each(DIALECTS)('roles of an Organization on %s', dialect => {
    async function cloud() {
        const c = await automationStore(dialect);
        const machines = new BackendMachines(c.store);
        const call = async <T = any>(
            token: string,
            method: string,
            path: string,
            body?: unknown
        ): Promise<Answer<T>> => {
            const response = await fetch(`http://127.0.0.1:${c.server.port}/v1/${path}`, {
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
        const personal = await c.store.db.write(tx => c.store.ensurePersonalOrganization(tx, c.user.id));
        const device = async (name: string) => {
            const { code } = await c.store.db.write(tx => machines.createPairing(tx, c.people.alice.principal));
            const paired = await c.store.db.write(tx =>
                machines.pair(tx, { code, machineKey: crypto.randomUUID(), name, platform: 'linux', arch: 'x64' })
            );
            return paired.credential.token;
        };
        return {
            ...c,
            call,
            personal,
            device,
            move: (token: string, roles: DelegationRoleProfile[]) => call(token, 'POST', 'roles/import', { roles }),
            read: async (teamId: string, token = c.people.alice.token) =>
                c.ok(await call<OrganizationRoles>(token, 'GET', `organizations/${teamId}/roles`)),
            save: (teamId: string, roles: DelegationRoleProfile[], revision: number, token = c.people.alice.token) =>
                call(token, 'PUT', `organizations/${teamId}/roles`, { roles, revision }),
        };
    }

    test('a team Organization starts with the built-in roles, and a stale save is refused with the list of now', async () => {
        const c = await cloud();
        expect(await c.read(c.org.id)).toEqual({
            teamId: c.org.id,
            roles: builtinRoles(),
            revision: 0,
            canEdit: true,
        });

        expect((await c.save(c.org.id, withRoles(custom('security')), 0)).body).toMatchObject({ revision: 1 });
        const stale = await c.save(c.org.id, builtinRoles(), 0, c.people.dan.credential.token);
        expect(stale.status).toBe(409);
        expect(stale.body).toMatchObject({ reason: 'stale', current: { revision: 1, canEdit: true } });
        expect(ids(stale.body.current)).toContain('security');
        expect(ids(await c.read(c.org.id))).toContain('security');
    });

    test('a member reads and does not change, and an outsider learns nothing', async () => {
        const c = await cloud();
        await c.save(c.org.id, withRoles(custom('security')), 0);
        const bob = c.people.bob.credential.token;
        const carol = c.people.carol.credential.token;

        const seen = await c.read(c.org.id, bob);
        expect(seen.canEdit).toBe(false);
        expect(ids(seen)).toContain('security');
        expect((await c.save(c.org.id, builtinRoles(), 1, bob)).status).toBe(403);
        // The device of an administrator acts for agents, which change no roles.
        expect((await c.save(c.org.id, builtinRoles(), 1, c.laptop.token)).status).not.toBe(200);

        for (const teamId of [c.org.id, c.personal, 'nothing']) {
            const refused = await c.call(carol, 'GET', `organizations/${teamId}/roles`);
            expect(refused.status).toBe(404);
            expect(JSON.stringify(refused.body)).not.toContain('security');
            expect((await c.save(teamId, builtinRoles(), 1, carol)).status).toBe(404);
        }
        expect((await c.call(carol, 'GET', `spaces/${c.space.id}/settings/resolved`)).status).toBe(403);
        expect((await c.call(bob, 'GET', `organizations/${c.personal}/roles`)).status).toBe(404);
        expect(await c.read(c.org.id)).toMatchObject({ revision: 1 });
    });

    test('refuses a list without Default, with an ID twice, with unknown fields or too large', async () => {
        const c = await cloud();
        const long = Array.from({ length: 60 }, (_, index) =>
            custom(`role-${index}`, { instructions: 'я'.repeat(20_000) })
        );
        expect(Buffer.byteLength(JSON.stringify(long))).toBeGreaterThan(MAX_ORGANIZATION_ROLES_BYTES);
        for (const roles of [
            builtinRoles().filter(({ id }) => id !== 'default'),
            [...builtinRoles(), custom('a'), custom('a')],
            [...builtinRoles(), { ...custom('a'), anything: true }],
            builtinRoles().map(role => (role.id === 'default' ? { ...role, assignable: true } : role)),
            [...builtinRoles(), ...long],
        ])
            expect((await c.save(c.org.id, roles as DelegationRoleProfile[], 0)).status).toBeGreaterThanOrEqual(400);
        expect(await c.read(c.org.id)).toMatchObject({ revision: 0 });
        // An ordinary list of this size is over the limit of other requests.
        expect((await c.save(c.org.id, [...builtinRoles(), ...long.slice(0, 20)], 0)).status).toBe(200);
    });

    test('the first device fills the Personal organization and a later one adds only what is missing', async () => {
        const c = await cloud();
        const [first, second] = [await c.device('First'), await c.device('Second')];
        // The first device removed QA and changed Review.
        const own = withRoles(custom('review', { label: 'Strict review' }), custom('writer')).filter(
            ({ id }) => id !== 'qa'
        );
        expect((await c.move(first, own)).body).toEqual({ moved: true });
        expect(await c.read(c.personal)).toMatchObject({ roles: own, revision: 1, personal: true });

        expect(
            (await c.move(second, withRoles(custom('review', { label: 'Lenient review' }), custom('artist')))).body
        ).toEqual({ moved: true });
        const both = await c.read(c.personal);
        expect(both.roles).toEqual([...own, custom('artist')]);
        expect(both.revision).toBe(2);
        // Nobody else's list changed.
        expect(await c.read(c.org.id)).toMatchObject({ revision: 0 });
    });

    test('a built-in role changed on a later device replaces one nobody changed', async () => {
        const c = await cloud();
        expect((await c.move(await c.device('First'), builtinRoles())).body).toEqual({ moved: true });
        const strict = custom('review', { instructions: 'READ ONLY', deny: { categories: ['git'] } });
        // The list is as long as before, and it is another list.
        await c.move(await c.device('Second'), withRoles(strict));
        const both = await c.read(c.personal);
        expect(both.roles.find(({ id }) => id === 'review')).toEqual(strict);
        expect(both.roles).toHaveLength(builtinRoles().length);
        expect(both.revision).toBe(2);
        // Changed in both places: what the Organization has stays.
        await c.move(await c.device('Third'), withRoles(custom('review', { instructions: 'Be kind' })));
        expect((await c.read(c.personal)).roles).toEqual(both.roles);
    });

    test('a device is moved once: not again after a restart, nor over what an administrator did', async () => {
        const c = await cloud();
        const device = await c.device('Laptop 2');
        await c.move(device, withRoles(custom('writer'), custom('artist')));
        // The answer was lost and the daemon started again: the same request comes twice.
        await c.restart();
        expect((await c.move(device, withRoles(custom('writer'), custom('artist')))).body).toEqual({ moved: false });
        expect(await c.read(c.personal)).toMatchObject({ revision: 1 });

        const edited = withRoles(custom('writer', { instructions: 'Edited by hand' }));
        expect((await c.save(c.personal, edited, 1)).status).toBe(200);
        expect((await c.move(device, withRoles(custom('writer'), custom('artist')))).body).toEqual({ moved: false });
        expect((await c.read(c.personal)).roles).toEqual(edited);

        // A device with nothing new does not make a stale revision of the one a person is editing.
        expect((await c.move(await c.device('Third'), withRoles(custom('writer')))).body).toEqual({ moved: true });
        expect(await c.read(c.personal)).toMatchObject({ roles: edited, revision: 2 });
    });

    test('two devices that connect at once lose nothing', async () => {
        const c = await cloud();
        const devices = await Promise.all(['A', 'B', 'C'].map(name => c.device(name)));
        const moved = await Promise.all(
            devices.map((token, index) => c.move(token, withRoles(custom(`own-${index}`), custom('shared'))))
        );
        expect(moved.map(({ status }) => status)).toEqual([200, 200, 200]);
        const list = ids(await c.read(c.personal));
        expect(list.filter(id => id.startsWith('own-')).sort()).toEqual(['own-0', 'own-1', 'own-2']);
        expect(list.filter(id => id === 'shared')).toHaveLength(1);
    });

    test('only a device moves roles, and the settings of a Space carry those of its Organization', async () => {
        const c = await cloud();
        expect((await c.move(c.people.alice.token, builtinRoles())).status).toBe(403);
        // Bob has no Personal organization here.
        expect((await c.move(c.bobs.token, builtinRoles())).status).toBe(404);

        await c.save(c.org.id, withRoles(custom('security')), 0);
        const resolved = await c.call(c.laptop.token, 'GET', `spaces/${c.space.id}/settings/resolved`);
        expect(resolved.body.roles).toMatchObject({ teamId: c.org.id, revision: 1 });
        expect(ids(resolved.body.roles)).toContain('security');
        expect(resolved.body.values.delegation).toEqual({});
    });

    test('an automation names a role of the Organization, and a missing one is a problem at its place', async () => {
        const c = await cloud();
        const flow = [{ agent: 'lead', role: 'Security', do: 'Look at it' }];
        const check = async () =>
            c.ok(
                await c.alice<{ ok: boolean; problems: AutomationValidationIssue[] }>('POST', 'automations/check', {
                    document: c.document({ flow }),
                })
            );
        const missing = await check();
        expect(missing.ok).toBe(false);
        expect(missing.problems).toEqual([
            expect.objectContaining({ path: 'flow[0].role', message: 'There is no role "Security"' }),
        ]);

        await c.save(c.org.id, withRoles(custom('role-1', { label: 'Security' })), 0);
        expect(await check()).toMatchObject({ ok: true, problems: [] });
        const automation = await c.create({ flow });
        // The name follows the role, and a role that is gone is said.
        await c.save(c.org.id, withRoles(custom('role-1', { label: 'Safety' })), 1);
        expect((await c.get(automation.id)).document.flow[0]).toMatchObject({ role: 'Safety' });
        await c.save(c.org.id, builtinRoles(), 2);
        expect((await c.get(automation.id)).problem).toBe('role_missing');
    });
});
