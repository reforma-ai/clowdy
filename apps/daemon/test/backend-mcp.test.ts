import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKEND_PROTOCOL_VERSION } from '@clowdy/protocol';

import { BackendMachines } from '../src/backend/machines';
import { BackendSecretBox } from '../src/backend/secretBox';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';

import type { BackendMcpServer, BackendRuntimeMcpServer } from '@clowdy/protocol';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});

async function createMcpFixture() {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-backend-mcp-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const store = await BackendStore.openSqlite(directory);
    cleanup.push(() => store.close());
    const machines = new BackendMachines(store);

    const setup = await store.db.write(async tx => {
        const { admin } = (await store.bootstrap(tx))!;
        const alice = await store.createUser(tx, admin.principal, 'Alice');
        const carol = await store.createUser(tx, admin.principal, 'Carol');
        const bob = await store.createUser(tx, admin.principal, 'Bob');
        const dave = await store.createUser(tx, admin.principal, 'Dave');
        const outsider = await store.createUser(tx, admin.principal, 'Outsider');

        const orgA = await store.createTeam(tx, admin.principal, 'Acme', alice.user.id);
        const orgB = await store.createTeam(tx, admin.principal, 'Beta', alice.user.id);

        const spaceA1 = await store.createSpace(tx, alice.credential.principal, orgA.id, 'Frontend');
        const spaceA2 = await store.createSpace(tx, alice.credential.principal, orgA.id, 'Backend');
        const spaceB1 = await store.createSpace(tx, alice.credential.principal, orgB.id, 'Beta Space');

        await store.setMembership(tx, admin.principal, orgA.id, carol.user.id, { role: 'admin' });
        await store.setMembership(tx, admin.principal, orgA.id, bob.user.id, {
            role: 'member',
            spaceAccess: 'selected',
            spaceIds: [spaceA1.id],
        });
        await store.setMembership(tx, admin.principal, orgA.id, dave.user.id, {
            role: 'member',
            spaceAccess: 'all',
        });

        const personalTeamId = await store.ensurePersonalOrganization(tx, alice.user.id);
        const personalSpace = await store.createSpace(tx, alice.credential.principal, personalTeamId, 'Personal', {
            personal: true,
        });

        // Pair a machine owned by Alice and share it with Org A so Bob and Dave can run chats on it.
        const pairing = await machines.createPairing(tx, alice.credential.principal);
        const paired = await machines.pair(tx, {
            code: pairing.code,
            machineKey: crypto.randomUUID(),
            name: 'Shared Box',
            platform: 'darwin',
            arch: 'arm64',
        });
        await store.resourceAccess.setAccess(tx, alice.credential.principal, orgA.id, 'machine', paired.machine.id, {
            mode: 'selected',
            userIds: [bob.user.id, dave.user.id],
        });

        return {
            admin,
            alice,
            carol,
            bob,
            dave,
            outsider,
            orgA,
            orgB,
            spaceA1,
            spaceA2,
            spaceB1,
            personalTeamId,
            personalSpace,
            worker: paired.credential,
            machine: paired.machine,
        };
    });

    const server = startBackend(store, 0);
    cleanup.push(() => server.stop(true));

    const call = async <T = Record<string, unknown>>(
        method: string,
        path: string,
        token: string,
        options: { body?: unknown; headers?: Record<string, string> } = {}
    ) => {
        const response = await fetch(`${server.url}${path}`, {
            method,
            headers: {
                authorization: `Bearer ${token}`,
                'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
                ...(options.body !== undefined && { 'content-type': 'application/json' }),
                ...options.headers,
            },
            ...(options.body !== undefined && { body: JSON.stringify(options.body) }),
        });
        return { status: response.status, json: (await response.json()) as T };
    };

    return { directory, store, machines, server, call, ...setup };
}

