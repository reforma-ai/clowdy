import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BACKEND_PROTOCOL_VERSION } from '@clowdy/protocol';

import { actorKey, LOCAL_OWNER_ACTOR, memberActor } from '../src/actor';
import { closeWorkerStore, workerStoreFor } from '../src/backend/client';
import { BackendMachines } from '../src/backend/machines';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { fetchSharedMcpCatalog, fetchSharedMcpRuntime } from '../src/backend/worker/mcp';
import { executeCommand, executeCommandAsync } from '../src/commands';
import { createRoutes } from '../src/http/routes';
import { McpAuthStore } from '../src/mcp/authStore';
import { McpService } from '../src/mcp/service';
import { McpSettings } from '../src/mcp/settings';
import { cleanTempDirs, command, ScriptEngine, scriptEngines, startHarness, tempDir, waitFor } from './helpers';

import type { BackendMcpServer, BackendMcpServerInput, McpCatalog } from '@clowdy/protocol';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const stop of cleanup.splice(0).reverse()) await stop();
});
afterAll(cleanTempDirs);

async function fixture(engine?: ScriptEngine) {
    const directory = tempDir('shared-mcp-backend');
    const backend = await BackendStore.openSqlite(directory);
    cleanup.push(() => backend.close());
    const machines = new BackendMachines(backend);
    const setup = await backend.db.write(async tx => {
        const { admin } = (await backend.bootstrap(tx))!;
        const alice = await backend.createUser(tx, admin.principal, 'Alice');
        const bob = await backend.createUser(tx, admin.principal, 'Bob');
        const org = await backend.createTeam(tx, admin.principal, 'Shared MCP organization', alice.user.id);
        const space = await backend.createSpace(tx, alice.credential.principal, org.id, 'Shared Space');
        await backend.setMembership(tx, admin.principal, org.id, bob.user.id, { role: 'member', spaceAccess: 'all' });
        const pairing = await machines.createPairing(tx, alice.credential.principal);
        const paired = await machines.pair(tx, {
            code: pairing.code,
            machineKey: crypto.randomUUID(),
            name: 'Shared execution device',
            platform: 'darwin',
            arch: 'arm64',
        });
        await backend.resourceAccess.setAccess(tx, alice.credential.principal, org.id, 'machine', paired.machine.id, {
            mode: 'all',
        });
        return { alice, bob, org, space, paired };
    });
    const server = startBackend(backend, 0);
    cleanup.push(() => server.stop(true));
    const h = await startHarness({}, engine ? { engines: scriptEngines(engine) } : {});
    cleanup.push(() => h.stop());
    const folder = tempDir('shared-mcp-repo');
    const { project } = h.ok('project.add', { name: 'MCP project', folders: [folder] });
    const worker = workerStoreFor(h.config.dataDir);
    worker.saveMembership({
        backendId: backend.backendId,
        url: server.url.origin,
        machineId: setup.paired.machine.id,
        token: setup.paired.credential.token,
        ca: null,
    });
    worker.link(project.id, backend.backendId, setup.space.id);
    const member = memberActor(backend.backendId, setup.bob.user.id, new Set([project.id]));
    const execution = { ownerBackendId: backend.backendId, ownerUserId: setup.bob.user.id };
    const settings = new McpSettings(h.config.configDir ?? h.config.dataDir);
    const create = async (input: BackendMcpServerInput) => {
        const response = await fetch(`${server.url.origin}/v1/organizations/${setup.org.id}/mcp`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${setup.alice.credential.token}`,
                'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
                'content-type': 'application/json',
            },
            body: JSON.stringify(input),
        });
        expect(response.status).toBe(200);
        return (await response.json()) as BackendMcpServer;
    };
    const repo = (servers: Record<string, unknown>) => {
        mkdirSync(join(folder, '.clowdy'), { recursive: true });
        writeFileSync(join(folder, '.clowdy', '.mcp.json'), JSON.stringify({ mcpServers: servers }));
    };
    return { backend, server, h, project, folder, member, execution, settings, create, repo, ...setup };
}

describe('organization and Space shared MCP execution', () => {
    test('delivers encrypted HTTP and stdio secrets only at runtime through the backend and worker', async () => {
        const f = await fixture();
        const http = await f.create({
            name: 'org_http',
            transport: 'http',
            url: 'https://static.example.com/mcp',
            headers: { Authorization: 'Bearer organization-static-secret', 'X-Tenant': 'private-tenant' },
        });
        const stdio = await f.create({
            name: 'space_stdio',
            spaceId: f.space.id,
            transport: 'stdio',
            command: 'node',
            args: ['space-mcp.js'],
            env: { API_KEY: 'space-environment-secret' },
        });
        const metadata = await fetchSharedMcpCatalog(f.h.config.dataDir, f.project.id, f.execution);
        expect(metadata).toMatchObject([
            { id: `mcp_org_${http.id}`, shared: { level: 'organization', hasBearerToken: true } },
            { id: `mcp_org_${stdio.id}`, shared: { level: 'space', envKeys: ['API_KEY'] } },
        ]);
        expect(metadata.every(server => server.headers === undefined && server.env === undefined)).toBe(true);
        const catalog = await f.h.daemon.services.mcp.catalog(f.project, f.member);
        expect(JSON.stringify(catalog)).not.toContain('organization-static-secret');
        expect(JSON.stringify(catalog)).not.toContain('private-tenant');
        expect(JSON.stringify(catalog)).not.toContain('space-environment-secret');
        expect(catalog.servers.find(server => server.id === `mcp_org_${http.id}`)?.auth).toBeUndefined();
        const runtime = await fetchSharedMcpRuntime(f.h.config.dataDir, f.project.id, f.execution);
        expect(runtime).toMatchObject([
            {
                id: `mcp_org_${http.id}`,
                headers: { Authorization: 'Bearer organization-static-secret', 'X-Tenant': 'private-tenant' },
            },
            { id: `mcp_org_${stdio.id}`, env: { API_KEY: 'space-environment-secret' } },
        ]);
        expect(
            await f.h.daemon.services.mcp.serversForProjectAsync(f.project, undefined, f.member, f.execution)
        ).toEqual(runtime);
        const stored = await f.backend.db.read(tx =>
            tx.all<{ headersEncrypted: string; envEncrypted: string }>(
                'SELECT "headersEncrypted", "envEncrypted" FROM organization_mcp_servers'
            )
        );
        expect(JSON.stringify(stored)).not.toContain('organization-static-secret');
        expect(JSON.stringify(stored)).not.toContain('space-environment-secret');
        expect(JSON.stringify(stored)).toContain('enc:v1:');
    });

    test('applies all five precedence levels by case insensitive name', async () => {
        const f = await fixture();
        const mcp = f.h.daemon.services.mcp;
        f.settings.upsert(undefined, { name: 'Merged', transport: 'stdio', command: 'global' });
        expect((await mcp.serversForProjectAsync(f.project))[0]?.command).toBe('global');
        await f.create({ name: 'MERGED', transport: 'stdio', command: 'organization' });
        expect((await mcp.serversForProjectAsync(f.project))[0]?.command).toBe('organization');
        await f.create({ name: 'merged', spaceId: f.space.id, transport: 'stdio', command: 'space-shared' });
        expect((await mcp.serversForProjectAsync(f.project))[0]?.command).toBe('space-shared');
        f.repo({ MeRgEd: { command: 'repo' } });
        expect((await mcp.serversForProjectAsync(f.project))[0]?.command).toBe('repo');
        f.settings.upsert(f.project.id, { name: 'merged', transport: 'stdio', command: 'space-local-ui' });
        expect((await mcp.serversForProjectAsync(f.project))[0]?.command).toBe('space-local-ui');
        expect(await mcp.serversForProjectAsync(f.project)).toHaveLength(1);
        expect((await mcp.serversForProjectAsync(f.project, undefined, f.member, f.execution))[0]?.command).toBe(
            'repo'
        );
    });

    test('isolates member catalog, runtime and HTTP scopes from device owner configurations and restricted org servers', async () => {
        const f = await fixture();
        f.settings.upsert(undefined, { name: 'owner_global', transport: 'stdio', command: 'owner-global-secret-path' });
        const ownerSpace = f.settings.upsert(f.project.id, {
            name: 'owner_space',
            transport: 'stdio',
            command: 'owner-space-secret-path',
        });
        f.repo({ repo_visible: { command: 'repo-tool' } });
        await f.create({ name: 'member_shared', transport: 'stdio', command: 'shared-tool' });
        await f.create({
            name: 'admin_only',
            transport: 'stdio',
            command: 'admin-tool',
            access: { mode: 'selected', userIds: [f.alice.user.id] },
        });
        const mcp = f.h.daemon.services.mcp;
        expect(
            (await mcp.serversForProjectAsync(f.project, undefined, f.member, f.execution))
                .map(server => server.name)
                .sort()
        ).toEqual(['member_shared', 'repo_visible']);
        expect((await mcp.serversForProjectAsync(f.project)).map(server => server.name).sort()).toEqual([
            'admin_only',
            'member_shared',
            'owner_global',
            'owner_space',
            'repo_visible',
        ]);
        const routes = createRoutes({
            services: f.h.daemon.services,
            startedAt: Date.now(),
            version: 'test',
            actorOf: () => f.member,
            shutdown() {},
            keepOpen() {},
        });
        const call = async (path: string, method = 'GET', body?: unknown) => {
            const url = new URL(`http://127.0.0.1${path}`);
            const route = routes.find(route => route.method === method && route.pattern.test(url.pathname))!;
            const request = new Request(url, {
                method,
                ...(body !== undefined && {
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify(body),
                }),
            });
            return route.handle(request, url, []);
        };
        await expect(call('/v1/mcp')).rejects.toMatchObject({ code: 'unauthorized' });
        await expect(call('/v1/mcp?projectId=another-project')).rejects.toMatchObject({ code: 'not_found' });
        const response = await call(`/v1/mcp?projectId=${f.project.id}`);
        const catalog = (await response.json()) as McpCatalog;
        expect(catalog).toMatchObject({ inheritedCount: 0, providerConfigs: [], warnings: [] });
        expect(catalog.configPath).toBeUndefined();
        expect(catalog.servers.every(server => server.sourceFile === undefined)).toBe(true);
        expect(catalog.servers.map(server => server.name).sort()).toEqual(['member_shared', 'repo_visible']);
        expect(JSON.stringify(catalog)).not.toContain(f.folder);
        expect(JSON.stringify(catalog)).not.toContain('owner-');
        await expect(mcp.probe({ id: ownerSpace.id }, f.project, f.member)).rejects.toMatchObject({
            code: 'not_found',
        });
        await expect(mcp.catalog(undefined, f.member)).rejects.toMatchObject({ code: 'unauthorized' });
        await expect(call('/v1/mcp/probe', 'POST', { id: ownerSpace.id })).rejects.toMatchObject({
            code: 'unauthorized',
        });
        await expect(
            call('/v1/mcp/oauth/start', 'POST', { id: ownerSpace.id, redirectUri: 'http://127.0.0.1/callback' })
        ).rejects.toMatchObject({ code: 'unauthorized' });
        await expect(call('/v1/mcp/oauth/sign-out', 'POST', { id: ownerSpace.id })).rejects.toMatchObject({
            code: 'unauthorized',
        });
        await expect(
            call('/v1/mcp/probe', 'POST', { id: ownerSpace.id, projectId: f.project.id })
        ).rejects.toMatchObject({ code: 'not_found' });
        await expect(
            call('/v1/mcp/oauth/start', 'POST', {
                id: ownerSpace.id,
                projectId: f.project.id,
                redirectUri: 'http://127.0.0.1/callback',
            })
        ).rejects.toMatchObject({ code: 'not_found' });
        await expect(
            call('/v1/mcp/oauth/sign-out', 'POST', { id: ownerSpace.id, projectId: f.project.id })
        ).rejects.toMatchObject({ code: 'not_found' });
        await expect(
            call('/v1/mcp/provider-config', 'POST', { providerId: 'claude', projectId: f.project.id })
        ).rejects.toMatchObject({ code: 'unauthorized' });
        const visible = catalog.servers.find(server => server.name === 'member_shared')!;
        const probed = await call('/v1/mcp/probe', 'POST', { id: visible.id, projectId: f.project.id });
        expect(await probed.json()).toMatchObject({ auth: { status: 'none' } });
    });

    test('Driver launches member runs with their authorized shared MCPs and no machine owner configurations', async () => {
        const engine = new ScriptEngine(async function* () {
            yield { type: 'text', delta: 'Completed', done: true, messageId: 'message' };
            yield { type: 'done', result: 'Completed' };
        });
        const f = await fixture(engine);
        f.settings.upsert(undefined, { name: 'owner_global', transport: 'stdio', command: 'owner-tool' });
        f.settings.upsert(f.project.id, { name: 'owner_space', transport: 'stdio', command: 'owner-space-tool' });
        await f.create({ name: 'member_shared', transport: 'stdio', command: 'shared-tool' });
        await f.create({
            name: 'admin_only',
            transport: 'stdio',
            command: 'admin-tool',
            access: { mode: 'selected', userIds: [f.alice.user.id] },
        });
        f.repo({ repo_visible: { command: 'repo-tool' } });
        const created = await executeCommandAsync(
            f.h.daemon.services,
            command('chat.create', {
                projectId: f.project.id,
                title: 'Member MCP run',
                engine: 'fake',
            }),
            f.member
        );
        expect(created.ok).toBe(true);
        if (!created.ok || typeof created.data !== 'object' || created.data === null || !('chat' in created.data)) {
            throw new Error('Chat creation failed');
        }
        const chat = created.data.chat as { id: string };
        const sent = executeCommand(
            f.h.daemon.services,
            command('chat.send', {
                chatId: chat.id,
                text: 'Use the shared MCPs',
            }),
            f.member
        );
        expect(sent.ok).toBe(true);
        await waitFor(() => engine.turns[0], 'member engine turn');
        expect(engine.turns[0]?.mcpServers?.map(server => server.name).sort()).toEqual([
            'member_shared',
            'repo_visible',
        ]);
    });

    test('shared MCP catalog and runtime OAuth state follow the actor rather than the device user', async () => {
        const f = await fixture();
        const shared = await f.create({
            name: 'oauth_shared',
            transport: 'http',
            url: 'https://oauth.example.com/mcp',
        });
        const id = `mcp_org_${shared.id}`;
        const alice = memberActor(f.backend.backendId, f.alice.user.id, new Set([f.project.id]));
        const auth = new McpAuthStore(f.h.config.configDir ?? f.h.config.dataDir);
        auth.setEntry(
            id,
            shared.url!,
            { status: 'authorized', tokens: { accessToken: 'alice-oauth-token', tokenType: 'Bearer' } },
            actorKey(alice)
        );
        auth.setEntry(id, shared.url!, { status: 'unauthorized' }, actorKey(f.member));
        const service = new McpService(
            f.h.store,
            f.h.config,
            f.h.daemon.services.agents,
            {},
            {
                autoProbe: false,
            }
        );
        cleanup.push(() => service.stop());
        expect((await service.catalog(f.project, alice)).servers[0]?.auth?.status).toBe('authorized');
        expect((await service.catalog(f.project, f.member)).servers[0]?.auth?.status).toBe('unauthorized');
        const aliceRuntime = await service.serversForProjectAsync(f.project, undefined, alice);
        const bobRuntime = await service.serversForProjectAsync(f.project, undefined, f.member);
        expect(aliceRuntime[0]?.url).toStartWith('http://127.0.0.1:');
        expect(bobRuntime[0]?.url).toBe('https://oauth.example.com/mcp');
        await service.signOutOAuth({ id }, f.project, f.member);
        expect((await service.catalog(f.project, alice)).servers[0]?.auth?.status).toBe('authorized');
    });

    test('keeps the last authorized shared configurations offline without reusing another actor cache', async () => {
        const f = await fixture();
        await f.create({ name: 'shared', transport: 'stdio', command: 'shared-tool' });
        f.settings.upsert(undefined, { name: 'local', transport: 'stdio', command: 'local-tool' });
        const mcp = f.h.daemon.services.mcp;
        expect((await mcp.serversForProjectAsync(f.project)).map(server => server.name)).toEqual(['local', 'shared']);
        expect(await fetchSharedMcpCatalog(f.h.config.dataDir, f.project.id)).toHaveLength(1);
        f.server.stop(true);
        expect((await mcp.serversForProjectAsync(f.project)).map(server => server.name)).toEqual(['local', 'shared']);
        expect(await fetchSharedMcpCatalog(f.h.config.dataDir, f.project.id)).toHaveLength(1);
        expect(await mcp.serversForProjectAsync(f.project, undefined, f.member, f.execution)).toEqual([]);
    });

    test.each([404, 405])('an older backend returning %s leaves local MCP execution working', async status => {
        const h = await startHarness();
        cleanup.push(() => h.stop());
        const server = Bun.serve({ port: 0, fetch: () => Response.json({ error: { code: 'not_found' } }, { status }) });
        cleanup.push(() => server.stop(true));
        const worker = workerStoreFor(h.config.dataDir);
        worker.saveMembership({
            backendId: 'older-backend',
            url: server.url.origin,
            machineId: 'machine',
            token: 'worker',
            ca: null,
        });
        worker.link(h.personal.id, 'older-backend', 'space');
        const settings = new McpSettings(h.config.configDir ?? h.config.dataDir);
        settings.upsert(undefined, { name: 'local', transport: 'stdio', command: 'local-tool' });
        expect(await fetchSharedMcpCatalog(h.config.dataDir, h.personal.id)).toEqual([]);
        expect(await fetchSharedMcpRuntime(h.config.dataDir, h.personal.id)).toEqual([]);
        expect(
            await h.daemon.services.mcp.serversForProjectAsync(h.personal, undefined, LOCAL_OWNER_ACTOR)
        ).toMatchObject([{ name: 'local', command: 'local-tool' }]);
        expect(readFileSync(settings.file, 'utf8')).toContain('local-tool');
    });

    test('a backend permission denial discards last-good decrypted configuration', async () => {
        const dataDir = tempDir('mcp-denied');
        cleanup.push(() => closeWorkerStore(dataDir));
        let denied = false;
        const server = Bun.serve({
            port: 0,
            fetch: () =>
                denied
                    ? Response.json({ error: { code: 'forbidden' } }, { status: 403 })
                    : Response.json({
                          servers: [
                              {
                                  id: 'shared',
                                  name: 'shared',
                                  transport: 'stdio',
                                  command: 'tool',
                                  enabled: true,
                                  teamId: 'org',
                                  spaceId: null,
                                  level: 'organization',
                                  env: { TOKEN: 'saved-secret' },
                              },
                          ],
                      }),
        });
        cleanup.push(() => server.stop(true));
        const worker = workerStoreFor(dataDir);
        worker.saveMembership({
            backendId: 'backend',
            url: server.url.origin,
            machineId: 'machine',
            token: 'worker',
            ca: null,
        });
        worker.link('project', 'backend', 'space');
        expect(await fetchSharedMcpRuntime(dataDir, 'project')).toMatchObject([{ env: { TOKEN: 'saved-secret' } }]);
        denied = true;
        expect(await fetchSharedMcpRuntime(dataDir, 'project')).toEqual([]);
    });
});
