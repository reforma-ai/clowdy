import { Database } from 'bun:sqlite';
import { afterAll, afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { workerStoreFor } from '../src/backend/client';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { SpaceSettingsPolicies } from '../src/backend/worker/settings';
import { WorkerStore } from '../src/backend/worker/store';
import { getProject } from '../src/db/projects';
import { cleanTempDirs, startHarness } from './helpers';

import type { WorkerBackendState } from '@clowdy/protocol';
import type { BackendStoreLimits } from '../src/backend/store';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});
afterAll(cleanTempDirs);

async function setup(limits: BackendStoreLimits = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'clowdy-bw-backend-'));
    const store = await BackendStore.openSqlite(dir, limits);
    const { admin, client, team } = (await store.db.write(tx => store.bootstrap(tx)))!;
    const server = startBackend(store);
    const url = `http://127.0.0.1:${server.port}`;
    const harness = await startHarness();
    cleanup.push(
        () => rmSync(dir, { recursive: true, force: true }),
        () => store.close(),
        () => server.stop(true),
        () => harness.stop()
    );
    const code = async () =>
        (
            (await (
                await fetch(`${url}/v1/pairings`, {
                    method: 'POST',
                    headers: {
                        authorization: `Bearer ${client.token}`,
                        'x-clowdy-backend-protocol': '1',
                        'content-type': 'application/json',
                    },
                    body: '{}',
                })
            ).json()) as { code: string }
        ).code;
    const call = (method: string, path: string, body?: unknown) =>
        harness.fetch(`/v1/backend-worker${path}`, {
            method,
            ...(body !== undefined && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
        });
    return { store, admin, client, team, server, url, harness, code, call };
}

// Break: drop the translation of a refusal on its way from the backend to the app.
test('a machine past the limit of its account is refused in words the app can translate', async () => {
    const { url, code, call } = await setup({ machineLimit: 0 });
    const refused = await call('POST', '/pair', { url, code: await code() });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({
        error: {
            message: 'This account has reached its limit of 0 devices. Remove one you no longer use to add another.',
            messageDescriptor: { key: 'daemon_device_limit', values: { limit: 0 } },
        },
    });
    expect(((await (await call('GET', '')).json()) as WorkerBackendState).memberships).toEqual([]);
});

test('pair, state, link, and leave', async () => {
    const { store, url, harness, code, call } = await setup();
    const project = harness.personal;

    expect(await (await call('GET', '')).json()).toEqual({ memberships: [], links: [] });

    const paired = await call('POST', '/pair', { url, code: await code(), name: 'Test box' });
    expect(paired.status).toBe(200);
    const result = (await paired.json()) as { backendId: string; machine: { name: string } };
    expect(result.backendId).toBe(store.backendId);
    expect(result.machine.name).toBe('Test box');

    const state = (await (await call('GET', '')).json()) as WorkerBackendState;
    expect(state.memberships).toHaveLength(1);
    expect(state.memberships[0]).toMatchObject({ backendId: store.backendId, url, pinnedCa: false });
    expect(JSON.stringify(state)).not.toContain('token');

    const linked = await call('PUT', `/links/${project.id}`, { backendId: store.backendId, spaceId: 'space-1' });
    expect(linked.status).toBe(200);
    expect(await linked.json()).toEqual({ projectId: project.id, backendId: store.backendId, spaceId: 'space-1' });
    // Linking again replaces the link.
    await call('PUT', `/links/${project.id}`, { backendId: store.backendId, spaceId: 'space-2' });
    expect(((await (await call('GET', '')).json()) as WorkerBackendState).links).toEqual([
        { projectId: project.id, backendId: store.backendId, spaceId: 'space-2' },
    ]);

    expect((await call('DELETE', `/links/${project.id}`)).status).toBe(405);

    await call('PUT', `/links/${project.id}`, { backendId: store.backendId, spaceId: 'space-1' });
    expect((await call('DELETE', `/memberships/${encodeURIComponent(store.backendId)}`)).status).toBe(200);
    expect(await (await call('GET', '')).json()).toEqual({ memberships: [], links: [] });
});