describe('BackendSecretBox', () => {
    test('seals and opens with AAD binding using hex key, base64 key, file key (0600), and ephemeral key', () => {
        const rawKey = randomBytes(32);
        const aad = { teamId: 'team_1', serverId: 'mcp_1', field: 'env' as const };

        // 64-char hex key
        const hexBox = new BackendSecretBox('', { envKey: rawKey.toString('hex') });
        const sealedHex = hexBox.sealJson({ API_KEY: 'super-secret-value' }, aad);
        expect(sealedHex.startsWith('enc:v1:')).toBe(true);
        expect(sealedHex).not.toContain('super-secret-value');
        expect(hexBox.openJson(sealedHex, aad)).toEqual({ API_KEY: 'super-secret-value' });

        // Wrong teamId, serverId, or field fails AAD verification
        expect(() => hexBox.openJson(sealedHex, { ...aad, teamId: 'team_2' })).toThrow();
        expect(() => hexBox.openJson(sealedHex, { ...aad, serverId: 'mcp_2' })).toThrow();
        expect(() => hexBox.openJson(sealedHex, { ...aad, field: 'headers' })).toThrow();

        // 32-byte base64 key opens the same ciphertext
        const b64Box = new BackendSecretBox('', { envKey: rawKey.toString('base64') });
        expect(b64Box.openJson(sealedHex, aad)).toEqual({ API_KEY: 'super-secret-value' });

        // Invalid CLOWDY_BACKEND_SECRET_KEY fails fast
        expect(() => new BackendSecretBox('', { envKey: 'too-short' })).toThrow(/CLOWDY_BACKEND_SECRET_KEY/);
        expect(() => new BackendSecretBox('', { envKey: 'z'.repeat(64) })).toThrow(/CLOWDY_BACKEND_SECRET_KEY/);

        // File fallback creates backend-secrets.key with mode 0600 and persists across instances
        const dir = mkdtempSync(join(tmpdir(), 'clowdy-secret-box-'));
        cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
        const fileBox1 = new BackendSecretBox(dir, { envKey: '' });
        const sealedFile = fileBox1.seal('hello-secret', aad);
        expect(statSync(join(dir, 'backend-secrets.key')).mode & 0o777).toBe(0o600);
        const fileBox2 = new BackendSecretBox(dir, { envKey: '' });
        expect(fileBox2.open(sealedFile, aad)).toBe('hello-secret');

        // Ephemeral in-memory key when directory === ''
        const memBox1 = new BackendSecretBox('', { envKey: '' });
        const memBox2 = new BackendSecretBox('', { envKey: '' });
        const sealedMem = memBox1.seal('ephemeral', aad);
        expect(memBox1.open(sealedMem, aad)).toBe('ephemeral');
        expect(() => memBox2.open(sealedMem, aad)).toThrow();
    });
});

