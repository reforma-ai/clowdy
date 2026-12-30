import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKEND_PROTOCOL_VERSION } from '@clowdy/protocol';

import { BackendAuth } from '../src/backend/auth';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const db of rawDatabases.values()) db.close();
    rawDatabases.clear();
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
    const requestV1 = (path: string, headers: Record<string, string>, body?: object) =>
        fetch(origin + path, {
            method: body ? 'POST' : 'GET',
            headers: {
                'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
                ...(body ? { 'content-type': 'application/json' } : {}),
                ...headers,
            },
            body: body ? JSON.stringify(body) : undefined,
        });
    const loginSession = async (userId: string, loginName: string) => {
        await auth.setup(
            await store.db.write(tx => auth.setupLink(tx, local.admin.principal, userId)),
            loginName,
            'synthetic password 123'
        );
        const response = await request('/auth/login', {}, { login: loginName, password: 'synthetic password 123' });
        const session = (await response.json()) as { proof: string; csrf: string; apiToken: string };
        return {
            headers: {
                cookie: response.headers.get('set-cookie')!.split(';')[0]!,
                'x-clowdy-proof': session.proof,
                'x-clowdy-csrf': session.csrf,
            },
            apiToken: session.apiToken,
        };
    };
    const login = async (userId: string, loginName: string) => (await loginSession(userId, loginName)).headers;
    return { store, local, request, requestV1, login, loginSession };
}

test('profile requires proof and CSRF, persists own name and avatar, and shows email to administrators only', async () => {
    const { store, local, request, requestV1, login, loginSession } = await fixture();
    const headers = await login(local.user.id, 'profile');
    expect((await request('/auth/profile', {})).status).toBe(401);
    expect((await request('/auth/profile', headers)).status).toBe(200);
    expect((await request('/auth/profile', { ...headers, 'x-clowdy-csrf': '' }, { name: 'Changed' })).status).toBe(403);
    const updated = await request('/auth/profile', headers, { name: ' Changed ', avatar: { kind: 'gaze' } });
    expect(await updated.json()).toEqual({ id: local.user.id, name: 'Changed', email: null, avatar: { kind: 'gaze' } });
    for (const body of [
        { name: '' },
        { userId: 'other' },
        { avatar: { kind: 'gravatar' } },
        { avatar: { kind: 'upload', dataUrl: 'https://example.com/a.png' } },
        { avatar: { kind: 'upload', dataUrl: 'data:image/png;base64,AAAA' } },
        { avatar: { kind: 'upload', dataUrl: 'data:image/svg+xml;base64,AAAA' } },
    ]) {
        expect((await request('/auth/profile', headers, body)).status).toBe(400);
    }
    rawDb(store).run('INSERT INTO account_emails VALUES (?,?,?)', [local.user.id, 'profile@example.test', Date.now()]);
    const gravatar = await request('/auth/profile', headers, { avatar: { kind: 'gravatar' } });
    expect((await gravatar.json()).avatar.url).toMatch(/^https:\/\/gravatar.com\/avatar\/[a-f0-9]{64}\?d=404$/);
    const directory = await (await request('/auth/directory', headers)).json();
    expect(directory.account.avatar.kind).toBe('gravatar');
    const members = await (await request(`/auth/members?teamId=${local.team.id}`, headers)).json();
    expect(members.users[0].avatar.kind).toBe('gravatar');
    expect(members.users[0].email).toBe('profile@example.test');
    const outsider = await store.db.write(tx => store.createUser(tx, local.admin.principal, 'Outside'));
    const { headers: outsiderHeaders, apiToken } = await loginSession(outsider.user.id, 'outside');
    expect((await request(`/auth/members?teamId=${local.team.id}`, outsiderHeaders)).status).toBe(403);
    // A plain member reads the names of the people they work with, never their emails.
    await store.db.write(tx =>
        store.setMembership(tx, local.admin.principal, local.team.id, outsider.user.id, 'member')
    );
    await store.db.write(tx => store.createSpace(tx, local.client.principal, local.team.id, 'Shared Space'));
    const bearer = { authorization: `Bearer ${apiToken}` };
    expect((await request(`/auth/members?teamId=${local.team.id}`, outsiderHeaders)).status).toBe(403);
    expect((await requestV1(`/v1/members?teamId=${local.team.id}`, bearer)).status).toBe(403);
    const people = await requestV1(`/v1/users?teamId=${local.team.id}`, bearer);
    expect(people.status).toBe(200);
    const listed = JSON.stringify(await people.json());
    expect(listed).toContain('Changed');
    expect(listed).not.toContain('profile@example.test');
    expect(
        (
            await request('/auth/profile', headers, {
                avatar: { kind: 'upload', dataUrl: 'data:image/png;base64,' + 'A'.repeat(90_000) },
            })
        ).status
    ).toBe(400);
});

