import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});
async function fixture() {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-folders-'));
    const store = await BackendStore.openSqlite(directory);
    const { admin, client, user, team } = (await store.db.write(async tx => store.bootstrap(tx)))!;
    const member = await store.db.write(async tx => store.createUser(tx, admin.principal, 'Member'));
    await store.db.write(async tx => store.setMembership(tx, admin.principal, team.id, member.user.id, 'member'));
    const space = await store.db.write(async tx => store.createSpace(tx, client.principal, team.id, 'Space'));
    const server = startBackend(store);
    cleanup.push(async () => {
        server.stop(true);
        await store.close();
        rmSync(directory, { recursive: true, force: true });
    });
    const request = (method: string, path: string, body?: unknown, token = client.token) =>
        fetch(`http://127.0.0.1:${server.port}/v1/spaces/${space.id}${path}`, {
            method,
            headers: {
                authorization: `Bearer ${token}`,
                'content-type': 'application/json',
                'x-clowdy-backend-protocol': '1',
            },
            ...(body !== undefined && { body: JSON.stringify(body) }),
        });
    const create = (gitUrl: string, token = client.token) =>
        request('POST', '/folders', { name: 'Repository', gitUrl }, token);
    return { create, request, member, user };
}
test.each([
    'https://example.test/owner/repo.git',
    'ssh://git@example.test/owner/repo',
    'ssh://example.test/owner/repo',
    'git@example.test:owner/repo.git',
])('Organization administrator can add remote %s', async url => {
    const f = await fixture();
    const response = await f.create(url);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ git: { url } });
});
test('ordinary member cannot add a folder', async () => {
    const f = await fixture();
    const response = await f.create('https://example.test/owner/repo', f.member.credential.token);
    expect(response.status).toBe(403);
});
test.each([
    '/local/repo',
    '../repo',
    'file:///local/repo',
    'ext::invalid',
    'git://example.test/repo',
    'https:///repo',
    'https://-host/repo',
    'https://user:password@example.test/repo',
    'ssh://user@example.test/repo',
    'git@-host:owner/repo',
])('backend rejects unsupported source %s', async url => {
    const f = await fixture();
    expect((await f.create(url)).status).toBe(400);
});
test('Organization administrator can update and delete Space folders while members cannot', async () => {
    const f = await fixture();
    const created = (await (await f.create('https://example.test/owner/repo.git')).json()) as {
        id: string;
    };
    expect(
        (
            await f.request(
                'PATCH',
                `/folders/${created.id}`,
                { name: 'Updated', gitUrl: 'https://example.test/owner/new.git' },
                f.member.credential.token
            )
        ).status
    ).toBe(403);
    const updated = await f.request('PATCH', `/folders/${created.id}`, {
        name: 'Updated',
        gitUrl: 'https://example.test/owner/new.git',
        replacesGitUrl: 'https://example.test/owner/repo.git',
    });
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({
        id: created.id,
        name: 'Updated',
        git: { url: 'https://example.test/owner/new.git' },
    });
    expect((await f.request('DELETE', `/folders/${created.id}`, undefined, f.member.credential.token)).status).toBe(
        403
    );
    const removed = await f.request('DELETE', `/folders/${created.id}`);
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ folderId: created.id });
    expect((await (await f.request('GET', '/folders')).json()) as unknown[]).toEqual([]);
});

test('a folder remembers its former addresses, and only a chosen change brings one back', async () => {
    const f = await fixture();
    const old = 'https://example.test/owner/repo.git';
    const moved = 'https://git.example.test/owner/repo.git';
    const { id } = (await (await f.create(old)).json()) as { id: string };
    const patch = async (body: unknown) => {
        const response = await f.request('PATCH', `/folders/${id}`, body);
        return { status: response.status, body: (await response.json()) as { git: unknown } };
    };
    expect((await patch({ gitUrl: moved, replacesGitUrl: old })).body.git).toEqual({ url: moved, previous: [old] });
    // A device with an old clone reports its address, by another protocol.
    expect((await patch({ name: 'Repository', gitUrl: 'git@example.test:owner/repo.git' })).body.git).toEqual({
        url: moved,
        previous: [old],
    });
    expect((await patch({ gitUrl: 'https://else.test/a/b', replacesGitUrl: old })).status).toBe(409);
    expect(await (await f.request('GET', '/folders')).json()).toMatchObject([{ git: { url: moved, previous: [old] } }]);
    expect((await patch({ gitUrl: old, replacesGitUrl: moved })).body.git).toEqual({ url: old, previous: [moved] });
    // The same repository by another protocol is no move.
    const ssh = 'git@example.test:owner/repo.git';
    expect((await patch({ gitUrl: ssh, replacesGitUrl: old })).body.git).toEqual({ url: ssh, previous: [moved] });
    expect((await f.request('DELETE', `/folders/${id}`)).status).toBe(200);
});

test('a device that reports its clone never changes or clears the address of a folder', async () => {
    const f = await fixture();
    const url = 'https://example.test/owner/repo.git';
    const { id } = (await (await f.create(url)).json()) as { id: string };
    const patch = async (body: unknown) =>
        (await (await f.request('PATCH', `/folders/${id}`, body)).json()) as { name: string; git: unknown };
    const fork = 'https://example.test/me/repo.git';
    expect(await patch({ name: 'Renamed', gitUrl: fork })).toMatchObject({ name: 'Renamed', git: { url } });
    expect((await patch({ gitUrl: null })).git).toEqual({ url, previous: [] });
    // Taken away by choice: the old address does not come back by itself, and another one may fill the place.
    expect((await patch({ gitUrl: null, replacesGitUrl: url })).git).toBeNull();
    expect((await patch({ gitUrl: url })).git).toBeNull();
    expect((await patch({ gitUrl: fork })).git).toEqual({ url: fork, previous: [url] });
});

test('a clone of a former address adds no second folder', async () => {
    const f = await fixture();
    const old = 'https://example.test/owner/repo.git';
    const moved = 'https://git.example.test/owner/repo.git';
    const { id } = (await (await f.create(old)).json()) as { id: string };
    await f.request('PATCH', `/folders/${id}`, { gitUrl: moved, replacesGitUrl: old });
    const again = await f.create('git@example.test:owner/repo.git');
    expect(again.status).toBeLessThan(300);
    expect(await again.json()).toMatchObject({ id, git: { url: moved, previous: [old] } });
    expect((await (await f.request('GET', '/folders')).json()) as unknown[]).toHaveLength(1);
});