describe('Backend MCP CRUD, write-only secrets, encryption at rest, and PATCH merging', () => {
    test('supports http and stdio CRUD, encrypts secrets in SQLite, redacts API responses, and merges null keys on PATCH', async () => {
        const f = await createMcpFixture();

        // Create HTTP org-wide server with Bearer token + custom header (default access mode = 'all')
        const createdHttp = await f.call<BackendMcpServer>(
            'POST',
            `/v1/organizations/${f.orgA.id}/mcp`,
            f.alice.credential.token,
            {
                body: {
                    name: 'Linear',
                    transport: 'http',
                    url: 'https://mcp.linear.app/mcp',
                    headers: {
                        Authorization: 'Bearer linear-top-secret-123',
                        'X-Tenant': 'acme-secret-tenant',
                    },
                },
            }
        );
        expect(createdHttp.status).toBe(200);
        expect(createdHttp.json).toMatchObject({
            teamId: f.orgA.id,
            spaceId: null,
            name: 'Linear',
            transport: 'http',
            enabled: true,
            url: 'https://mcp.linear.app/mcp',
            headerNames: ['Authorization', 'X-Tenant'],
            hasBearerToken: true,
            access: { mode: 'all', userIds: [] },
            canUse: true,
            canManage: true,
            accountEnabled: true,
            createdByUserId: f.alice.user.id,
        });
        expect(JSON.stringify(createdHttp.json)).not.toContain('linear-top-secret-123');
        expect(JSON.stringify(createdHttp.json)).not.toContain('acme-secret-tenant');
        expect('headers' in createdHttp.json).toBe(false);

        // Create stdio Space-scoped server with env secrets
        const createdStdio = await f.call<BackendMcpServer>(
            'POST',
            `/v1/organizations/${f.orgA.id}/mcp`,
            f.alice.credential.token,
            {
                body: {
                    spaceId: f.spaceA1.id,
                    name: 'GithubLocal',
                    transport: 'stdio',
                    command: 'npx',
                    args: ['-y', '@modelcontextprotocol/server-github'],
                    env: {
                        GITHUB_TOKEN: 'ghp_secret_value_abc',
                        LOG_LEVEL: 'info',
                    },
                    access: { mode: 'selected', userIds: [f.bob.user.id] },
                },
            }
        );
        expect(createdStdio.status).toBe(200);
        expect(createdStdio.json).toMatchObject({
            teamId: f.orgA.id,
            spaceId: f.spaceA1.id,
            name: 'GithubLocal',
            transport: 'stdio',
            enabled: true,
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-github'],
            envKeys: ['GITHUB_TOKEN', 'LOG_LEVEL'],
            access: { mode: 'selected', userIds: [f.bob.user.id] },
            canUse: false,
            canManage: true,
            accountEnabled: true,
        });
        expect(JSON.stringify(createdStdio.json)).not.toContain('ghp_secret_value_abc');
        expect('env' in createdStdio.json).toBe(false);

        // Verify raw SQLite database stores AES-256-GCM ciphertext, NEVER plaintext secrets, and audit logs omit secrets
        const rawDb = new Database(join(f.directory, 'backend.sqlite'), { readonly: true });
        try {
            const httpRow = rawDb
                .query('SELECT headersEncrypted, headerNames, hasBearerToken FROM organization_mcp_servers WHERE id=?')
                .get(createdHttp.json.id) as {
                headersEncrypted: string;
                headerNames: string;
                hasBearerToken: number;
            };
            expect(httpRow.headersEncrypted.startsWith('enc:v1:')).toBe(true);
            expect(httpRow.headersEncrypted).not.toContain('linear-top-secret-123');
            expect(httpRow.headersEncrypted).not.toContain('acme-secret-tenant');

            const stdioRow = rawDb
                .query('SELECT envEncrypted, envKeys FROM organization_mcp_servers WHERE id=?')
                .get(createdStdio.json.id) as { envEncrypted: string; envKeys: string };
            expect(stdioRow.envEncrypted.startsWith('enc:v1:')).toBe(true);
            expect(stdioRow.envEncrypted).not.toContain('ghp_secret_value_abc');

            const auditRows = rawDb.query('SELECT detail FROM audit_events').all() as { detail: string }[];
            const allAudit = auditRows.map(r => r.detail).join('\n');
            expect(allAudit).not.toContain('linear-top-secret-123');
            expect(allAudit).not.toContain('ghp_secret_value_abc');
        } finally {
            rawDb.close();
        }

        // Duplicate name in same scope (case-insensitive) -> 409 conflict
        const dup = await f.call('POST', `/v1/organizations/${f.orgA.id}/mcp`, f.alice.credential.token, {
            body: { name: 'linear', transport: 'http', url: 'https://example.com' },
        });
        expect(dup.status).toBe(409);

        // Same name in a Space scope IS allowed (overrides org-wide)
        const spaceOverride = await f.call<BackendMcpServer>(
            'POST',
            `/v1/organizations/${f.orgA.id}/mcp`,
            f.alice.credential.token,
            {
                body: { spaceId: f.spaceA1.id, name: 'Linear', transport: 'http', url: 'https://space.linear.app/mcp' },
            }
        );
        expect(spaceOverride.status).toBe(200);

        // Reserved name and invalid URL/null secrets on POST rejected with 400
        expect(
            (
                await f.call('POST', `/v1/organizations/${f.orgA.id}/mcp`, f.alice.credential.token, {
                    body: { name: 'Clowdy', transport: 'http', url: 'https://example.com' },
                })
            ).status
        ).toBe(400);
        expect(
            (
                await f.call('POST', `/v1/organizations/${f.orgA.id}/mcp`, f.alice.credential.token, {
                    body: { name: 'BadUrl', transport: 'http', url: 'file:///etc/passwd' },
                })
            ).status
        ).toBe(400);
        expect(
            (
                await f.call('POST', `/v1/organizations/${f.orgA.id}/mcp`, f.alice.credential.token, {
                    body: { name: 'NullOnCreate', transport: 'stdio', command: 'echo', env: { K: null } },
                })
            ).status
        ).toBe(400);

        // PATCH omitting headers preserves saved headers unchanged
        const patchNameOnly = await f.call<BackendMcpServer>(
            'PATCH',
            `/v1/organizations/${f.orgA.id}/mcp/${createdHttp.json.id}`,
            f.alice.credential.token,
            { body: { url: 'https://mcp.linear.app/v2' } }
        );
        expect(patchNameOnly.status).toBe(200);
        expect(patchNameOnly.json.headerNames).toEqual(['Authorization', 'X-Tenant']);
        expect(patchNameOnly.json.hasBearerToken).toBe(true);

        // PATCH with null preserves Authorization (case-insensitively), replaces X-Tenant, drops omitted keys
        const patchMerge = await f.call<BackendMcpServer>(
            'PATCH',
            `/v1/organizations/${f.orgA.id}/mcp/${createdHttp.json.id}`,
            f.alice.credential.token,
            {
                body: {
                    headers: {
                        authorization: null,
                        'X-New': 'added-value',
                    },
                },
            }
        );
        expect(patchMerge.status).toBe(200);
        expect(patchMerge.json.headerNames).toEqual(['X-New', 'authorization']);
        expect(patchMerge.json.hasBearerToken).toBe(true);

        // PATCH with null for unknown key rejects cleanly with 400 invalid
        expect(
            (
                await f.call(
                    'PATCH',
                    `/v1/organizations/${f.orgA.id}/mcp/${createdHttp.json.id}`,
                    f.alice.credential.token,
                    {
                        body: { headers: { 'X-Does-Not-Exist': null } },
                    }
                )
            ).status
        ).toBe(400);

        // PATCH stdio env with null preserves GITHUB_TOKEN and removes LOG_LEVEL
        const patchEnv = await f.call<BackendMcpServer>(
            'PATCH',
            `/v1/organizations/${f.orgA.id}/mcp/${createdStdio.json.id}`,
            f.alice.credential.token,
            {
                body: {
                    env: { GITHUB_TOKEN: null, EXTRA: 'val2' },
                },
            }
        );
        expect(patchEnv.status).toBe(200);
        expect(patchEnv.json.envKeys).toEqual(['EXTRA', 'GITHUB_TOKEN']);

        // Verify decrypted runtime reflects exact merged secrets!
        const runtime = await f.call<{ servers: BackendRuntimeMcpServer[] }>(
            'GET',
            `/v1/spaces/${f.spaceA1.id}/mcp/runtime`,
            f.worker.token,
            { headers: { 'x-clowdy-chat-owner': f.bob.user.id } }
        );
        expect(runtime.status).toBe(200);
        // Org-wide Linear first, then Space-scoped GithubLocal and Space-scoped Linear
        expect(runtime.json.servers.map(s => [s.level, s.name])).toEqual([
            ['organization', 'Linear'],
            ['space', 'GithubLocal'],
            ['space', 'Linear'],
        ]);
        expect(runtime.json.servers[0]).toMatchObject({
            url: 'https://mcp.linear.app/v2',
            headers: { authorization: 'Bearer linear-top-secret-123', 'X-New': 'added-value' },
            hasStaticAuth: true,
        });
        expect(runtime.json.servers[1]).toMatchObject({
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-github'],
            env: { GITHUB_TOKEN: 'ghp_secret_value_abc', EXTRA: 'val2' },
        });

        // DELETE removes server and its resource access policy
        const del = await f.call(
            'DELETE',
            `/v1/organizations/${f.orgA.id}/mcp/${spaceOverride.json.id}`,
            f.alice.credential.token
        );
        expect(del.status).toBe(200);
        expect(del.json).toEqual({ ok: true });
        expect(
            (
                await f.call(
                    'GET',
                    `/v1/organizations/${f.orgA.id}/resources/mcp/${spaceOverride.json.id}/access`,
                    f.alice.credential.token
                )
            ).status
        ).toBe(404);
    });
});