test('a Space deleted on the backend becomes a local one, and no other answer does that', async () => {
    const { store, admin, client, team, server, url, harness, code, call } = await setup();
    const backendId = store.backendId;
    const create = async (name: string) =>
        (await store.db.write(tx => store.createSpace(tx, client.principal, team.id, name))).id;
    const [gone, kept, left] = [await create('Gone'), await create('Kept'), await create('Left')];
    const project = (name: string): string => harness.ok('project.add', { name, folders: [] }).project.id;
    const projects = { gone: project('Gone'), kept: project('Kept'), left: project('Left') };
    await call('POST', '/pair', { url, code: await code() });
    await call('PUT', `/links/${projects.gone}`, { backendId, spaceId: gone });
    await call('PUT', `/links/${projects.kept}`, { backendId, spaceId: kept });
    await call('PUT', `/links/${projects.left}`, { backendId, spaceId: left });
    const worker = workerStoreFor(harness.config.dataDir);
    const linked = async () =>
        ((await (await call('POST', '/links/verify')).json()) as WorkerBackendState).links.map(link => link.spaceId);
    worker.cacheResponse(backendId, gone, '', `/v1/spaces/${gone}/tasks`, { tasks: [{ title: 'Erased' }] });
    expect((await linked()).sort()).toEqual([gone, kept, left].sort());

    // This machine's owner may no longer enter it: the Space is there, so it stays linked.
    const other = await store.db.write(tx => store.createTeam(tx, admin.principal, 'Other'));
    await store.db.write(tx => tx.execute('UPDATE spaces SET "teamId"=$1 WHERE id=$2', [other.id, left]));
    await store.db.write(tx => store.deleteSpace(tx, client.principal, gone));
    // Another backend at the same address knows none of these Spaces, which says nothing about them.
    const membership = worker.membership(backendId)!;
    worker.db.run('PRAGMA foreign_keys=OFF');
    worker.db.run("UPDATE memberships SET backendId='replaced'");
    worker.db.run("UPDATE project_links SET backendId='replaced'");
    expect(await linked()).toHaveLength(3);
    worker.db.run('UPDATE memberships SET backendId=?', [backendId]);
    worker.db.run('UPDATE project_links SET backendId=?', [backendId]);
    worker.db.run('PRAGMA foreign_keys=ON');
    worker.saveMembership({ ...membership, token: 'refused' });
    expect(await linked()).toHaveLength(3);
    worker.saveMembership(membership);
    worker.cacheResponse(backendId, gone, '', `/v1/spaces/${gone}/tasks`, { tasks: [{ title: 'Erased' }] });

    // The timer of the daemon finds it out without the app.
    await new SpaceSettingsPolicies(harness.config.dataDir).refresh();
    expect(worker.links().map(link => link.spaceId)).not.toContain(gone);
    expect((await linked()).sort()).toEqual([kept, left].sort());
    expect(worker.taskBoard(backendId, gone)).toBeUndefined();
    expect(getProject(harness.store.db, projects.gone)).toMatchObject({ name: 'Gone' });

    await server.stop(true);
    expect((await linked()).sort()).toEqual([kept, left].sort());
});

test('validation errors are 400 and a bad token is refused', async () => {
    const { store, url, harness, code, call } = await setup();

    expect((await call('POST', '/pair', { url })).status).toBe(400);
    const wrongCode = await call('POST', '/pair', { url, code: 'not-a-code' });
    expect(wrongCode.status).toBe(400);
    expect(((await wrongCode.json()) as { error: { message: string } }).error.message.length).toBeGreaterThan(0);
    expect((await call('POST', '/pair', { url: 'http://example.com:1', code: await code() })).status).toBe(400);

    // No membership yet.
    expect(
        (await call('PUT', `/links/${harness.personal.id}`, { backendId: store.backendId, spaceId: 's' })).status
    ).toBe(400);
    await call('POST', '/pair', { url, code: await code() });
    expect((await call('PUT', '/links/no-such-project', { backendId: store.backendId, spaceId: 's' })).status).toBe(
        400
    );
    expect((await call('PUT', `/links/${harness.personal.id}`, { backendId: store.backendId })).status).toBe(400);

    const anonymous = await fetch(`${harness.url}/v1/backend-worker`);
    expect(anonymous.status).toBe(401);
});

test('a pairing does not follow a redirect to another address', async () => {
    const { call } = await setup();
    const seen: string[] = [];
    const target = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: async request => {
            seen.push(await request.text());
            return Response.json({});
        },
    });
    const redirecting = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: () =>
            new Response(null, { status: 307, headers: { location: `http://127.0.0.1:${target.port}/v1/pair` } }),
    });
    cleanup.push(
        () => target.stop(true),
        () => redirecting.stop(true)
    );

    const paired = await call('POST', '/pair', { url: `http://127.0.0.1:${redirecting.port}`, code: 'some-code' });
    expect(paired.status).toBe(400);
    expect(seen).toEqual([]);
    expect(((await (await call('GET', '')).json()) as WorkerBackendState).memberships).toEqual([]);
});

