import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BackendAuth } from '../src/backend/auth';
import { startBackend } from '../src/backend/server';
import { BackendSettingsService } from '../src/backend/settings';
import { BackendStore } from '../src/backend/store';

import type { BackendBrowserDirectory } from '@clowdy/protocol';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});
async function fixture() {
    const dir = mkdtempSync(join(tmpdir(), 'backend-browser-admin-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = await BackendStore.openSqlite(dir);
    cleanup.push(() => store.close());
    const local = (await store.db.write(tx => store.bootstrap(tx)))!;
    const auth = new BackendAuth(store);
    const server = startBackend(store, { web: { respond: () => undefined } });
    cleanup.push(() => server.stop(true));
    const origin = `http://127.0.0.1:${server.port}`;
    const request = (path: string, headers: Record<string, string>, body?: object) =>
        fetch(origin + path, {
            method: body ? 'POST' : 'GET',
            headers: { origin, ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
            body: body ? JSON.stringify(body) : undefined,
        });
    const login = async (userId: string, login: string) => {
        await auth.setup(
            await store.db.write(tx => auth.setupLink(tx, local.admin.principal, userId)),
            login,
            'synthetic password 123'
        );
        const response = await request('/auth/login', {}, { login, password: 'synthetic password 123' });
        const session = (await response.json()) as { proof: string; csrf: string };
        return {
            cookie: response.headers.get('set-cookie')!.split(';')[0]!,
            'x-clowdy-proof': session.proof,
            'x-clowdy-csrf': session.csrf,
        };
    };
    return { store, local, request, login };
}

test('browser directory reveals only the current account and permitted Spaces and reflects revocation', async () => {
    const { store, local, request, login } = await fixture();
    const member = await store.db.write(tx => store.createUser(tx, local.admin.principal, 'Selected member'));
    const allowed = await store.db.write(tx => store.createSpace(tx, local.client.principal, local.team.id, 'Allowed'));
    await store.db.write(tx => store.createSpace(tx, local.client.principal, local.team.id, 'Private'));
    await store.db.write(tx => store.createTeam(tx, local.admin.principal, 'Unrelated', local.user.id));
    await store.db.write(tx =>
        store.setMembership(tx, local.admin.principal, local.team.id, member.user.id, {
            role: 'member',
            spaceAccess: 'selected',
            spaceIds: [allowed.id],
        })
    );
    const headers = await login(member.user.id, 'selected');
    const directory = await request('/auth/directory', headers);
    expect(directory.status).toBe(200);
    const listing = (await directory.json()) as BackendBrowserDirectory;
    expect(listing).toEqual({
        account: { ...member.user, email: null, avatar: { kind: 'gaze' } },
        organizations: [{ ...local.team, role: 'member', shortId: expect.stringMatching(/^[a-z0-9]{6}$/) }],
        spaces: [allowed],
    });
    expect((await request(`/auth/policy?teamId=${local.team.id}`, headers)).status).toBe(200);
    expect((await request(`/auth/policy?teamId=${listing.organizations[0]!.shortId}`, headers)).status).toBe(403);
    expect((await request('/auth/directory', { cookie: headers.cookie })).status).toBe(401);
    expect((await request('/auth/directory', { ...headers, origin: 'http://hostile.invalid' })).status).toBe(403);
    await store.db.write(tx => store.setMembership(tx, local.client.principal, local.team.id, member.user.id, null));
    expect(await (await request('/auth/directory', headers)).json()).toEqual({
        account: { ...member.user, email: null, avatar: { kind: 'gaze' } },
        organizations: [],
        spaces: [],
    });
    expect((await request(`/auth/policy?teamId=${local.team.id}`, headers)).status).toBe(403);
});

test('browser policy uses existing Settings storage revision and current administrator authority', async () => {
    const { store, local, request, login } = await fixture();
    const headers = await login(local.user.id, 'owner');
    const initial = await request(`/auth/policy?teamId=${local.team.id}`, headers);
    expect(await initial.json()).toEqual({ values: {}, revision: 0 });
    const body = {
        teamId: local.team.id,
        values: { branchPrefix: 'team', pullRequestAttribution: false },
        revision: 0,
    };
    expect((await request('/auth/policy', { ...headers, 'x-clowdy-csrf': '' }, body)).status).toBe(403);
    const saved = await request('/auth/policy', headers, body);
    expect(saved.status).toBe(200);
    expect(
        await store.db.read(tx =>
            new BackendSettingsService(store).get(tx, local.client.principal, 'team', local.team.id)
        )
    ).toEqual({
        values: body.values,
        revision: 1,
    });
    expect((await request('/auth/policy', headers, body)).status).toBe(409);
    expect(
        (await request('/auth/policy', headers, { ...body, revision: 1, values: { localPath: '/private' } })).status
    ).toBe(400);
    const member = await store.db.write(tx => store.createUser(tx, local.admin.principal, 'Ordinary member'));
    await store.db.write(tx => store.setMembership(tx, local.admin.principal, local.team.id, member.user.id, 'member'));
    const memberHeaders = await login(member.user.id, 'member');
    expect((await request(`/auth/policy?teamId=${local.team.id}`, memberHeaders)).status).toBe(200);
    expect((await request('/auth/policy', memberHeaders, { ...body, revision: 1 })).status).toBe(403);
    expect((await request('/auth/members?teamId=' + local.team.id, memberHeaders)).status).toBe(403);
});

test('Space lifecycle preserves history and scoped settings while blocking new work and foreign administration', async () => {
    const { store, local, request, login } = await fixture();
    const admin = await login(local.user.id, 'administrator');
    const member = await store.db.write(tx => store.createUser(tx, local.admin.principal, 'Member'));
    await store.db.write(tx =>
        store.setMembership(tx, local.admin.principal, local.team.id, member.user.id, { role: 'member' })
    );
    const memberHeaders = await login(member.user.id, 'ordinary');
    const other = await store.db.write(tx => store.createTeam(tx, local.admin.principal, 'Other', member.user.id));
    const created = await request('/auth/spaces', admin, { teamId: local.team.id, name: 'Same name' });
    expect(created.status).toBe(200);
    const space = await created.json();
    const { BackendTasks } = await import('../src/backend/tasks');
    const tasks = new BackendTasks(store);
    const task = await store.db.write(tx =>
        tasks.create(tx, local.client.principal, space.id, { title: 'Retained history' })
    );
    expect((await request('/auth/spaces', memberHeaders, { teamId: local.team.id, name: 'Denied' })).status).toBe(403);
    expect(
        (await request('/auth/spaces/update', admin, { teamId: other.id, spaceId: space.id, name: 'Wrong' })).status
    ).toBe(403);
    expect(
        (
            await request('/auth/space-settings', admin, {
                spaceId: space.id,
                values: { branchPrefix: 'space' },
                revision: 0,
            })
        ).status
    ).toBe(200);
    expect(
        (await request('/auth/preferences', admin, { values: { branchPrefix: 'personal' }, revision: 0 })).status
    ).toBe(200);
    const resolved = await (await request('/auth/space-settings?spaceId=' + space.id, admin)).json();
    expect(resolved).toMatchObject({
        values: { branchPrefix: 'space' },
        sources: { branchPrefix: 'space' },
        user: { values: { branchPrefix: 'personal' } },
    });
    expect(
        (
            await request('/auth/spaces/update', admin, {
                teamId: local.team.id,
                spaceId: space.id,
                name: 'Renamed',
                archived: true,
            })
        ).status
    ).toBe(200);
    expect(await store.db.read(tx => store.spaces(tx, local.client.principal))).toEqual([]);
    expect((await (await request('/auth/directory', admin)).json()).spaces).toEqual([
        expect.objectContaining({
            id: space.id,
            name: 'Renamed',
            teamId: local.team.id,
            archivedAt: expect.any(Number),
        }),
    ]);
    expect(
        (await store.db.read(tx => tasks.board(tx, local.client.principal, space.id))).tasks.map(row => row.id)
    ).toEqual([task.id]);
    await expect(
        store.db.write(tx => tasks.create(tx, local.client.principal, space.id, { title: 'Denied' }))
    ).rejects.toThrow();
    expect((await request('/auth/space-settings', admin, { spaceId: space.id, values: {}, revision: 1 })).status).toBe(
        409
    );
    expect(
        (
            await request('/auth/spaces/update', memberHeaders, {
                teamId: local.team.id,
                spaceId: space.id,
                archived: false,
            })
        ).status
    ).toBe(403);
    expect(
        (await request('/auth/spaces/update', admin, { teamId: local.team.id, spaceId: space.id, archived: false }))
            .status
    ).toBe(200);
    expect(await store.db.read(tx => store.spaces(tx, local.client.principal))).toEqual([
        expect.objectContaining({ id: space.id, teamId: local.team.id, archivedAt: null }),
    ]);
    expect(
        (await store.db.write(tx => tasks.create(tx, local.client.principal, space.id, { title: 'Allowed again' }))).key
    ).toMatch(/-2$/);
});

test('browser AI profiles share native storage and enforce current exact Space authority', async () => {
    const { store, local, request, login } = await fixture();
    const { BackendTasks } = await import('../src/backend/tasks');
    const tasks = new BackendTasks(store);
    const space = await store.db.write(tx => store.createSpace(tx, local.client.principal, local.team.id, 'Profiles'));
    const foreign = await store.db.write(tx => store.createSpace(tx, local.client.principal, local.team.id, 'Other'));
    const admin = await login(local.user.id, 'profile-admin');
    const member = await store.db.write(tx => store.createUser(tx, local.admin.principal, 'Selected'));
    await store.db.write(tx =>
        store.setMembership(tx, local.admin.principal, local.team.id, member.user.id, {
            role: 'member',
            spaceAccess: 'selected',
            spaceIds: [space.id],
        })
    );
    const reader = await login(member.user.id, 'profile-reader');
    const profile = {
        id: `ai_${crypto.randomUUID()}`,
        name: 'Marketing',
        role: 'Writer',
        instructions: 'x'.repeat(16000),
    };
    const body = { spaceId: space.id, profile };
    expect((await request('/auth/ai-members', { ...admin, 'x-clowdy-csrf': '' }, body)).status).toBe(403);
    expect((await request('/auth/ai-members', reader, body)).status).toBe(403);
    expect((await request('/auth/ai-members', admin, body)).status).toBe(200);
    expect(await store.db.read(tx => tasks.aiMembers(tx, local.client.principal, space.id))).toEqual([profile]);
    expect(await (await request('/auth/ai-members?spaceId=' + space.id, reader)).json()).toEqual([profile]);
    expect((await request('/auth/ai-members?spaceId=' + foreign.id, reader)).status).toBe(403);
    const task = await store.db.write(tx =>
        tasks.create(tx, member.credential.principal, space.id, { title: 'History', assigneeUserId: profile.id })
    );
    expect(
        (
            await request('/auth/ai-members', admin, {
                spaceId: space.id,
                profile: { ...profile, name: 'Renamed', archived: true },
            })
        ).status
    ).toBe(200);
    await expect(
        store.db.write(tx =>
            tasks.create(tx, member.credential.principal, space.id, { title: 'Denied', assigneeUserId: profile.id })
        )
    ).rejects.toThrow();
    expect(
        (await store.db.read(tx => tasks.detail(tx, member.credential.principal, space.id, task.key))).task
            .assigneeUserId
    ).toBe(profile.id);
    expect((await request('/auth/ai-members', admin, body)).status).toBe(200);
    await store.db.write(tx =>
        store.updateSpace(tx, local.client.principal, local.team.id, space.id, { archived: true })
    );
    expect((await request('/auth/ai-members', admin, body)).status).toBe(409);
    expect((await request('/auth/ai-members?spaceId=' + space.id, reader)).status).toBe(200);
    const successor = await store.db.write(tx => store.createUser(tx, local.admin.principal, 'Successor'));
    await store.db.write(tx =>
        store.setMembership(tx, local.admin.principal, local.team.id, successor.user.id, 'admin')
    );
    await store.db.write(tx => store.setMembership(tx, local.admin.principal, local.team.id, local.user.id, 'member'));
    expect((await request('/auth/ai-members', admin, body)).status).toBe(403);
    await store.db.write(tx => store.setMembership(tx, local.admin.principal, local.team.id, member.user.id, null));
    expect((await request('/auth/ai-members?spaceId=' + space.id, reader)).status).toBe(403);
});
