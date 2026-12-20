import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BackendMachines } from '../src/backend/machines';
import { startBackend } from '../src/backend/server';
import { BackendSettingsService } from '../src/backend/settings';
import { BackendStore } from '../src/backend/store';
import { BackendTasks } from '../src/backend/tasks';

import type { BackendPrincipal } from '@clowdy/protocol';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});
/**
 * Two Organizations on one backend. Acme: Ada (administrator), Sam (member, Selected Spaces: Web) and Al (member, All Spaces),
 * with the Spaces Web and Ops. Globex: Gil (administrator) with Labs; Ada is also a plain member there. Sam owns a machine.
 */
async function fixture() {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-backend-access-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const store = await BackendStore.openSqlite(directory);
    cleanup.push(() => store.close());
    const { admin } = (await store.db.write(tx => store.bootstrap(tx)))!;
    const root = admin.principal;
    const person = async (name: string) => await store.db.write(tx => store.createUser(tx, root, name));
    const ada = await person('Ada');
    const sam = await person('Sam');
    const al = await person('Al');
    const gil = await person('Gil');
    const acme = await store.db.write(tx => store.createTeam(tx, root, 'Acme', ada.user.id));
    const globex = await store.db.write(tx => store.createTeam(tx, root, 'Globex', gil.user.id));
    const web = await store.db.write(tx => store.createSpace(tx, ada.credential.principal, acme.id, 'Web'));
    const ops = await store.db.write(tx => store.createSpace(tx, ada.credential.principal, acme.id, 'Ops'));
    const labs = await store.db.write(tx => store.createSpace(tx, gil.credential.principal, globex.id, 'Labs'));
    await store.db.write(tx =>
        store.setMembership(tx, root, acme.id, sam.user.id, {
            role: 'member',
            spaceAccess: 'selected',
            spaceIds: [web.id],
        })
    );
    await store.db.write(tx => store.setMembership(tx, root, acme.id, al.user.id, 'member'));
    await store.db.write(tx => store.setMembership(tx, root, globex.id, ada.user.id, 'member'));
    const tasks = new BackendTasks(store);
    const machines = new BackendMachines(store);
    const pairing = await store.db.write(tx => machines.createPairing(tx, root, sam.user.id));
    const machine = await store.db.write(tx =>
        machines.pair(tx, {
            code: pairing.code,
            machineKey: 'sam-key',
            name: 'Sam laptop',
            platform: 'linux',
            arch: 'x64',
        })
    );
    const worker = machine.credential.principal;
    const machineToken = machine.credential.token;
    const as = (person: {
        credential: {
            principal: BackendPrincipal;
        };
    }) => person.credential.principal;
    return {
        directory,
        store,
        root,
        ada,
        sam,
        al,
        gil,
        acme,
        globex,
        web,
        ops,
        labs,
        tasks,
        machines,
        worker,
        machineToken,
        as,
    };
}
const ids = (
    items: {
        id: string;
    }[]
) => items.map(item => item.id).sort();
const code = async (work: () => unknown) => {
    try {
        await work();
    } catch (error) {
        return (
            error as {
                code?: string;
            }
        ).code;
    }
    return 'ok';
};
test('All and Selected Spaces decide listing, reads and Space creation across two Organizations', async () => {
    const { store, root, ada, sam, al, gil, acme, globex, web, ops, labs, tasks, as } = await fixture();
    expect(ids(await store.db.read(tx => store.spaces(tx, as(ada))))).toEqual(ids([web, ops, labs]));
    expect(ids(await store.db.read(tx => store.spaces(tx, as(sam))))).toEqual([web.id]);
    expect(ids(await store.db.read(tx => store.spaces(tx, as(al))))).toEqual(ids([web, ops]));
    expect(ids(await store.db.read(tx => store.spaces(tx, as(gil))))).toEqual([labs.id]);
    expect(await code(async () => await store.db.write(tx => tasks.board(tx, as(sam), ops.id)))).toBe('forbidden');
    expect(await code(async () => await store.db.write(tx => tasks.board(tx, as(gil), web.id)))).toBe('forbidden');
    expect(await code(async () => await store.db.read(tx => store.space(tx, as(sam), ops.id)))).toBe('forbidden');
    // A later Space reaches All Spaces members at once and stays out of a Selected member's reach.
    const later = await store.db.write(tx => store.createSpace(tx, as(ada), acme.id, 'Later'));
    expect((await store.db.read(tx => store.spaces(tx, as(al)))).map(space => space.id)).toContain(later.id);
    expect((await store.db.read(tx => store.spaces(tx, as(sam)))).map(space => space.id)).not.toContain(later.id);
    // Only administrators of that Organization make shared Spaces; membership elsewhere confers nothing.
    expect(await code(async () => await store.db.write(tx => store.createSpace(tx, as(al), acme.id, 'Nope')))).toBe(
        'forbidden'
    );
    expect(await code(async () => await store.db.write(tx => store.createSpace(tx, as(ada), globex.id, 'Nope')))).toBe(
        'forbidden'
    );
    expect(await code(async () => await store.db.write(tx => store.createSpace(tx, root, acme.id, 'Nope')))).toBe(
        'forbidden'
    );
    // IDs are random, so the listing order is not the creation order.
    expect((await store.db.read(tx => store.teams(tx, as(ada)))).sort((a, b) => a.name.localeCompare(b.name))).toEqual([
        { ...acme, role: 'admin' },
        { ...globex, role: 'member' },
    ]);
    expect(
        (await store.db.read(tx => store.memberships(tx, root, acme.id))).find(m => m.userId === sam.user.id)
    ).toEqual({
        teamId: acme.id,
        userId: sam.user.id,
        role: 'member',
        spaceAccess: 'selected',
        spaceIds: [web.id],
    });
});
test("the people directory of an Organization follows the caller's Spaces; administrators see everyone", async () => {
    const { store, root, ada, sam, al, gil, acme, ops, as } = await fixture();
    const pat = await store.db.write(tx => store.createUser(tx, root, 'Pat'));
    await store.db.write(tx =>
        store.setMembership(tx, root, acme.id, pat.user.id, {
            role: 'member',
            spaceAccess: 'selected',
            spaceIds: [ops.id],
        })
    );
    const names = async (person: {
        credential: {
            principal: BackendPrincipal;
        };
    }) => (await store.db.read(tx => store.users(tx, as(person), acme.id))).map(user => user.name).sort();
    expect(await names(ada)).toEqual(['Ada', 'Al', 'Pat', 'Sam']);
    expect(await names(al)).toEqual(['Ada', 'Al', 'Pat', 'Sam']);
    // Sam reaches Web only: Pat, who reaches Ops only, stays out of Sam's directory, and Sam out of Pat's.
    expect(await names(sam)).toEqual(['Ada', 'Al', 'Sam']);
    expect(await names(pat)).toEqual(['Ada', 'Al', 'Pat']);
    // A Selected member with no Space sees only themself; a disabled account leaves every directory.
    await store.db.write(tx =>
        store.setMembership(tx, as(ada), acme.id, sam.user.id, {
            role: 'member',
            spaceAccess: 'selected',
            spaceIds: [],
        })
    );
    expect(await names(sam)).toEqual(['Sam']);
    expect(await names(ada)).toEqual(['Ada', 'Al', 'Pat', 'Sam']);
    await store.db.write(tx => store.setUserDisabled(tx, root, pat.user.id, true));
    expect(await names(ada)).toEqual(['Ada', 'Al', 'Sam']);
    // Another Organization's directory is closed to non-members; the server administrator lists every account.
    expect(await code(async () => await store.db.read(tx => store.users(tx, as(gil), acme.id)))).toBe('forbidden');
    expect((await store.db.read(tx => store.users(tx, root))).find(user => user.id === pat.user.id)).toEqual({
        id: pat.user.id,
        name: 'Pat',
        disabled: true,
    });
});
test('assignees and AI profiles follow exact Space access and keep historical attribution', async () => {
    const { store, ada, sam, al, acme, web, ops, tasks, as } = await fixture();
    const names = async (spaceId: string) =>
        (await store.db.write(tx => tasks.assignees(tx, as(ada), spaceId))).map(item => item.name);
    expect(await names(web.id)).toEqual(['Ada', 'Al', 'Sam']);
    expect(await names(ops.id)).toEqual(['Ada', 'Al']);
    const task = await store.db.write(tx => tasks.create(tx, as(ada), ops.id, { title: 'Deploy' }));
    expect(
        await code(
            async () =>
                await store.db.write(tx => tasks.update(tx, as(ada), ops.id, task.id, { assigneeUserId: sam.user.id }))
        )
    ).toBe('invalid');
    await store.db.write(tx => tasks.update(tx, as(ada), ops.id, task.id, { assigneeUserId: al.user.id }));
    // Al narrows to Web: no longer eligible in Ops, yet the existing assignment stays and survives other edits.
    await store.db.write(tx =>
        store.setMembership(tx, as(ada), acme.id, al.user.id, {
            role: 'member',
            spaceAccess: 'selected',
            spaceIds: [web.id],
        })
    );
    expect(await names(ops.id)).toEqual(['Ada']);
    const edited = await store.db.write(tx =>
        tasks.update(tx, as(ada), ops.id, task.id, { title: 'Deploy now', assigneeUserId: al.user.id })
    );
    expect(edited.assigneeUserId).toBe(al.user.id);
    expect(
        await code(
            async () => await store.db.write(tx => tasks.update(tx, as(ada), ops.id, task.id, { assigneeUserId: null }))
        )
    ).toBe('ok');
    expect(
        await code(
            async () =>
                await store.db.write(tx => tasks.update(tx, as(ada), ops.id, task.id, { assigneeUserId: al.user.id }))
        )
    ).toBe('invalid');
    // Shared AI profiles: administrators manage, members read and assign.
    const profile = {
        id: 'ai_00000000-0000-0000-0000-000000000001',
        name: 'Writer',
        role: 'Marketing',
        instructions: 'Write',
    };
    expect(await code(async () => await store.db.write(tx => tasks.saveAiMember(tx, as(sam), web.id, profile)))).toBe(
        'forbidden'
    );
    await store.db.write(tx => tasks.saveAiMember(tx, as(ada), web.id, profile));
    expect((await store.db.write(tx => tasks.aiMembers(tx, as(sam), web.id))).map(member => member.id)).toEqual([
        'ai_00000000-0000-0000-0000-000000000001',
    ]);
    const draft = await store.db.write(tx =>
        tasks.create(tx, as(sam), web.id, {
            title: 'Post',
            assigneeUserId: 'ai_00000000-0000-0000-0000-000000000001',
        })
    );
    expect(draft.assigneeUserId).toBe('ai_00000000-0000-0000-0000-000000000001');
    // An edit that sends the whole task back, its current AI assignee included, keeps that assignee.
    await store.db.write(tx =>
        tasks.update(tx, as(sam), web.id, draft.id, {
            title: 'Post v2',
            assigneeUserId: 'ai_00000000-0000-0000-0000-000000000001',
        })
    );
    expect((await store.db.write(tx => tasks.detail(tx, as(ada), web.id, draft.id))).task.assigneeUserId).toBe(
        'ai_00000000-0000-0000-0000-000000000001'
    );
});
test('an administrator reads no private chat tasks of another person and settings follow the role', async () => {
    const { ada, sam, web, tasks, machines, worker, as, acme, store } = await fixture();
    await store.db.write(tx =>
        machines.setSpaceGrant(
            tx,
            as(sam),
            (
                worker as {
                    machineId: string;
                }
            ).machineId,
            web.id,
            true
        )
    );
    await store.db.write(tx => tasks.registerMachineChat(tx, worker, web.id, 'chat_sam', {}, {}));
    const task = await store.db.write(tx => tasks.create(tx, as(sam), web.id, { title: 'Sam work' }));
    await store.db.write(tx => tasks.recordLocalChat(tx, worker, web.id, task.id, { chatId: 'chat_sam' }, {}));
    expect(await code(async () => await store.db.write(tx => tasks.linkedTasks(tx, as(ada), web.id, 'chat_sam')))).toBe(
        'not_found'
    );
    expect(
        (await store.db.write(tx => tasks.linkedTasks(tx, as(sam), web.id, 'chat_sam'))).map(item => item.id)
    ).toEqual([task.id]);
    const settings = new BackendSettingsService(store);
    expect(
        await code(
            async () =>
                await store.db.write(tx => settings.put(tx, as(sam), 'team', acme.id, { values: {}, revision: 0 }))
        )
    ).toBe('forbidden');
    expect(
        (await store.db.write(tx => settings.put(tx, as(ada), 'team', acme.id, { values: {}, revision: 0 }))).revision
    ).toBe(1);
    expect((await store.db.read(tx => settings.resolved(tx, as(sam), web.id))).canEditPolicy).toBe(false);
    expect((await store.db.read(tx => settings.resolved(tx, as(ada), web.id))).canEditPolicy).toBe(true);
});
test('narrowing access revokes at once: claims released, grants removed, revision moved, grants never widen', async () => {
    const { store, ada, sam, acme, web, ops, tasks, machines, worker, as } = await fixture();
    const machineId = (
        worker as {
            machineId: string;
        }
    ).machineId;
    // A grant for a Space the owner does not reach is refused as unknown.
    expect(
        await code(async () => await store.db.write(tx => machines.setSpaceGrant(tx, as(sam), machineId, ops.id, true)))
    ).toBe('not_found');
    await store.db.write(tx => machines.setSpaceGrant(tx, as(sam), machineId, web.id, true));
    const task = await store.db.write(tx => tasks.create(tx, as(sam), web.id, { title: 'Claimed' }));
    await store.db.write(tx => tasks.registerMachineChat(tx, worker, web.id, 'chat_w', {}, {}));
    await store.db.write(tx => tasks.claim(tx, worker, web.id, task.id, { chatId: 'chat_w' }));
    const before = (await store.db.write(tx => tasks.revision(tx, as(ada), web.id))).revision;
    await store.db.write(tx =>
        store.setMembership(tx, as(ada), acme.id, sam.user.id, {
            role: 'member',
            spaceAccess: 'selected',
            spaceIds: [ops.id],
        })
    );
    expect(await code(async () => await store.db.write(tx => tasks.board(tx, as(sam), web.id)))).toBe('forbidden');
    expect(await code(async () => await store.db.write(tx => tasks.board(tx, worker, web.id)))).toBe('forbidden');
    expect((await store.db.write(tx => tasks.revision(tx, as(ada), web.id))).revision).toBeGreaterThan(before);
    expect((await store.db.write(tx => tasks.detail(tx, as(ada), web.id, task.id))).task.claim).toBeNull();
    expect((await store.db.write(tx => machines.get(tx, as(sam), machineId, false))).spaceIds).not.toContain(web.id);
    // Access back: the old grant does not come back by itself.
    await store.db.write(tx =>
        store.setMembership(tx, as(ada), acme.id, sam.user.id, { role: 'member', spaceAccess: 'all' })
    );
    expect(await code(async () => await store.db.write(tx => tasks.board(tx, worker, web.id)))).toBe('forbidden');
});
test('Organization administrators manage their own members only and the final administrator stays', async () => {
    const { directory, store, root, ada, sam, al, gil, acme, globex, as } = await fixture();
    expect(
        await code(
            async () => await store.db.write(tx => store.setMembership(tx, as(ada), acme.id, gil.user.id, 'member'))
        )
    ).toBe('forbidden');
    expect(
        await code(
            async () => await store.db.write(tx => store.setMembership(tx, as(ada), globex.id, ada.user.id, 'admin'))
        )
    ).toBe('forbidden');
    expect(
        await code(async () => await store.db.write(tx => store.setMembership(tx, as(al), acme.id, sam.user.id, null)))
    ).toBe('forbidden');
    expect(await code(async () => await store.db.read(tx => store.memberships(tx, as(al), acme.id)))).toBe('forbidden');
    expect(
        await code(
            async () => await store.db.write(tx => store.setMembership(tx, as(ada), acme.id, ada.user.id, 'member'))
        )
    ).toBe('conflict');
    expect(
        await code(async () => await store.db.write(tx => store.setMembership(tx, root, acme.id, ada.user.id, null)))
    ).toBe('conflict');
    expect(await code(async () => await store.db.write(tx => store.setUserDisabled(tx, root, ada.user.id, true)))).toBe(
        'conflict'
    );
    expect(
        await code(
            async () =>
                await store.db.write(tx =>
                    store.setMembership(tx, as(ada), acme.id, sam.user.id, { role: 'member', spaceIds: [] })
                )
        )
    ).toBe('invalid');
    // Two administrators demote each other through separate connections: the write lock lets only the first pass.
    await store.db.write(tx => store.setMembership(tx, as(ada), acme.id, al.user.id, 'admin'));
    const other = await BackendStore.openSqlite(directory);
    cleanup.push(() => other.close());
    await store.db.write(tx => store.setMembership(tx, as(ada), acme.id, ada.user.id, 'member'));
    expect(
        await code(
            async () => await other.db.write(tx => other.setMembership(tx, as(al), acme.id, al.user.id, 'member'))
        )
    ).toBe('conflict');
    expect(await store.db.read(tx => store.access.activeAdmins(tx, acme.id))).toBe(1);
});
test('disabled accounts stop everywhere at once and come back; recovery rotates the credential; changes are audited', async () => {
    const { store, root, ada, sam, al, gil, acme, globex, web, tasks, machines, worker, machineToken, as } =
        await fixture();
    await store.db.write(tx => store.setUserDisabled(tx, root, al.user.id, true));
    expect(await code(async () => await store.db.read(tx => store.authenticate(tx, al.credential.token)))).toBe(
        'unauthorized'
    );
    expect((await store.db.write(tx => tasks.assignees(tx, as(ada), web.id))).map(item => item.name)).toEqual([
        'Ada',
        'Sam',
    ]);
    expect((await store.db.read(tx => store.users(tx, root))).find(user => user.id === al.user.id)).toEqual({
        id: al.user.id,
        name: 'Al',
        disabled: true,
    });
    await store.db.write(tx => store.setUserDisabled(tx, root, al.user.id, false));
    expect(await store.db.read(tx => store.authenticate(tx, al.credential.token))).toEqual(as(al));
    // A disabled owner's machine stops too: its worker credential, its use by others and new pairing codes.
    await store.db.write(tx => store.setUserDisabled(tx, root, sam.user.id, true));
    expect(await code(async () => await store.db.read(tx => store.authenticate(tx, machineToken)))).toBe(
        'unauthorized'
    );
    expect(
        await code(
            async () =>
                await store.db.write(tx =>
                    machines.get(
                        tx,
                        as(ada),
                        (
                            worker as {
                                machineId: string;
                            }
                        ).machineId,
                        false
                    )
                )
        )
    ).toBe('not_found');
    expect(await code(async () => await store.db.write(tx => machines.createPairing(tx, root, sam.user.id)))).toBe(
        'forbidden'
    );
    await store.db.write(tx => store.setUserDisabled(tx, root, sam.user.id, false));
    expect(await store.db.read(tx => store.authenticate(tx, machineToken))).toEqual(worker);
    const recovered = await store.db.write(tx => store.resetCredential(tx, root, sam.user.id));
    expect(await code(async () => await store.db.read(tx => store.authenticate(tx, sam.credential.token)))).toBe(
        'unauthorized'
    );
    expect(await store.db.read(tx => store.authenticate(tx, recovered.credential.token))).toEqual(as(sam));
    const server = startBackend(store);
    cleanup.push(() => server.stop(true));
    const get = (token: string, path: string) =>
        fetch(`http://127.0.0.1:${server.port}/v1/${path}`, {
            headers: { authorization: `Bearer ${token}`, 'x-clowdy-backend-protocol': '1' },
        });
    const audit = await (await get(ada.credential.token, `audit?teamId=${acme.id}`)).json();
    expect(audit.events.map((event: { action: string }) => event.action)).toEqual([
        'organization.created',
        'membership.set',
        'space.created',
        'space.created',
        'membership.set',
        'membership.set',
        // Account events reach the administrators of the account's Organizations.
        'user.disabled',
        'user.enabled',
        'user.disabled',
        'user.enabled',
        'credential.reset',
    ]);
    expect(audit.events[4]).toMatchObject({
        actor: { kind: 'admin' },
        userId: sam.user.id,
        detail: { role: 'member', spaceAccess: 'selected', spaceIds: [web.id] },
    });
    expect((await get(al.credential.token, `audit?teamId=${acme.id}`)).status).toBe(403);
    expect((await get(ada.credential.token, 'audit')).status).toBe(403);
    // Ada belongs to Acme and Globex: Globex's administrator sees the reset, but not that Ada is also in Acme.
    await store.db.write(tx => store.resetCredential(tx, root, ada.user.id));
    const globexEvents = (await store.db.read(tx => store.auditEvents(tx, as(gil), { teamId: globex.id }))).events;
    expect(globexEvents.at(-1)).toMatchObject({
        action: 'credential.reset',
        userId: ada.user.id,
        detail: { teamIds: [globex.id] },
    });
    expect(JSON.stringify(globexEvents)).not.toContain(acme.id);
    const everything = await store.db.read(tx => store.auditEvents(tx, root, {}));
    expect(everything.events.map(event => event.action)).toContain('credential.reset');
    expect(JSON.stringify(everything)).not.toContain(recovered.credential.token);
});
test('pairing owner overrides and worker access cannot confer client authority', async () => {
    const { store, sam, ada, worker, machineToken, machines, as } = await fixture();
    const pairing = await store.db.write(tx => machines.createPairing(tx, as(sam), ada.user.id));
    const paired = await store.db.write(tx =>
        machines.pair(tx, {
            code: pairing.code,
            machineKey: 'owner-check',
            name: 'Fixture',
            platform: 'linux',
            arch: 'x64',
        })
    );
    expect(paired.machine.ownerUserId).toBe(sam.user.id);
    expect(await code(async () => await store.db.write(tx => machines.createPairing(tx, worker, ada.user.id)))).toBe(
        'forbidden'
    );
    const server = startBackend(store);
    cleanup.push(() => server.stop(true));
    const response = await fetch(`http://127.0.0.1:${server.port}/v1/pairings`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${machineToken}`,
            'x-clowdy-backend-protocol': '1',
            'content-type': 'application/json',
        },
        body: JSON.stringify({ ownerUserId: ada.user.id }),
    });
    expect(response.status).toBe(403);
    const memberResponse = await fetch(`http://127.0.0.1:${server.port}/v1/pairings`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${sam.credential.token}`,
            'x-clowdy-backend-protocol': '1',
            'content-type': 'application/json',
        },
        body: JSON.stringify({ ownerUserId: ada.user.id }),
    });
    expect(memberResponse.status).toBe(200);
    const memberPairing = await memberResponse.json();
    const memberMachine = await store.db.write(tx =>
        machines.pair(tx, {
            code: memberPairing.code,
            machineKey: 'http-owner-check',
            name: 'Fixture',
            platform: 'linux',
            arch: 'x64',
        })
    );
    expect(memberMachine.machine.ownerUserId).toBe(sam.user.id);
});