test('a pairing answer beyond the cap is refused without being read whole', async () => {
    const { call } = await setup();
    const huge = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: () => new Response(JSON.stringify({ message: 'x'.repeat(200 * 1024) })),
    });
    cleanup.push(() => huge.stop(true));

    const paired = await call('POST', '/pair', { url: `http://127.0.0.1:${huge.port}`, code: 'some-code' });
    expect(paired.status).toBe(400);
    expect(JSON.stringify(await paired.json())).toContain('refused the pairing');
    expect(((await (await call('GET', '')).json()) as WorkerBackendState).memberships).toEqual([]);
});

test('the state keeps memberships without legacy routed chats or credentials', async () => {
    const { url, code, call } = await setup();
    await call('POST', '/pair', { url, code: await code() });
    const state = (await (await call('GET', '')).json()) as WorkerBackendState;
    expect(state.memberships).toHaveLength(1);
    expect('chats' in state).toBe(false);
    expect(JSON.stringify(state)).not.toContain('token');
});

test('a worker database drops legacy chat link and outbox tables at startup', () => {
    const dir = mkdtempSync(join(tmpdir(), 'clowdy-bw-migrate-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const old = new Database(join(dir, 'backend-worker.sqlite'), { create: true });
    old.exec(`PRAGMA foreign_keys=ON;
        CREATE TABLE memberships (backendId TEXT PRIMARY KEY, url TEXT NOT NULL, machineId TEXT NOT NULL, token TEXT NOT NULL, ca TEXT, createdAt INTEGER NOT NULL);
        CREATE TABLE chat_links (backendId TEXT NOT NULL REFERENCES memberships(backendId) ON DELETE CASCADE, chatId TEXT NOT NULL,
            localChatId TEXT NOT NULL UNIQUE, projectId TEXT NOT NULL, PRIMARY KEY(backendId, chatId));
        INSERT INTO memberships VALUES ('b', 'http://127.0.0.1:1', 'm', 't', NULL, 1);
        INSERT INTO chat_links VALUES ('b', 'old-chat', 'old-local', 'p');`);
    old.close();

    const worker = new WorkerStore(dir);
    expect(worker.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chat_links'").get()).toBeNull();
    worker.close();
});

test('maps folders and cleans up project_links on project.delete', async () => {
    const { store, url, code, call, harness } = await setup();
    const project = harness.openRepo();

    await call('POST', '/pair', { url, code: await code() });
    await call('PUT', `/links/${project.id}`, { backendId: store.backendId, spaceId: 'spc_export' });

    const mapped = await call('POST', '/map-folder', {
        backendId: store.backendId,
        spaceId: 'spc_export',
        folderId: 'fld_1',
        rootPath: project.path,
    });
    expect(mapped.status).toBe(200);
    expect(workerStoreFor(harness.config.dataDir).folderLinks(store.backendId, 'spc_export')).toHaveLength(1);

    harness.ok('project.delete', { projectId: project.id });
    expect(workerStoreFor(harness.config.dataDir).linkOf(project.id)).toBeUndefined();
});

test('local owner folder discovery and attachment require authentication and make no upstream writes', async () => {
    const { memberActor } = await import('../src/actor');
    const { startServer } = await import('../src/http/server');
    const { ROUTES } = await import('@clowdy/protocol');
    const { tempDir } = await import('./helpers');
    const h = await startHarness();
    cleanup.push(() => h.stop());
    const upstreamCalls: string[] = [];
    const upstream = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: request => {
            upstreamCalls.push(request.method);
            return Response.json({});
        },
    });
    cleanup.push(() => upstream.stop(true));
    const worker = workerStoreFor(h.config.dataDir);
    worker.saveMembership({
        backendId: 'local-test',
        url: upstream.url.origin,
        machineId: 'test',
        token: 'fixture',
        ca: null,
    });
    const server = startServer({ services: h.daemon.services, startedAt: Date.now(), version: '1.0.0', shutdown() {} });
    cleanup.push(() => server.stop(true));
    const root = tempDir('route-attached-plain');
    const discovery = { backendId: 'local-test', spaceId: 'cloud-space', folders: [{ id: 'cloud-folder', git: null }] };
    const attachment = {
        ...discovery,
        spaceName: 'Cloud',
        folders: [{ id: 'cloud-folder', name: 'Plain', git: null, path: root }],
    };
    const init = (body: unknown, authorized = true) => ({
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            ...(authorized && { authorization: `Bearer ${h.config.token}` }),
        },
        body: JSON.stringify(body),
    });
    const url = `http://127.0.0.1:${server.port}`;
    expect((await fetch(`${url}${ROUTES.backendWorkerSpaceFoldersDiscover}`, init(discovery, false))).status).toBe(401);
    expect(
        (
            await server.dispatch(
                new Request(`${url}${ROUTES.backendWorkerSpaceFoldersAttach}`, init(attachment)),
                memberActor('local-test', 'other')
            )
        ).status
    ).toBe(401);
    expect(
        (await fetch(`${url}${ROUTES.backendWorkerSpaceFoldersAttach}`, init({ ...attachment, backendId: 'unpaired' })))
            .status
    ).toBe(400);
    const first = await fetch(`${url}${ROUTES.backendWorkerSpaceFoldersDiscover}`, init(discovery));
    expect(first.headers.get('cache-control')).toBe('no-store');
    expect(await first.json()).toEqual({ folders: [{ folderId: 'cloud-folder', candidates: [] }] });
    const attached = await fetch(`${url}${ROUTES.backendWorkerSpaceFoldersAttach}`, init(attachment));
    expect(attached.status).toBe(200);
    const result = (await attached.json()) as { projectId: string };
    expect(worker.projectOf('local-test', 'cloud-space')).toBe(result.projectId);
    const restored = await fetch(`${url}${ROUTES.backendWorkerSpaceFoldersDiscover}`, init(discovery));
    expect(await restored.json()).toEqual({
        folders: [
            { folderId: 'cloud-folder', linkedPath: (await import('node:fs')).realpathSync(root), candidates: [] },
        ],
    });
    expect(upstreamCalls).toEqual([]);
});

