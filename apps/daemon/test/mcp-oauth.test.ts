import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { type Config, DEFAULT_TIMINGS } from '../src/config';
import { openDatabase } from '../src/db/connection';
import { upsertProject } from '../src/db/projects';
import { Discovery } from '../src/engine/acp/discovery';
import { AgentRegistry } from '../src/engine/acp/registry';
import { McpAuthStore } from '../src/mcp/authStore';
import { McpOAuthManager } from '../src/mcp/oauth';
import { McpProxy } from '../src/mcp/proxy';
import { McpService } from '../src/mcp/service';
import { McpSettings } from '../src/mcp/settings';
import { Store } from '../src/store';

import type { McpServerConfig, Project } from '@clowdy/protocol';

const roots: string[] = [];

function tempDir(label = 'clowdy-mcp-oauth-test'): string {
    const dir = mkdtempSync(join(tmpdir(), `${label}-`));
    roots.push(dir);
    return dir;
}

function testConfig(configDir: string): Config {
    const root = tempDir();
    return {
        dataDir: join(root, 'data'),
        configDir,
        projectsDir: join(root, 'projects'),
        personalDir: join(root, 'personal'),
        workspacesDir: join(root, 'workspaces'),
        port: 0,
        token: 'test-token',
        corsOrigins: [],
        engine: 'fake',
        maxRuns: 8,
        engineCaps: { claude: 6, codex: 4, fake: 1000 },
        defaultEngineCap: 4,
        maxProcesses: 24,
        maxThreadDepth: 3,
        maxActiveThreads: 30,
        maxThreads: 300,
        workflowMaxActiveRuns: 4,
        workflowMaxConcurrentAgents: 8,
        workflowMaxAgentCalls: 100,
        workflowRunTimeoutMs: 24 * 60 * 60_000,
        workflowCallTimeoutMs: 60 * 60_000,
        workflowMaxRecoveries: 3,
        timings: DEFAULT_TIMINGS,
        fakeSpeed: 0,
    };
}