describe('Backend MCP access control, redaction, Personal org, preferences, and worker runtime', () => {
    test('enforces access modes, Space visibility filtering, non-admin redaction, Personal org rules, and account preferences', async () => {
        const f = await createMcpFixture();

        // Personal organization rejects mutations (400) and returns empty list
        expect(
            (
                await f.call<{ servers: BackendMcpServer[] }>(
                    'GET',
                    `/v1/organizations/${f.personalTeamId}/mcp`,
                    f.alice.credential.token
                )
            ).json
        ).toEqual({
            servers: [],
        });
        expect(
            (
                await f.call('POST', `/v1/organizations/${f.personalTeamId}/mcp`, f.alice.credential.token, {
                    body: { name: 'PersonalMcp', transport: 'http', url: 'https://example.com' },
                })
            ).status
        ).toBe(400);
        expect(
            (
                await f.call<{ servers: BackendMcpServer[]; teamName: string }>(
                    'GET',
                    `/v1/spaces/${f.personalSpace.id}/mcp`,
                    f.alice.credential.token
                )
            ).json
        ).toEqual({ servers: [], teamName: 'Personal' });

        // Create 4 MCP servers in Org A:
        // 1. orgAll (mode: all, enabled: true)
        // 2. orgAdmins (mode: admins, enabled: true)
        // 3. orgDisabled (mode: all, enabled: false)
        // 4. spaceA2All (spaceId: spaceA2, mode: all, enabled: true) - Bob does NOT have access to spaceA2!
        // 5. spaceA1Selected (spaceId: spaceA1, mode: selected [bob], enabled: true)
        const create = (body: Record<string, unknown>) =>
            f.call<BackendMcpServer>('POST', `/v1/organizations/${f.orgA.id}/mcp`, f.alice.credential.token, { body });

        const orgAll = (await create({ name: 'OrgAll', transport: 'http', url: 'https://all.example.com' })).json;
        const orgAdmins = (
            await create({
                name: 'OrgAdmins',
                transport: 'http',
                url: 'https://admins.example.com',
                access: { mode: 'selected', userIds: [f.alice.user.id, f.carol.user.id] },
            })
        ).json;
        const orgDisabled = (
            await create({
                name: 'OrgDisabled',
                transport: 'http',
                url: 'https://disabled.example.com',
                enabled: false,
            })
        ).json;
        const spaceA2All = (
            await create({
                spaceId: f.spaceA2.id,
                name: 'SpaceA2Mcp',
                transport: 'http',
                url: 'https://a2.example.com',
            })
        ).json;
        const spaceA1Selected = (
            await create({
                spaceId: f.spaceA1.id,
                name: 'SpaceA1Selected',
                transport: 'http',
                url: 'https://a1.example.com',
                access: { mode: 'selected', userIds: [f.bob.user.id, f.dave.user.id] },
            })
        ).json;

        // Non-admin member Bob cannot create, update, or delete
        expect(
            (
                await f.call('POST', `/v1/organizations/${f.orgA.id}/mcp`, f.bob.credential.token, {
                    body: { name: 'BobTry', transport: 'http', url: 'https://bob.example.com' },
                })
            ).status
        ).toBe(403);
        expect(
            (
                await f.call('PATCH', `/v1/organizations/${f.orgA.id}/mcp/${orgAll.id}`, f.bob.credential.token, {
                    body: { enabled: false },
                })
            ).status
        ).toBe(403);
        expect(
            (await f.call('DELETE', `/v1/organizations/${f.orgA.id}/mcp/${orgAll.id}`, f.bob.credential.token)).status
        ).toBe(403);

        // Org admin Carol sees all 5 servers including disabled and full access.userIds
        const carolList = await f.call<{ servers: BackendMcpServer[] }>(
            'GET',
            `/v1/organizations/${f.orgA.id}/mcp`,
            f.carol.credential.token
        );
        expect(carolList.status).toBe(200);
        expect(carolList.json.servers.map(s => s.name)).toEqual([
            'OrgAdmins',
            'OrgAll',
            'OrgDisabled',
            'SpaceA1Selected',
            'SpaceA2Mcp',
        ]);
        expect(carolList.json.servers.find(s => s.id === spaceA1Selected.id)?.access.userIds).toEqual(
            [f.bob.user.id, f.dave.user.id].sort()
        );

        // Non-admin member Bob (only has spaceA1 access) sees ONLY OrgAll and SpaceA1Selected,
        // NOT OrgAdmins, NOT OrgDisabled, NOT SpaceA2Mcp, and access.userIds is redacted to []!
        const bobOrgList = await f.call<{ servers: BackendMcpServer[] }>(
            'GET',
            `/v1/organizations/${f.orgA.id}/mcp`,
            f.bob.credential.token
        );
        expect(bobOrgList.status).toBe(200);
        expect(bobOrgList.json.servers.map(s => s.name)).toEqual(['OrgAll', 'SpaceA1Selected']);
        for (const s of bobOrgList.json.servers) {
            expect(s.canUse).toBe(true);
            expect(s.canManage).toBe(false);
            expect(s.access.userIds).toEqual([]);
        }

        // Bob can toggle his personal accountEnabled preference on OrgAll without affecting Dave
        const toggled = await f.call<BackendMcpServer>(
            'PUT',
            `/v1/organizations/${f.orgA.id}/mcp/${orgAll.id}/account-preference`,
            f.bob.credential.token,
            { body: { enabled: false } }
        );
        expect(toggled.status).toBe(200);
        expect(toggled.json.accountEnabled).toBe(false);
        expect(toggled.json.enabled).toBe(true);
        expect(toggled.json.access.userIds).toEqual([]);

        // Bob cannot toggle preference on OrgAdmins (no access -> 404 non-disclosure) or SpaceA2Mcp (no Space access -> 404)
        expect(
            (
                await f.call(
                    'PUT',
                    `/v1/organizations/${f.orgA.id}/mcp/${orgAdmins.id}/account-preference`,
                    f.bob.credential.token,
                    { body: { enabled: false } }
                )
            ).status
        ).toBe(404);
        expect(
            (
                await f.call(
                    'PUT',
                    `/v1/organizations/${f.orgA.id}/mcp/${spaceA2All.id}/account-preference`,
                    f.bob.credential.token,
                    { body: { enabled: false } }
                )
            ).status
        ).toBe(404);

        // GET /v1/spaces/:spaceA1/mcp for Bob (client) shows OrgAll (accountEnabled=false) and SpaceA1Selected
        const bobSpaceList = await f.call<{ servers: BackendMcpServer[]; teamName: string }>(
            'GET',
            `/v1/spaces/${f.spaceA1.id}/mcp`,
            f.bob.credential.token
        );
        expect(bobSpaceList.status).toBe(200);
        expect(bobSpaceList.json.teamName).toBe('Acme');
        expect(bobSpaceList.json.servers.map(s => [s.name, s.accountEnabled])).toEqual([
            ['OrgAll', false],
            ['SpaceA1Selected', true],
        ]);

        // GET /v1/spaces/:spaceA1/mcp for Alice (org admin) includes OrgDisabled and OrgAdmins
        const aliceSpaceList = await f.call<{ servers: BackendMcpServer[]; teamName: string }>(
            'GET',
            `/v1/spaces/${f.spaceA1.id}/mcp`,
            f.alice.credential.token
        );
        expect(aliceSpaceList.status).toBe(200);
        expect(aliceSpaceList.json.servers.map(s => s.name)).toEqual([
            'OrgAdmins',
            'OrgAll',
            'OrgDisabled',
            'SpaceA1Selected',
        ]);
        expect(aliceSpaceList.json.servers.find(s => s.id === orgDisabled.id)?.enabled).toBe(false);

        // GET /v1/spaces/:spaceA1/mcp/runtime is strictly WORKER-ONLY: client and admin get 403!
        expect((await f.call('GET', `/v1/spaces/${f.spaceA1.id}/mcp/runtime`, f.alice.credential.token)).status).toBe(
            403
        );
        expect((await f.call('GET', `/v1/spaces/${f.spaceA1.id}/mcp/runtime`, f.admin.token)).status).toBe(403);

        // Worker runtime for Bob excludes OrgAll (Bob disabled accountEnabled), OrgAdmins, OrgDisabled -> only SpaceA1Selected
        const bobRuntime = await f.call<{ servers: BackendRuntimeMcpServer[] }>(
            'GET',
            `/v1/spaces/${f.spaceA1.id}/mcp/runtime`,
            f.worker.token,
            { headers: { 'x-clowdy-chat-owner': f.bob.user.id } }
        );
        expect(bobRuntime.status).toBe(200);
        expect(bobRuntime.json.servers.map(s => s.name)).toEqual(['SpaceA1Selected']);

        // Worker runtime for Dave includes OrgAll (Dave's accountEnabled is still true) and SpaceA1Selected
        const daveRuntime = await f.call<{ servers: BackendRuntimeMcpServer[] }>(
            'GET',
            `/v1/spaces/${f.spaceA1.id}/mcp/runtime`,
            f.worker.token,
            { headers: { 'x-clowdy-chat-owner': f.dave.user.id } }
        );
        expect(daveRuntime.status).toBe(200);
        expect(daveRuntime.json.servers.map(s => s.name)).toEqual(['OrgAll', 'SpaceA1Selected']);

        // Worker runtime for machine owner (no x-clowdy-chat-owner header) resolves Alice (admin -> OrgAdmins + OrgAll, not SpaceA1Selected since not selected)
        const ownerRuntime = await f.call<{ servers: BackendRuntimeMcpServer[] }>(
            'GET',
            `/v1/spaces/${f.spaceA1.id}/mcp/runtime`,
            f.worker.token
        );
        expect(ownerRuntime.status).toBe(200);
        expect(ownerRuntime.json.servers.map(s => s.name)).toEqual(['OrgAdmins', 'OrgAll']);

        // Worker spoofing an unauthorized chat owner (outsider or Bob on spaceA2) is rejected with 403!
        expect(
            (
                await f.call('GET', `/v1/spaces/${f.spaceA1.id}/mcp/runtime`, f.worker.token, {
                    headers: { 'x-clowdy-chat-owner': f.outsider.user.id },
                })
            ).status
        ).toBe(403);
        expect(
            (
                await f.call('GET', `/v1/spaces/${f.spaceA2.id}/mcp/runtime`, f.worker.token, {
                    headers: { 'x-clowdy-chat-owner': f.bob.user.id },
                })
            ).status
        ).toBe(403);

        // Resource access routes for 'mcp': GET/PUT work for org admin, foreign ID -> 404, DELETE -> 400
        const accessPath = `/v1/organizations/${f.orgA.id}/resources/mcp/${orgAll.id}/access`;
        expect((await f.call('GET', accessPath, f.carol.credential.token)).status).toBe(200);
        expect((await f.call('GET', accessPath, f.bob.credential.token)).status).toBe(403);
        const updatedAccess = await f.call('PUT', accessPath, f.carol.credential.token, {
            body: { mode: 'selected', userIds: [f.dave.user.id] },
        });
        expect(updatedAccess.status).toBe(200);
        expect(updatedAccess.json).toMatchObject({ mode: 'selected', userIds: [f.dave.user.id] });

        // Foreign org admin querying orgA's server via orgB gets 404 (non-disclosure)
        expect(
            (
                await f.call(
                    'PUT',
                    `/v1/organizations/${f.orgB.id}/resources/mcp/${orgAll.id}/access`,
                    f.alice.credential.token,
                    { body: { mode: 'all' } }
                )
            ).status
        ).toBe(404);

        // DELETE /resources/mcp/:id/access rejects with 400 for existing server and 404 for foreign server
        expect((await f.call('DELETE', accessPath, f.carol.credential.token)).status).toBe(400);
        expect(
            (
                await f.call(
                    'DELETE',
                    `/v1/organizations/${f.orgB.id}/resources/mcp/${orgAll.id}/access`,
                    f.alice.credential.token
                )
            ).status
        ).toBe(404);
    });
});

