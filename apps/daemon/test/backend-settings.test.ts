import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BackendMachines } from '../src/backend/machines';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { loadConfig } from '../src/config';

const cleanup: (() => void)[] = [];
afterEach(() => {
    for (const close of cleanup.splice(0).reverse()) close();
});
function fixture() {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-settings-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const store = new BackendStore(directory);
    cleanup.push(() => store.close());
    const bootstrap = store.bootstrap()!;
    const space = store.createSpace(bootstrap.client.principal, bootstrap.team.id, 'Shared');
    const server = startBackend(store);
    cleanup.push(() => server.stop(true));
    const url = `http://127.0.0.1:${server.port}`;
    const request = (token: string, path: string, values?: unknown, revision = 0) =>
        fetch(`${url}/v1/${path}`, {
            method: values === undefined ? 'GET' : 'PUT',
            headers: {
                authorization: `Bearer ${token}`,
                'x-clowdy-backend-protocol': '1',
                'content-type': 'application/json',
            },
            body: values === undefined ? undefined : JSON.stringify({ values, revision }),
        });
    return { store, bootstrap, space, request, url };
}

test('team policy wins over Space and member preferences; clearing restores the lower scope', async () => {
    const { bootstrap: b, space, request } = fixture();
    expect(
        (await request(b.client.token, 'settings/user', { branchPrefix: 'alice', pullRequestAttribution: false }))
            .status
    ).toBe(200);
    expect((await request(b.client.token, `spaces/${space.id}/settings`, { branchPrefix: 'space' })).status).toBe(200);
    expect((await request(b.client.token, `teams/${b.team.id}/settings`, { branchPrefix: 'team' })).status).toBe(200);
    expect(await (await request(b.client.token, `spaces/${space.id}/settings/resolved`)).json()).toMatchObject({
        values: { branchPrefix: 'team', pullRequestAttribution: false },
        sources: { branchPrefix: 'team', pullRequestAttribution: 'user' },
        canEditPolicy: true,
    });
    expect((await request(b.client.token, `teams/${b.team.id}/settings`, {}, 1)).status).toBe(200);
    expect(await (await request(b.client.token, `spaces/${space.id}/settings/resolved`)).json()).toMatchObject({
        values: { branchPrefix: 'space' },
    });
    expect((await request(b.client.token, 'settings/user', {}, 0)).status).toBe(409);
});

test('members cannot edit policy and removal revokes reads immediately', async () => {
    const { store, bootstrap: b, space, request } = fixture();
    const member = store.createUser(b.admin.principal, 'Member');
    store.setMembership(b.admin.principal, b.team.id, member.user.id, 'member');
    expect(
        (await request(member.credential.token, `teams/${b.team.id}/settings`, { pullRequestAttribution: false }))
            .status
    ).toBe(403);
    expect(
        (await request(member.credential.token, `spaces/${space.id}/settings`, { pullRequestAttribution: false }))
            .status
    ).toBe(403);
    expect((await request(member.credential.token, 'settings/user', { branchPrefix: 'member' })).status).toBe(200);
    expect(await (await request(b.client.token, 'settings/user')).json()).toEqual({ values: {}, revision: 0 });
    expect(await (await request(member.credential.token, `spaces/${space.id}/settings/resolved`)).json()).toMatchObject(
        { canEditPolicy: false }
    );
    store.setMembership(b.admin.principal, b.team.id, member.user.id, null);
    expect((await request(member.credential.token, `spaces/${space.id}/settings/resolved`)).status).toBe(403);
    expect((await request(member.credential.token, `teams/${b.team.id}/settings`)).status).toBe(403);
});

test.each([
    { token: 'secret' },
    { models: ['installed'] },
    { projectsDir: '/private/path' },
    { delegation: { stopUsageAt: 40, reduceUsageAt: 80 } },
])('rejects nonportable or invalid settings %j', async values => {
    const { bootstrap: b, request } = fixture();
    expect((await request(b.client.token, 'settings/user', values)).status).toBe(400);
    expect(await (await request(b.client.token, 'settings/user')).json()).toEqual({ values: {}, revision: 0 });
});

test('credentials and member choices do not cross backends', async () => {
    const a = fixture();
    const b = fixture();
    await a.request(a.bootstrap.client.token, 'settings/user', { branchPrefix: 'only-a' });
    expect((await b.request(a.bootstrap.client.token, 'settings/user')).status).toBe(401);
    expect(await (await b.request(b.bootstrap.client.token, 'settings/user')).json()).toEqual({
        values: {},
        revision: 0,
    });
});

test('two paired workers read the same member preferences without changing local configuration', async () => {
    const { WorkerStore } = await import('../src/backend/worker/store');
    const { settingsForProject } = await import('../src/backend/worker/settings');
    const { closeWorkerStore } = await import('../src/backend/client');
    const { store, bootstrap: b, space, request, url } = fixture();
    const machines = new BackendMachines(store);
    const worker = (path: string, model: string) => {
        const directory = mkdtempSync(join(tmpdir(), 'clowdy-settings-worker-'));
        cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
        const local = new WorkerStore(directory);
        const pairing = machines.createPairing(b.client.principal);
        const paired = machines.pair({
            code: pairing.code,
            machineKey: local.machineKey,
            name: model,
            platform: 'linux',
            arch: 'x64',
        });
        machines.setSpaceGrant(b.client.principal, paired.machine.id, space.id, true);
        local.saveMembership({
            backendId: store.backendId,
            url,
            machineId: paired.machine.id,
            token: paired.credential.token,
            ca: null,
        });
        local.link('project', store.backendId, space.id);
        local.close();
        cleanup.push(() => closeWorkerStore(directory));
        return {
            directory,
            config: loadConfig({ CLOWDY_PROJECTS_DIR: path, CLOWDY_ENGINE: model }),
            token: paired.credential.token,
            machineId: paired.machine.id,
        };
    };
    const a = worker('/srv/a', 'model-a');
    const bWorker = worker('/srv/b', 'model-b');
    await request(b.client.token, 'settings/user', {
        branchPrefix: 'shared',
        delegation: { reduceUsageAt: 70, stopUsageAt: 95 },
    });
    const first = await settingsForProject(a.directory, 'project');
    expect(first?.values).toMatchObject({ branchPrefix: 'shared', delegation: { reduceUsageAt: 70, stopUsageAt: 95 } });
    expect(await settingsForProject(bWorker.directory, 'project')).toEqual(first);
    expect([a.config.projectsDir, a.config.engine, bWorker.config.projectsDir, bWorker.config.engine]).toEqual([
        '/srv/a',
        'model-a',
        '/srv/b',
        'model-b',
    ]);
    expect((await request(a.token, 'settings/user')).status).toBe(403);
    expect((await request(a.token, `spaces/${space.id}/settings`, { branchPrefix: 'attack' })).status).toBe(403);
    machines.setSpaceGrant(b.client.principal, a.machineId, space.id, false);
    await expect(settingsForProject(a.directory, 'project')).rejects.toMatchObject({ code: 'unauthorized' });
});