test('emits project.spaceLink.changed whenever a project gains, changes, or loses its Space link', async () => {
    const { store, url, harness, code, call } = await setup();
    const backendId = store.backendId;
    const seen: { projectId: string; link: unknown }[] = [];
    const unsubscribe = harness.store.subscribe(events => {
        for (const event of events) {
            if (event.data.type === 'project.spaceLink.changed') {
                seen.push({ projectId: event.projectId, link: event.data.link });
            }
        }
    });
    try {
        await call('POST', '/pair', { url, code: await code() });

        // 1. project.add with backend emits the link event.
        const added = harness.ok('project.add', {
            name: 'Linked on add',
            folders: [],
            backend: { backendId, spaceId: 'spc_add' },
        }).project;
        expect(seen.at(-1)).toEqual({
            projectId: added.id,
            link: { projectId: added.id, backendId, spaceId: 'spc_add' },
        });

        // 2. PUT /links/:id changing the link emits the new link; repeating the same link emits nothing.
        const countBeforeChange = seen.length;
        await call('PUT', `/links/${added.id}`, { backendId, spaceId: 'spc_moved' });
        expect(seen).toHaveLength(countBeforeChange + 1);
        expect(seen.at(-1)).toEqual({
            projectId: added.id,
            link: { projectId: added.id, backendId, spaceId: 'spc_moved' },
        });
        await call('PUT', `/links/${added.id}`, { backendId, spaceId: 'spc_moved' });
        expect(seen).toHaveLength(countBeforeChange + 1);

        // 3. Releasing a Space emits null for the affected project.
        const second = harness.ok('project.add', {
            name: 'Released space',
            folders: [],
            backend: { backendId, spaceId: 'spc_release' },
        }).project;
        workerStoreFor(harness.config.dataDir).releaseSpace(backendId, 'spc_release');
        expect(seen.at(-1)).toEqual({ projectId: second.id, link: null });

        // 4. Removing a membership emits null for every remaining linked project on that backend.
        await call('DELETE', `/memberships/${encodeURIComponent(backendId)}`);
        expect(seen.at(-1)).toEqual({ projectId: added.id, link: null });

        // 5. Log replay returns the newest spaceLink state for the project.
        const replayed = harness.store
            .eventsAfter(0, added.id, 100)
            .filter(event => event.data.type === 'project.spaceLink.changed');
        expect(replayed.at(-1)?.data).toEqual({ type: 'project.spaceLink.changed', link: null });
    } finally {
        unsubscribe();
    }
});