afterAll(() => {
    for (const dir of roots.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

function project(id: string, folderPath: string): Project {
    return {
        id,
        name: `Space ${id}`,
        folders: [{ id: `fld_${id}`, path: folderPath }],
        taskPrefix: 'SPC',
        settings: {},
        createdAt: Date.now(),
        position: 1,
    };
}

function createMockOAuthWorld() {
    let activeToken = 'access-1';
    let refreshCount = 0;
    let registerCount = 0;
    let openProbeCount = 0;
    let failRefresh = false;
    const seenCustomHeaders: string[] = [];
    const seenQueryStrings: string[] = [];

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const parsed = new URL(url);

        if (
            parsed.origin === 'https://mcp.example.com' &&
            parsed.pathname === '/.well-known/oauth-protected-resource/mcp/oauth'
        ) {
            return Response.json({
                resource: 'https://mcp.example.com/mcp/oauth',
                authorization_servers: ['https://auth.example.com'],
                scopes_supported: ['profile', 'email'],
            });
        }

        if (
            parsed.origin === 'https://auth.example.com' &&
            parsed.pathname === '/.well-known/oauth-authorization-server'
        ) {
            return Response.json({
                issuer: 'https://auth.example.com',
                authorization_endpoint: 'https://auth.example.com/authorize',
                token_endpoint: 'https://auth.example.com/token',
                registration_endpoint: 'https://auth.example.com/register',
                response_types_supported: ['code'],
                grant_types_supported: ['authorization_code', 'refresh_token'],
                token_endpoint_auth_methods_supported: ['none'],
                code_challenge_methods_supported: ['S256'],
            });
        }

        if (parsed.origin === 'https://auth.example.com' && parsed.pathname === '/register') {
            registerCount += 1;
            const body = JSON.parse(String(init?.body ?? '{}')) as { redirect_uris?: string[] };
            return Response.json(
                {
                    client_id: `dyn-client-${registerCount}`,
                    redirect_uris: body.redirect_uris ?? [],
                    token_endpoint_auth_method: 'none',
                },
                { status: 201 }
            );
        }

        if (parsed.origin === 'https://auth.example.com' && parsed.pathname === '/token') {
            const rawBody = String(init?.body ?? '');
            const params = new URLSearchParams(rawBody);
            const grantType = params.get('grant_type');
            if (grantType === 'authorization_code') {
                expect(params.get('code')).toBe('auth-code-123');
                expect(params.get('code_verifier')).toBeTruthy();
                return Response.json({
                    access_token: activeToken,
                    refresh_token: 'refresh-1',
                    token_type: 'Bearer',
                    expires_in: 3600,
                    scope: 'profile email',
                });
            }
            if (grantType === 'refresh_token') {
                refreshCount += 1;
                if (failRefresh) {
                    return Response.json({ error: 'invalid_grant' }, { status: 400 });
                }
                activeToken = `access-refreshed-${refreshCount}`;
                return Response.json({
                    access_token: activeToken,
                    refresh_token: 'refresh-2',
                    token_type: 'Bearer',
                    expires_in: 3600,
                });
            }
            return Response.json({ error: 'unsupported_grant_type' }, { status: 400 });
        }

        if (parsed.origin === 'https://mcp.example.com' && parsed.pathname === '/mcp/oauth') {
            if (parsed.search) seenQueryStrings.push(parsed.search);
            const headers = new Headers(init?.headers);
            const auth = headers.get('authorization');
            const custom = headers.get('x-custom-trace');
            if (custom) seenCustomHeaders.push(custom);

            if (auth !== `Bearer ${activeToken}`) {
                return Response.json(
                    { jsonrpc: '2.0', error: { code: -32001, message: 'Authentication required' }, id: null },
                    {
                        status: 401,
                        headers: {
                            'www-authenticate':
                                'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp/oauth"',
                        },
                    }
                );
            }
            return Response.json({ jsonrpc: '2.0', id: 1, result: { ok: true, token: activeToken } });
        }

        if (parsed.origin === 'https://open.example.com' && parsed.pathname === '/mcp') {
            openProbeCount += 1;
            return Response.json({ jsonrpc: '2.0', id: 1, result: { open: true } });
        }

        if (
            parsed.origin === 'https://open.example.com' &&
            parsed.pathname === '/.well-known/oauth-protected-resource/mcp'
        ) {
            return new Response('Not found', { status: 404 });
        }

        return new Response('Not found', { status: 404 });
    }) as typeof fetch;

    return {
        mockFetch,
        expireCurrentTokenOnServer: () => {
            activeToken = 'server-rotated-secret-requiring-refresh';
        },
        setFailRefresh: (value: boolean) => {
            failRefresh = value;
        },
        stats: () => ({ registerCount, refreshCount, openProbeCount, seenCustomHeaders, seenQueryStrings }),
    };
}

describe('MCP OAuth, probing, proxy, and legacy SSE removal', () => {
    test('ignores legacy sse entries in .mcp.json with a warning instead of loading them as stdio', () => {
        const dir = tempDir();
        writeFileSync(
            join(dir, '.mcp.json'),
            JSON.stringify({
                mcpServers: {
                    legacy: { type: 'sse', url: 'https://mcp.example.com/sse' },
                    modern: { type: 'http', url: 'https://mcp.example.com/mcp' },
                },
            })
        );

        const settings = new McpSettings(dir);
        const listed = settings.list();
        expect(listed.servers.map(s => [s.name, s.transport])).toEqual([['modern', 'http']]);
        expect(listed.warnings).toEqual([expect.stringContaining('legacy "sse" transport')]);
    });

    test('probes 401 OAuth servers, completes PKCE + DCR exchange into SecretBox, proxies with auto-refresh, and cleans up on sign-out or URL change', async () => {
        const configDir = tempDir();
        const config = testConfig(configDir);
        mkdirSync(config.dataDir, { recursive: true });
        const store = new Store(openDatabase(join(config.dataDir, 'clowdy.db')));
        const spaceDir = tempDir();
        const prj = project('prj_oauth', spaceDir);
        upsertProject(store.db, prj);

        const world = createMockOAuthWorld();
        const registry = new AgentRegistry({
            discovery: new Discovery({ env: {}, loginPath: async () => undefined }),
            dataDir: config.dataDir,
            configDir,
        });
        const service = new McpService(
            store,
            config,
            registry,
            { HOME: tempDir() },
            {
                fetchFn: world.mockFetch,
                autoProbe: false,
            }
        );

        try {
            const oauthServer = service.upsert(undefined, {
                name: 'Context7',
                transport: 'http',
                url: 'https://mcp.example.com/mcp/oauth',
                headers: { 'X-Custom-Trace': 'trace-1' },
            });
            const openServer = service.upsert(undefined, {
                name: 'OpenMcp',
                transport: 'http',
                url: 'https://open.example.com/mcp',
            });
            const staticAuthServer = service.upsert(undefined, {
                name: 'StaticAuth',
                transport: 'http',
                url: 'https://mcp.example.com/mcp/oauth',
                headers: { Authorization: 'Bearer static-secret' },
            });

            // Probing detects OAuth challenge vs open server, and skips static Authorization headers.
            expect(await service.probe({ id: oauthServer.id })).toEqual({
                auth: { status: 'unauthorized', detail: 'Sign in required', checkedAt: expect.any(Number) },
            });
            expect(await service.probe({ id: openServer.id })).toEqual({
                auth: { status: 'none', checkedAt: expect.any(Number) },
            });
            expect(await service.probe({ id: staticAuthServer.id })).toEqual({
                auth: { status: 'none' },
            });
            await expect(
                service.startOAuth({ id: staticAuthServer.id, redirectUri: 'http://127.0.0.1:41234/callback' })
            ).rejects.toThrow('static Authorization header');

            // Before sign-in, serversForProject does not rewrite the URL.
            expect(service.serversForProject(prj).find(s => s.id === oauthServer.id)?.url).toBe(
                'https://mcp.example.com/mcp/oauth'
            );

            // Start & finish OAuth flow with loopback redirect.
            const started = await service.startOAuth({
                id: oauthServer.id,
                redirectUri: 'http://127.0.0.1:41234/callback',
            });
            const authUrl = new URL(started.authorizeUrl);
            expect(authUrl.origin + authUrl.pathname).toBe('https://auth.example.com/authorize');
            expect(authUrl.searchParams.get('client_id')).toBe('dyn-client-1');
            expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
            expect(authUrl.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:41234/callback');
            expect(authUrl.searchParams.get('state')).toBe(started.state);

            const finished = await service.finishOAuth({
                state: started.state,
                code: 'auth-code-123',
            });
            expect(finished.auth.status).toBe('authorized');

            // Secrets must be sealed in mcp-auth.json, never written into .mcp.json.
            const mcpJsonText = readFileSync(join(configDir, '.mcp.json'), 'utf8');
            expect(mcpJsonText).not.toContain('access-1');
            expect(mcpJsonText).not.toContain('refresh-1');
            const authJsonText = readFileSync(join(configDir, 'mcp-auth.json'), 'utf8');
            expect(authJsonText).toContain('enc:v1:');
            expect(authJsonText).not.toContain('access-1');
            expect(authJsonText).not.toContain('refresh-1');

            // Catalog reports authorized state.
            const catalogAfterAuth = await service.catalog();
            expect(catalogAfterAuth.servers.find(s => s.id === oauthServer.id)?.auth?.status).toBe('authorized');

            // serversForProject rewrites authorized OAuth server through the daemon's local proxy.
            const proxied = service.serversForProject(prj).find(s => s.id === oauthServer.id)!;
            expect(proxied.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\//);
            expect(proxied.headers).toBeUndefined();

            // Wrong proxy secret returns 404.
            const badProxyUrl = proxied.url!.replace(/\/mcp\/[^/]+\//, '/mcp/wrong-secret/');
            expect((await fetch(badProxyUrl, { method: 'POST', body: '{}' })).status).toBe(404);

            // Real proxy request attaches Bearer token and custom headers.
            const customHeadersBeforeCall = world.stats().seenCustomHeaders.length;
            const firstCall = await fetch(proxied.url!, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
            });
            expect(firstCall.status).toBe(200);
            expect(await firstCall.json()).toEqual({ jsonrpc: '2.0', id: 1, result: { ok: true, token: 'access-1' } });
            expect(world.stats().seenCustomHeaders.slice(customHeadersBeforeCall)).toEqual(['trace-1']);

            // When upstream returns 401 mid-session, proxy refreshes token once and retries automatically.
            world.expireCurrentTokenOnServer();
            const refreshedCall = await fetch(proxied.url!, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
            });
            expect(refreshedCall.status).toBe(200);
            expect(await refreshedCall.json()).toEqual({
                jsonrpc: '2.0',
                id: 1,
                result: { ok: true, token: 'access-refreshed-1' },
            });
            expect(world.stats().refreshCount).toBe(1);

            // When refresh fails with invalid_grant, proxy returns 401 and marks server unauthorized.
            world.expireCurrentTokenOnServer();
            world.setFailRefresh(true);
            const failedCall = await fetch(proxied.url!, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
            });
            expect(failedCall.status).toBe(401);
            expect((await service.catalog()).servers.find(s => s.id === oauthServer.id)?.auth?.status).toBe(
                'unauthorized'
            );
            world.setFailRefresh(false);

            // Sign out clears tokens and reverts serversForProject back to direct URL.
            expect(await service.signOutOAuth({ id: oauthServer.id })).toEqual({
                auth: { status: 'unauthorized', detail: 'Sign in required', checkedAt: expect.any(Number) },
            });
            expect(service.serversForProject(prj).find(s => s.id === oauthServer.id)?.url).toBe(
                'https://mcp.example.com/mcp/oauth'
            );

            // Re-authenticating with a different loopback port re-registers DCR client when redirect_uri changed.
            const started2 = await service.startOAuth({
                id: oauthServer.id,
                redirectUri: 'http://127.0.0.1:49999/callback',
            });
            expect(new URL(started2.authorizeUrl).searchParams.get('client_id')).toBe('dyn-client-2');
            await service.finishOAuth({ state: started2.state, code: 'auth-code-123' });

            // Changing the server URL invalidates saved OAuth credentials.
            service.upsert(undefined, {
                id: oauthServer.id,
                name: 'Context7',
                transport: 'http',
                url: 'https://open.example.com/mcp',
            });
            expect((await service.catalog()).servers.find(s => s.id === oauthServer.id)?.auth).toBeUndefined();
        } finally {
            service.stop();
            store.db.close();
        }
    });

    test('auto-probes open servers once without looping, merges proxy query params, refreshes on probe 401, and cleans up renamed auth entries', async () => {
        const configDir = tempDir();
        const config = testConfig(configDir);
        mkdirSync(config.dataDir, { recursive: true });
        const store = new Store(openDatabase(join(config.dataDir, 'clowdy.db')));
        const spaceDir = tempDir();
        const prj = project('prj_auto', spaceDir);
        upsertProject(store.db, prj);

        const world = createMockOAuthWorld();
        const registry = new AgentRegistry({
            discovery: new Discovery({ env: {}, loginPath: async () => undefined }),
            dataDir: config.dataDir,
            configDir,
        });
        const service = new McpService(
            store,
            config,
            registry,
            { HOME: tempDir() },
            {
                fetchFn: world.mockFetch,
                autoProbe: true,
            }
        );

        try {
            const openServer = service.upsert(undefined, {
                name: 'OpenAuto',
                transport: 'http',
                url: 'https://open.example.com/mcp',
            });

            // Wait for the background autoProbe launched by upsert to settle.
            const deadline = Date.now() + 2000;
            while (Date.now() < deadline) {
                const status = (await service.catalog()).servers.find(s => s.id === openServer.id)?.auth?.status;
                if (status === 'none') break;
                await new Promise(resolve => setTimeout(resolve, 10));
            }
            expect((await service.catalog()).servers.find(s => s.id === openServer.id)?.auth?.status).toBe('none');
            const probesAfterFirstSettle = world.stats().openProbeCount;
            expect(probesAfterFirstSettle).toBe(1);

            // Subsequent catalog() calls must not re-probe a settled open server.
            await service.catalog();
            await service.catalog();
            await new Promise(resolve => setTimeout(resolve, 25));
            expect(world.stats().openProbeCount).toBe(1);

            // OAuth server with query params in its URL merges client query params via proxy and refreshes on probe 401.
            const queryOAuth = service.upsert(undefined, {
                name: 'QueryOAuth',
                transport: 'http',
                url: 'https://mcp.example.com/mcp/oauth?tenant=acme',
            });
            const started = await service.startOAuth({
                id: queryOAuth.id,
                redirectUri: 'http://127.0.0.1:41235/callback',
            });
            await service.finishOAuth({ state: started.state, code: 'auth-code-123' });

            const proxied = service.serversForProject(prj).find(s => s.id === queryOAuth.id)!;
            const queryCall = await fetch(`${proxied.url!}?sessionId=42`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
            });
            expect(queryCall.status).toBe(200);
            expect(world.stats().seenQueryStrings.at(-1)).toBe('?tenant=acme&sessionId=42');

            // Probe refreshes an invalidated token before giving up.
            world.expireCurrentTokenOnServer();
            expect(await service.probe({ id: queryOAuth.id })).toEqual({
                auth: { status: 'authorized', checkedAt: expect.any(Number) },
            });
            expect(world.stats().refreshCount).toBe(1);

            // Renaming a server removes the old server ID from mcp-auth.json.
            const renamed = service.upsert(undefined, {
                id: queryOAuth.id,
                name: 'QueryOAuthRenamed',
                transport: 'http',
                url: 'https://mcp.example.com/mcp/oauth?tenant=acme',
            });
            expect(renamed.id).not.toBe(queryOAuth.id);
            const authJson = JSON.parse(readFileSync(join(configDir, 'mcp-auth.json'), 'utf8')) as {
                servers: Record<string, unknown>;
            };
            expect(authJson.servers[queryOAuth.id]).toBeUndefined();
            expect(authJson.servers[openServer.id]).toBeDefined();
        } finally {
            service.stop();
            store.db.close();
        }
    });
});