describe('Space deletion and Space move cleanup for Space-scoped MCP servers', () => {
    test('deletes Space-scoped MCP servers and access policies when Space is deleted or moved', async () => {
        const f = await createMcpFixture();

        const orgWideRes = await f.call<BackendMcpServer>(
            'POST',
            `/v1/organizations/${f.orgA.id}/mcp`,
            f.alice.credential.token,
            {
                body: { name: 'OrgWide', transport: 'http', url: 'https://org.example.com' },
            }
        );
        expect(orgWideRes.status).toBe(200);
        const orgWide = orgWideRes.json;
        const space1McpRes = await f.call<BackendMcpServer>(
            'POST',
            `/v1/organizations/${f.orgA.id}/mcp`,
            f.alice.credential.token,
            {
                body: {
                    spaceId: f.spaceA1.id,
                    name: 'Space1Mcp',
                    transport: 'stdio',
                    command: 'node',
                    env: { SECRET: 's1' },
                },
            }
        );
        expect(space1McpRes.status).toBe(200);
        const space1Mcp = space1McpRes.json;
        const space2McpRes = await f.call<BackendMcpServer>(
            'POST',
            `/v1/organizations/${f.orgA.id}/mcp`,
            f.alice.credential.token,
            {
                body: {
                    spaceId: f.spaceA2.id,
                    name: 'Space2Mcp',
                    transport: 'http',
                    url: 'https://s2.example.com',
                    headers: { Authorization: 'Bearer s2-secret' },
                },
            }
        );
        expect(space2McpRes.status).toBe(200);
        const space2Mcp = space2McpRes.json;

        // Add user preference on space1Mcp to ensure cascade deletes cleanly too
        await f.call(
            'PUT',
            `/v1/organizations/${f.orgA.id}/mcp/${space1Mcp.id}/account-preference`,
            f.alice.credential.token,
            { body: { enabled: false } }
        );

        // 1. Delete spaceA1 -> space1Mcp + its access + preferences removed; orgWide & space2Mcp untouched
        const delSpace = await f.call('DELETE', `/v1/spaces/${f.spaceA1.id}`, f.alice.credential.token);
        expect(delSpace.status).toBe(200);
        expect(
            await f.store.db.read(tx => f.store.resourceAccess.listSharesForResource(tx, 'mcp', space1Mcp.id))
        ).toEqual([]);
        expect(
            await f.store.db.read(tx =>
                tx.all('SELECT * FROM user_mcp_preferences WHERE "serverId"=$1', [space1Mcp.id])
            )
        ).toEqual([]);
        const afterDelete = await f.call<{ servers: BackendMcpServer[] }>(
            'GET',
            `/v1/organizations/${f.orgA.id}/mcp`,
            f.alice.credential.token
        );
        expect(afterDelete.json.servers.map(s => s.id)).toEqual([orgWide.id, space2Mcp.id]);

        // 2. Move spaceA2 from orgA to orgB -> space2Mcp + its access policy removed (never leaks across orgs)
        const moveSpace = await f.call('PATCH', `/v1/spaces/${f.spaceA2.id}`, f.alice.credential.token, {
            body: { teamId: f.orgB.id },
        });
        expect(moveSpace.status).toBe(200);
        expect(
            await f.store.db.read(tx => f.store.resourceAccess.listSharesForResource(tx, 'mcp', space2Mcp.id))
        ).toEqual([]);
        const orgAList = await f.call<{ servers: BackendMcpServer[] }>(
            'GET',
            `/v1/organizations/${f.orgA.id}/mcp`,
            f.alice.credential.token
        );
        expect(orgAList.json.servers.map(s => s.id)).toEqual([orgWide.id]);
        const orgBList = await f.call<{ servers: BackendMcpServer[] }>(
            'GET',
            `/v1/organizations/${f.orgB.id}/mcp`,
            f.alice.credential.token
        );
        expect(orgBList.json.servers).toEqual([]);
    });
});