test('member updates accept listed membership rows and /v1 domain validation errors keep their messages', async () => {
    const { store, local, request, requestV1, loginSession } = await fixture();
    const { headers: adminHeaders, apiToken } = await loginSession(local.user.id, 'member-admin');
    const member = await store.db.write(tx => store.createUser(tx, local.admin.principal, 'Editable Member'));
    await store.db.write(tx => store.setMembership(tx, local.admin.principal, local.team.id, member.user.id, 'member'));
    const space = await store.db.write(tx =>
        store.createSpace(tx, local.client.principal, local.team.id, 'Scoped Space')
    );
    const listed = (await (await request(`/auth/members?teamId=${local.team.id}`, adminHeaders)).json()) as {
        memberships: Array<{ teamId: string; userId: string; role: string; spaceAccess: string }>;
    };
    const row = listed.memberships.find(entry => entry.userId === member.user.id)!;
    // OrganizationPeople spreads listed membership rows directly, keeping teamId and userId inside membership.
    const authUpdated = await request('/auth/members', adminHeaders, {
        teamId: local.team.id,
        userId: member.user.id,
        membership: { ...row, spaceAccess: 'selected', spaceIds: [space.id] },
    });
    expect(authUpdated.status).toBe(200);
    expect(await authUpdated.json()).toEqual({ ok: true });

    const apiUpdated = await requestV1(
        '/v1/members',
        { authorization: `Bearer ${apiToken}` },
        {
            teamId: local.team.id,
            userId: member.user.id,
            membership: { ...row, spaceAccess: 'selected', spaceIds: [] },
        }
    );
    expect(apiUpdated.status).toBe(200);
    expect(await apiUpdated.json()).toEqual({ ok: true });

    const pairBadPlatform = await requestV1(
        '/v1/pair',
        {},
        { machineKey: 'mk-1', name: 'Host', platform: 'beos', arch: 'x64' }
    );
    expect(pairBadPlatform.status).toBe(400);
    expect(await pairBadPlatform.json()).toEqual({
        error: 'invalid',
        message: 'The platform must be linux, darwin or windows',
    });

    const pairBadRemote = await requestV1(
        '/v1/pair',
        {},
        { machineKey: 'mk-1', name: 'Host', platform: 'darwin', arch: 'arm64', remoteAccess: 'yes' }
    );
    expect(pairBadRemote.status).toBe(400);
    expect(await pairBadRemote.json()).toEqual({
        error: 'invalid',
        message: 'remoteAccess must be a boolean',
    });

    const pairMissingCode = await requestV1(
        '/v1/pair',
        {},
        { machineKey: 'mk-1', name: 'Host', platform: 'darwin', arch: 'arm64' }
    );
    expect(pairMissingCode.status).toBe(401);
    expect(await pairMissingCode.json()).toEqual({
        error: 'unauthorized',
        message: 'The pairing code is not valid',
    });

    const missingTitle = await requestV1(
        `/v1/spaces/${space.id}/tasks`,
        { authorization: `Bearer ${apiToken}` },
        { description: 'no title' }
    );
    expect(missingTitle.status).toBe(400);
    expect(await missingTitle.json()).toEqual({
        error: 'invalid',
        message: 'A task needs a title',
    });

    const emptyArchive = await requestV1(
        `/v1/spaces/${space.id}/tasks/archive`,
        { authorization: `Bearer ${apiToken}` },
        { taskIds: [] }
    );
    expect(emptyArchive.status).toBe(400);
    expect(await emptyArchive.json()).toEqual({
        error: 'invalid',
        message: 'taskIds must be a non-empty list of up to 1000',
    });
});

const rawDatabases = new Map<BackendStore, Database>();
function rawDb(store: BackendStore): Database {
    let db = rawDatabases.get(store);
    if (!db) {
        db = new Database(join(store.directory, 'backend.sqlite'));
        db.exec('PRAGMA foreign_keys=ON');
        rawDatabases.set(store, db);
    }
    return db;
}