describe('shared-device MCP OAuth isolation', () => {
    const server: McpServerConfig = {
        id: 'mcp_org_shared',
        name: 'Shared',
        transport: 'http',
        enabled: true,
        url: 'https://mcp.example.com/mcp/oauth',
    };

    test('persists separate actor tokens while retaining plain owner keys and sealed secrets', () => {
        const directory = tempDir();
        const store = new McpAuthStore(directory);
        store.setEntry(server.id, server.url!, {
            status: 'authorized',
            tokens: { accessToken: 'owner-token', tokenType: 'Bearer' },
        });
        store.setEntry(
            server.id,
            server.url!,
            {
                status: 'authorized',
                tokens: { accessToken: 'alice-token', tokenType: 'Bearer' },
            },
            'backend:alice'
        );
        store.setEntry(
            server.id,
            server.url!,
            {
                status: 'authorized',
                tokens: { accessToken: 'bob-token', tokenType: 'Bearer' },
            },
            'backend:bob'
        );

        const reopened = new McpAuthStore(directory);
        expect(reopened.get(server.id, server.url!)?.tokens?.accessToken).toBe('owner-token');
        expect(reopened.get(server.id, server.url!, 'backend:alice')?.tokens?.accessToken).toBe('alice-token');
        expect(reopened.get(server.id, server.url!, 'backend:bob')?.tokens?.accessToken).toBe('bob-token');
        expect(reopened.get(server.id, server.url!, 'other:alice')).toBeUndefined();
        expect(reopened.get(server.id, 'https://other.example.com', 'backend:alice')).toBeUndefined();

        const raw = readFileSync(store.file, 'utf8');
        const persisted = JSON.parse(raw) as { servers: Record<string, unknown> };
        expect(persisted.servers[server.id]).toBeDefined();
        expect(
            Object.keys(persisted.servers).filter(key => /^user:[a-f0-9]{24}:mcp_org_shared$/.test(key))
        ).toHaveLength(2);
        expect(raw).not.toContain('alice-token');
        expect(raw).not.toContain('bob-token');
        expect(raw).not.toContain('backend:alice');

        reopened.delete(server.id, 'backend:alice');
        expect(reopened.authState(server.id, server.url!, 'backend:alice')).toBeUndefined();
        expect(reopened.hasAuthorizedTokens(server.id, server.url!, 'backend:bob')).toBe(true);
        expect(reopened.hasAuthorizedTokens(server.id, server.url!)).toBe(true);
    });

    test('rejects another actor finishing or cancelling a pending flow without consuming its state', async () => {
        const store = new McpAuthStore(tempDir());
        const world = createMockOAuthWorld();
        const oauth = new McpOAuthManager(store, world.mockFetch);
        const started = await oauth.startOAuth({
            server,
            projectId: 'shared-project',
            redirectUri: 'http://127.0.0.1:41234/callback',
            authOwnerKey: 'backend:alice',
        });

        await expect(
            oauth.finishOAuth({ state: started.state, code: 'auth-code-123' }, 'backend:bob')
        ).rejects.toMatchObject({ code: 'invalid' });
        await expect(
            oauth.finishOAuth({ state: started.state, error: 'access_denied' }, 'backend:bob')
        ).rejects.toMatchObject({ code: 'invalid' });
        expect(await oauth.finishOAuth({ state: started.state, code: 'auth-code-123' }, 'backend:alice')).toMatchObject(
            { status: 'authorized' }
        );
        expect(await oauth.getAccessToken(server.id, server.url!, 'backend:alice')).toBe('access-1');
        expect(await oauth.getAccessToken(server.id, server.url!, 'backend:bob')).toBeUndefined();
        expect(await oauth.getAccessToken(server.id, server.url!)).toBeUndefined();
        expect(oauth.authStateFor(server, 'backend:bob')).toBeUndefined();
        oauth.signOut(server, 'shared-project', 'backend:bob');
        expect(oauth.hasAuthorizedTokens(server, 'backend:alice')).toBe(true);
    });

    test('uses separate proxy routes and refresh flights for each actor on the same server', async () => {
        const store = new McpAuthStore(tempDir());
        const world = createMockOAuthWorld();
        const actorFetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(
                typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
            );
            if (url.hostname === 'auth.example.com' && url.pathname === '/token') {
                const params = new URLSearchParams(String(init?.body));
                return Response.json({
                    access_token: `fresh-${params.get('refresh_token')}`,
                    token_type: 'Bearer',
                    expires_in: 3600,
                });
            }
            if (url.hostname === 'mcp.example.com' && url.pathname === '/mcp/oauth') {
                return Response.json({ authorization: new Headers(init?.headers).get('authorization') });
            }
            return world.mockFetch(input, init);
        }) as typeof fetch;
        store.setEntry(
            server.id,
            server.url!,
            {
                status: 'authorized',
                authorizationServerUrl: 'https://auth.example.com',
                client: { clientId: 'alice-client', tokenEndpointAuthMethod: 'none' },
                tokens: { accessToken: 'old-alice', refreshToken: 'alice', tokenType: 'Bearer', expiresAt: 0 },
            },
            'backend:alice'
        );
        store.setEntry(
            server.id,
            server.url!,
            {
                status: 'authorized',
                authorizationServerUrl: 'https://auth.example.com',
                client: { clientId: 'bob-client', tokenEndpointAuthMethod: 'none' },
                tokens: { accessToken: 'old-bob', refreshToken: 'bob', tokenType: 'Bearer', expiresAt: 0 },
            },
            'backend:bob'
        );
        const oauth = new McpOAuthManager(store, actorFetch);
        const proxy = new McpProxy(oauth, actorFetch);
        try {
            const alice = proxy.proxyServer(server, 'backend:alice');
            const bob = proxy.proxyServer(server, 'backend:bob');
            expect(alice.url).not.toBe(bob.url);
            expect(proxy.proxyServer(server, 'backend:alice').url).toBe(alice.url);
            const guessedAliceRoute = createHash('sha256')
                .update(JSON.stringify(['backend:alice', server.id, server.url, []]))
                .digest('base64url')
                .slice(0, 22);
            const forgedAliceUrl = new URL(bob.url!);
            forgedAliceUrl.pathname = forgedAliceUrl.pathname.replace(/[^/]+$/, guessedAliceRoute);
            expect((await fetch(forgedAliceUrl)).status).toBe(404);
            const [aliceResponse, bobResponse] = await Promise.all([fetch(alice.url!), fetch(bob.url!)]);
            expect(await aliceResponse.json()).toEqual({ authorization: 'Bearer fresh-alice' });
            expect(await bobResponse.json()).toEqual({ authorization: 'Bearer fresh-bob' });
            oauth.signOut(server, 'shared-project', 'backend:alice');
            expect((await fetch(alice.url!)).status).toBe(401);
            expect(await (await fetch(bob.url!)).json()).toEqual({ authorization: 'Bearer fresh-bob' });
            expect(store.hasAuthorizedTokens(server.id, server.url!, 'backend:bob')).toBe(true);
        } finally {
            proxy.stop();
        }
    });
});
