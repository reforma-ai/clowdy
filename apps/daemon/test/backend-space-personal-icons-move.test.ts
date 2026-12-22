import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BackendAuth } from '../src/backend/auth';
import { BackendMachines } from '../src/backend/machines';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { MAX_SPACE_ICON_BYTES } from '../src/backend/store/spaceIcons';
import { BackendTasks } from '../src/backend/tasks';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture() {
    const dir = mkdtempSync(join(tmpdir(), 'backend-space-personal-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = await BackendStore.openSqlite(dir);
    cleanup.push(() => store.close());
    const local = (await store.db.write(tx => store.bootstrap(tx)))!;
    const auth = new BackendAuth(store);
    const machines = new BackendMachines(store);
    const tasks = new BackendTasks(store);
    const server = startBackend(store, { web: { respond: () => undefined } });
    cleanup.push(() => server.stop(true));
    const origin = `http://127.0.0.1:${server.port}`;

    const api = async (
        token: string,
        method: string,
        path: string,
        body?: unknown,
        headers?: Record<string, string>
    ) => {
        const init: RequestInit = {
            method,
            headers: {
                authorization: `Bearer ${token}`,
                'x-clowdy-backend-protocol': '1',
                ...(body !== undefined && !(body instanceof Uint8Array) ? { 'content-type': 'application/json' } : {}),
                ...headers,
            },
        };
        if (body !== undefined) {
            init.body = body instanceof Uint8Array ? Buffer.from(body) : JSON.stringify(body);
        }
        return await fetch(`${origin}/v1/${path}`, init);
    };

    const loginBrowser = async (userId: string, loginName: string) => {
        await auth.setup(
            await store.db.write(tx => auth.setupLink(tx, local.admin.principal, userId)),
            loginName,
            'synthetic password 123'
        );
        const res = await fetch(`${origin}/auth/login`, {
            method: 'POST',
            headers: { origin, 'content-type': 'application/json' },
            body: JSON.stringify({ login: loginName, password: 'synthetic password 123' }),
        });
        const session = (await res.json()) as { apiToken: string; proof: string; csrf: string };
        return {
            apiToken: session.apiToken,
            headers: {
                origin,
                cookie: res.headers.get('set-cookie')!.split(';')[0]!,
                'x-clowdy-proof': session.proof,
                'x-clowdy-csrf': session.csrf,
            },
        };
    };

    return { store, local, auth, machines, tasks, server, origin, api, loginBrowser };
}

test('canonical Personal Space is unique per account, requires Personal organization, and merges tasks cleanly', async () => {
    const { store, local, tasks, api } = await fixture();
    const otherOrg = await store.db.write(async tx =>
        store.createTeam(tx, local.admin.principal, 'Team Org', local.user.id)
    );

    const rejected = await api(local.client.token, 'POST', 'spaces', {
        teamId: otherOrg.id,
        name: 'Personal',
        personal: true,
    });
    expect(rejected.status).toBe(400);

    const createdRes = await api(local.client.token, 'POST', 'spaces', {
        teamId: local.team.id,
        name: 'Personal',
        personal: true,
    });
    expect(createdRes.status).toBe(200);
    const created = (await createdRes.json()) as { id: string; personal?: boolean };
    expect(created.personal).toBe(true);

    // Second creation from another machine returns the same canonical Space idempotently.
    const secondRes = await api(local.client.token, 'POST', 'spaces', {
        teamId: local.team.id,
        name: 'Personal',
        personal: true,
    });
    expect(secondRes.status).toBe(200);
    expect((await secondRes.json()).id).toBe(created.id);

    // Even if archived, canonical Personal lookup unarchives and returns it.
    await store.db.write(tx =>
        store.updateSpace(tx, local.client.principal, local.team.id, created.id, { archived: true })
    );
    const restoredRes = await api(local.client.token, 'POST', 'spaces', {
        teamId: local.team.id,
        name: 'Personal',
        personal: true,
    });
    expect(restoredRes.status).toBe(200);
    const restored = (await restoredRes.json()) as { id: string; archivedAt: number | null; personal?: boolean };
    expect(restored.id).toBe(created.id);
    expect(restored.archivedAt).toBeNull();
    expect(restored.personal).toBe(true);

    const firstImport = await api(local.client.token, 'POST', `spaces/${created.id}/import`, {
        mode: 'merge',
        prefix: 'PER',
        nextNumber: 3,
        statuses: [
            { id: 'st_todo', name: 'To Do', category: 'todo', position: 0 },
            { id: 'st_done', name: 'Done', category: 'done', position: 1 },
        ],
        labels: [{ id: 'lbl_bug', name: 'Bug', color: 'red' }],
        tasks: [
            {
                id: 'tsk_1',
                number: 1,
                title: 'First machine task',
                description: 'from mac 1',
                statusId: 'st_todo',
                priority: 'high',
                estimate: null,
                labelIds: ['lbl_bug'],
                references: [],
                dependsOn: [],
                createdAt: 1000,
                updatedAt: 1000,
            },
        ],
        comments: [{ id: 'cmt_1', taskId: 'tsk_1', body: 'Initial note', createdAt: 1100 }],
    });
    expect(firstImport.status).toBe(200);
    expect(await firstImport.json()).toEqual({
        imported: 1,
        skipped: false,
        merged: false,
        importedTaskIds: ['tsk_1'],
    });

    // Second machine merges its Personal tasks (including colliding task number 1 and duplicate task id).
    const mergeImport = await api(local.client.token, 'POST', `spaces/${created.id}/import`, {
        mode: 'merge',
        prefix: 'PER',
        nextNumber: 5,
        statuses: [
            { id: 'mac2_todo', name: 'To Do', category: 'todo', position: 0 },
            { id: 'mac2_done', name: 'Done', category: 'done', position: 1 },
        ],
        labels: [
            { id: 'mac2_bug', name: 'Bug', color: 'red' },
            { id: 'mac2_feat', name: 'Feature', color: 'blue' },
        ],
        tasks: [
            {
                id: 'tsk_1',
                number: 1,
                title: 'Duplicate ignored',
                description: '',
                statusId: 'mac2_done',
                priority: null,
                estimate: null,
                labelIds: [],
                references: [],
                dependsOn: [],
                createdAt: 1000,
                updatedAt: 1000,
            },
            {
                id: 'tsk_2',
                number: 1,
                title: 'Second machine task',
                description: 'from mac 2',
                statusId: 'mac2_done',
                priority: null,
                estimate: null,
                labelIds: ['mac2_bug', 'mac2_feat'],
                references: [],
                dependsOn: ['tsk_1'],
                createdAt: 2000,
                updatedAt: 2000,
                closedAt: 2500,
            },
        ],
        comments: [
            { id: 'cmt_1', taskId: 'tsk_1', body: 'Should not collide', createdAt: 1100 },
            { id: 'cmt_2', taskId: 'tsk_2', body: 'Second mac note', createdAt: 2100 },
        ],
    });
    expect(mergeImport.status).toBe(200);
    expect(await mergeImport.json()).toEqual({
        imported: 1,
        skipped: false,
        merged: true,
        importedTaskIds: ['tsk_2'],
    });

    const board = await store.db.read(tx => tasks.board(tx, local.client.principal, created.id));
    const labelName = new Map(board.labels.map(l => [l.id, l.name]));
    expect(board.tasks.map(t => [t.id, t.key, t.title, t.statusId, t.labelIds.map(id => labelName.get(id))])).toEqual([
        ['tsk_1', 'PER-1', 'First machine task', 'st_todo', ['Bug']],
        ['tsk_2', 'PER-3', 'Second machine task', 'st_done', ['Bug', 'Feature']],
    ]);
});

test('Space icons upload, serve with sandbox CSP, reject personal/oversized/unauthorized, and clear cleanly', async () => {
    const { store, local, origin, api, loginBrowser } = await fixture();
    const shared = await store.db.write(tx => store.createSpace(tx, local.client.principal, local.team.id, 'Clowdy'));
    const personal = await store.db.write(tx =>
        store.createSpace(tx, local.client.principal, local.team.id, 'Personal', { personal: true })
    );
    const outsider = await store.db.write(tx => store.createUser(tx, local.admin.principal, 'Outsider'));

    const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"></svg>');
    expect(
        (
            await api(local.client.token, 'PUT', `spaces/${personal.id}/icon`, svgBytes, {
                'content-type': 'image/svg+xml',
            })
        ).status
    ).toBe(409);

    expect(
        (
            await api(local.client.token, 'PUT', `spaces/${shared.id}/icon`, new Uint8Array(MAX_SPACE_ICON_BYTES + 1), {
                'content-type': 'image/png',
            })
        ).status
    ).toBe(413);

    const putRes = await api(local.client.token, 'PUT', `spaces/${shared.id}/icon`, svgBytes, {
        'content-type': 'image/svg+xml',
    });
    expect(putRes.status).toBe(200);
    const { iconUpdatedAt } = (await putRes.json()) as { iconUpdatedAt: number };
    expect(typeof iconUpdatedAt).toBe('number');

    const { apiToken } = await loginBrowser(local.user.id, 'owner-user');
    const getBrowserRes = await fetch(`${origin}/v1/spaces/${shared.id}/icon`, {
        headers: {
            authorization: `Bearer ${apiToken}`,
            'x-clowdy-backend-protocol': '1',
            origin,
        },
    });
    expect(getBrowserRes.status).toBe(200);
    expect(getBrowserRes.headers.get('content-type')).toBe('image/svg+xml');
    expect(getBrowserRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(getBrowserRes.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(await getBrowserRes.text()).toContain('<svg');

    expect((await api(outsider.credential.token, 'GET', `spaces/${shared.id}/icon`)).status).toBe(403);

    const listedRes = await api(apiToken, 'GET', 'spaces', undefined, { origin });
    expect(listedRes.status).toBe(200);
    const listed = (await listedRes.json()) as Array<{
        id: string;
        iconUpdatedAt?: number | null;
    }>;
    expect(listed.find(s => s.id === shared.id)?.iconUpdatedAt).toBe(iconUpdatedAt);

    expect((await api(apiToken, 'DELETE', `spaces/${shared.id}/icon`, undefined, { origin })).status).toBe(200);
    expect((await api(apiToken, 'GET', `spaces/${shared.id}/icon`, undefined, { origin })).status).toBe(404);
});

test('moving a Space requires admin in both Organizations, refuses Personal, cleans grants, and keeps eligible machines', async () => {
    const { store, local, machines, tasks, api } = await fixture();
    const targetOrg = await store.db.write(tx =>
        store.createTeam(tx, local.admin.principal, 'Target Org', local.user.id)
    );
    const foreignOrg = await store.db.write(tx => store.createUser(tx, local.admin.principal, 'Foreign Owner'));
    const colleague = await store.db.write(tx => store.createUser(tx, local.admin.principal, 'Colleague'));
    await store.db.write(tx =>
        store.setMembership(tx, local.admin.principal, local.team.id, colleague.user.id, {
            role: 'member',
            spaceAccess: 'all',
        })
    );

    const space = await store.db.write(tx => store.createSpace(tx, local.client.principal, local.team.id, 'Reforma'));
    const personal = await store.db.write(tx =>
        store.createSpace(tx, local.client.principal, local.team.id, 'Personal', { personal: true })
    );

    const ownerPairing = await store.db.write(tx => machines.createPairing(tx, local.client.principal));
    const ownerMachine = await store.db.write(tx =>
        machines.pair(tx, {
            code: ownerPairing.code,
            machineKey: 'owner-mac',
            name: 'Owner Mac',
            platform: 'darwin',
            arch: 'arm64',
        })
    );
    await store.db.write(tx =>
        machines.setSpaceGrant(tx, local.client.principal, ownerMachine.machine.id, space.id, true)
    );

    const colleaguePairing = await store.db.write(tx => machines.createPairing(tx, colleague.credential.principal));
    const colleagueMachine = await store.db.write(tx =>
        machines.pair(tx, {
            code: colleaguePairing.code,
            machineKey: 'colleague-mac',
            name: 'Colleague Mac',
            platform: 'darwin',
            arch: 'arm64',
        })
    );
    await store.db.write(tx =>
        machines.setSpaceGrant(tx, colleague.credential.principal, colleagueMachine.machine.id, space.id, true)
    );

    const task = await store.db.write(tx => tasks.create(tx, local.client.principal, space.id, { title: 'Task 1' }));

    // Foreign org where user is not admin is rejected.
    const foreignTeam = await store.db.write(tx =>
        store.createTeam(tx, local.admin.principal, 'Other Co', foreignOrg.user.id)
    );
    expect((await api(local.client.token, 'PATCH', `spaces/${space.id}`, { teamId: foreignTeam.id })).status).toBe(403);

    // Moving Personal is refused.
    expect((await api(local.client.token, 'PATCH', `spaces/${personal.id}`, { teamId: targetOrg.id })).status).toBe(
        409
    );
    // Clearing Personal icon is refused uniformly.
    expect((await api(local.client.token, 'DELETE', `spaces/${personal.id}/icon`)).status).toBe(409);

    // Space icon > 256 KiB and <= 512 KiB passes pre-dispatch Content-Length gate.
    const mediumIcon = new Uint8Array(300 * 1024).fill(0x89);
    const uploadLarge = await api(local.client.token, 'PUT', `spaces/${space.id}/icon`, mediumIcon, {
        'content-type': 'image/png',
    });
    expect(uploadLarge.status).toBe(200);
    expect((await api(local.client.token, 'DELETE', `spaces/${space.id}/icon`)).status).toBe(200);

    // Valid move succeeds, preserves owner machine grant, drops colleague's machine grant, and keeps task data.
    const moveRes = await api(local.client.token, 'PATCH', `spaces/${space.id}`, { teamId: targetOrg.id });
    expect(moveRes.status).toBe(200);
    const moved = (await moveRes.json()) as { id: string; teamId: string };
    expect(moved.teamId).toBe(targetOrg.id);

    const detail = await store.db.read(tx => tasks.detail(tx, local.client.principal, space.id, task.key));
    expect(detail.task.title).toBe('Task 1');
    expect((await api(colleague.credential.token, 'GET', `spaces/${space.id}`)).status).toBe(403);

    const ownerGrants = await store.db.read(tx =>
        tx.all<{ spaceId: string }>('SELECT "spaceId" FROM machine_grants WHERE "machineId"=$1', [
            ownerMachine.machine.id,
        ])
    );
    expect(ownerGrants.map(g => g.spaceId)).toContain(space.id);

    const colleagueGrants = await store.db.read(tx =>
        tx.all<{ spaceId: string }>('SELECT "spaceId" FROM machine_grants WHERE "machineId"=$1', [
            colleagueMachine.machine.id,
        ])
    );
    expect(colleagueGrants.map(g => g.spaceId)).not.toContain(space.id);

    // Also cleans github_grants and selected-space invitations when moving across Organizations.
    await store.db.write(tx =>
        tx.execute(
            'INSERT INTO github_installations ("installationId", "teamId") VALUES ($1,$2) ON CONFLICT DO NOTHING',
            [9001, targetOrg.id]
        )
    );
    await store.db.write(tx =>
        tx.execute('INSERT INTO github_grants ("spaceId", repository, value, revision) VALUES ($1,$2,$3,$4)', [
            space.id,
            'org/repo',
            JSON.stringify({ spaceId: space.id, repository: 'org/repo', installationId: 9001 }),
            1,
        ])
    );
    const backMove = await api(local.client.token, 'PATCH', `spaces/${space.id}`, { teamId: local.team.id });
    expect(backMove.status).toBe(200);
    expect(await store.db.read(tx => tx.all('SELECT 1 FROM github_grants WHERE "spaceId"=$1', [space.id]))).toEqual([]);
});

test('/v1/* directory, organizations, profile, credentials, and targeted invitations accept/decline work with Bearer auth', async () => {
    const { store, local, api } = await fixture();
    const alice = local.client;
    const bob = await store.db.write(tx => store.createUser(tx, local.admin.principal, 'Bob'));
    await store.db.write(tx =>
        tx.execute('INSERT INTO account_emails ("userId", email, "verifiedAt") VALUES ($1,$2,$3)', [
            bob.user.id,
            'bob@example.com',
            Date.now(),
        ])
    );

    const orgRes = await api(alice.token, 'POST', 'organizations', { name: 'Reforma Lab' });
    expect(orgRes.status).toBe(200);
    const reformaOrg = (await orgRes.json()) as { id: string; shortId: string; name: string };
    expect(reformaOrg.name).toBe('Reforma Lab');

    const orgsRes = await api(alice.token, 'GET', 'organizations');
    expect(orgsRes.status).toBe(200);
    const orgs = (await orgsRes.json()) as Array<{ id: string; personal?: boolean }>;
    expect(orgs.some(o => o.id === local.team.id)).toBe(true);
    expect(orgs.some(o => o.id === reformaOrg.id && !o.personal)).toBe(true);

    const dirRes = await api(alice.token, 'GET', 'directory');
    expect(dirRes.status).toBe(200);
    const dir = (await dirRes.json()) as { account: { id: string }; organizations: Array<{ id: string }> };
    expect(dir.account.id).toBe(local.user.id);
    expect(dir.organizations.map(o => o.id)).toContain(reformaOrg.id);

    const profileRes = await api(alice.token, 'POST', 'profile', { name: 'Alice Updated' });
    expect(profileRes.status).toBe(200);
    expect(((await profileRes.json()) as { name: string }).name).toBe('Alice Updated');
    expect(((await (await api(alice.token, 'GET', 'profile')).json()) as { name: string }).name).toBe('Alice Updated');

    const credsRes = await api(alice.token, 'GET', 'credentials');
    expect(credsRes.status).toBe(200);
    const creds = (await credsRes.json()) as Array<{ id: string }>;
    expect(creds.length).toBeGreaterThanOrEqual(1);

    const inviteRes = await api(alice.token, 'POST', 'invitations', {
        teamId: reformaOrg.id,
        role: 'member',
        spaceAccess: 'all',
        email: 'Bob@Example.com',
    });
    expect(inviteRes.status).toBe(200);
    const createdInvite = (await inviteRes.json()) as { id: string; inviteeEmail?: string };
    expect(createdInvite.inviteeEmail).toBe('bob@example.com');

    const bobMineRes = await api(bob.credential.token, 'GET', 'invitations/mine');
    expect(bobMineRes.status).toBe(200);
    const bobMine = (await bobMineRes.json()) as Array<{ id: string; organization?: { id: string } }>;
    expect(bobMine).toHaveLength(1);
    expect(bobMine[0]?.organization?.id).toBe(reformaOrg.id);

    const acceptRes = await api(bob.credential.token, 'POST', `invitations/${createdInvite.id}/accept`, {});
    expect(acceptRes.status).toBe(200);
    expect(await (await api(bob.credential.token, 'GET', 'invitations/mine')).json()).toEqual([]);

    // Decline a second targeted invitation.
    const secondInvite = (await (
        await api(alice.token, 'POST', 'invitations', {
            teamId: local.team.id,
            role: 'member',
            spaceAccess: 'all',
            email: 'bob@example.com',
        })
    ).json()) as { id: string };
    const declineRes = await api(bob.credential.token, 'POST', `invitations/${secondInvite.id}/decline`, {});
    expect(declineRes.status).toBe(200);
    expect(await (await api(bob.credential.token, 'GET', 'invitations/mine')).json()).toEqual([]);
});
