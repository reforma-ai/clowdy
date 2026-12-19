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
