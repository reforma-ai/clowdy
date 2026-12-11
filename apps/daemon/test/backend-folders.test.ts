import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';

const cleanup: (() => void)[] = [];
afterEach(() => {
    for (const close of cleanup.splice(0).reverse()) close();
});
function fixture() {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-folders-'));
    const store = new BackendStore(directory);
    const { admin, client, user, team } = store.bootstrap()!;
    const member = store.createUser(admin.principal, 'Member');
    store.setMembership(admin.principal, team.id, member.user.id, 'member');
    const space = store.createSpace(client.principal, team.id, 'Space');
    const server = startBackend(store);
    cleanup.push(() => {
        server.stop(true);
        store.close();
        rmSync(directory, { recursive: true, force: true });
    });
    const create = (gitUrl: string, token = client.token) =>
        fetch(`http://127.0.0.1:${server.port}/v1/spaces/${space.id}/folders`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${token}`,
                'content-type': 'application/json',
                'x-clowdy-backend-protocol': '1',
            },
            body: JSON.stringify({ name: 'Repository', gitUrl }),
        });
    return { create, member, user };
}
test.each([
    'https://example.test/owner/repo.git',
    'ssh://git@example.test/owner/repo',
    'ssh://example.test/owner/repo',
    'git@example.test:owner/repo.git',
])('Organization administrator can add remote %s', async url => {
    const f = fixture();
    const response = await f.create(url);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ git: { url } });
});
test('ordinary member cannot add a folder', async () => {
    const f = fixture();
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
    const f = fixture();
    expect((await f.create(url)).status).toBe(400);
});
