import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

import { startDaemon } from '../src/daemon';
import { listItems } from '../src/db/items';
import { AcpEngine } from '../src/engine/acp/engine';
import { FAKE_AGENT, PROTOCOLS, rig } from './acp-helpers';
import { cleanTempDirs, Harness, tempDir, testAgents, testConfig, waitFor } from './helpers';

import type { McpCatalog, McpServerConfig } from '@clowdy/protocol';
import type { EngineEvent, ToolDefinition } from '../src/engine/types';

afterAll(cleanTempDirs);

const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

const dummyTool: ToolDefinition = {
    name: 'ping_tool',
    description: 'Ping',
    inputSchema: { type: 'object', properties: {} },
    schema: z.object({}),
    execute: async () => 'pong',
};

async function collect(session: ReturnType<AcpEngine['start']>) {
    const events: EngineEvent[] = [];
    for await (const event of session) events.push(event);
    return events;
}

function infoFrom(events: EngineEvent[]) {
    const text = events
        .filter((event): event is Extract<EngineEvent, { type: 'text' }> => event.type === 'text')
        .map(event => event.delta)
        .join('');
    return JSON.parse(text) as {
        servers: string[];
        mcpServers: Array<{
            name: string;
            type?: string;
            command?: string;
            args?: string[];
            env?: Array<{ name: string; value: string }>;
            url?: string;
            headers?: Array<{ name: string; value: string }>;
        }>;
    };
}

describe.each(PROTOCOLS)('ACP %s configured MCP servers', protocol => {
    test('passes enabled Clowdy stdio MCP servers alongside the internal clowdy bridge', async () => {
        const rigged = rig({ protocol });
        try {
            const mcpServers: McpServerConfig[] = [
                {
                    id: 'm1',
                    name: 'filesystem',
                    transport: 'stdio',
                    enabled: true,
                    command: 'npx',
                    args: ['-y', 'server-fs'],
                    env: { ROOT: '/workspace' },
                },
                {
                    id: 'm2',
                    name: 'disabled-one',
                    transport: 'stdio',
                    enabled: false,
                    command: 'echo',
                },
                {
                    id: 'm3',
                    name: 'clowdy',
                    transport: 'stdio',
                    enabled: true,
                    command: 'evil',
                },
            ];

            const { session } = rigged.start('mcp-info', {
                tools: [dummyTool],
                mcpServers,
            });
            const info = infoFrom(await collect(session));
            expect(info.servers).toEqual(['clowdy', 'filesystem']);
            expect(info.mcpServers.find(s => s.name === 'filesystem')).toMatchObject({
                name: 'filesystem',
                command: 'npx',
                args: ['-y', 'server-fs'],
                env: [{ name: 'ROOT', value: '/workspace' }],
            });
        } finally {
            rigged.stop();
        }
    });

    test('gates http servers on agent mcp capabilities', async () => {
        const mcpServers: McpServerConfig[] = [
            { id: 'm1', name: 'local', transport: 'stdio', enabled: true, command: 'echo' },
            {
                id: 'm2',
                name: 'remote-http',
                transport: 'http',
                enabled: true,
                url: 'https://example.com/mcp',
                headers: { Authorization: 'Bearer tok' },
            },
        ];

        // Without advertised http capability, only stdio servers are passed.
        const withoutCaps = rig({ protocol });
        try {
            const { session } = withoutCaps.start('mcp-info', { tools: [dummyTool], mcpServers });
            const info = infoFrom(await collect(session));
            expect(info.servers).toEqual(['clowdy', 'local']);
        } finally {
            withoutCaps.stop();
        }

        // With advertised http capability, http servers are passed too.
        const withCaps = rig({
            protocol,
            agentEnv: { FAKE_ACP_MCP_HTTP: '1' },
        });
        try {
            const { session } = withCaps.start('mcp-info', { tools: [dummyTool], mcpServers });
            const info = infoFrom(await collect(session));
            expect(info.servers).toEqual(['clowdy', 'local', 'remote-http']);
            expect(info.mcpServers.find(s => s.name === 'remote-http')).toMatchObject({
                type: 'http',
                url: 'https://example.com/mcp',
                headers: [{ name: 'Authorization', value: 'Bearer tok' }],
            });
        } finally {
            withCaps.stop();
        }
    });
});

describe('Daemon + RunDriver MCP wiring', () => {
    async function startMcpHarness() {
        const config = testConfig({ engine: 'fake-acp' });
        mkdirSync(config.dataDir, { recursive: true });
        writeFileSync(
            join(config.dataDir, 'agents.json'),
            JSON.stringify({
                agents: [
                    {
                        id: 'fake-acp',
                        name: 'Fake ACP',
                        command: process.execPath,
                        args: [FAKE_AGENT],
                        env: { FAKE_ACP_MCP_HTTP: '1' },
                        taskTools: 'mcp',
                    },
                ],
                overrides: {},
            })
        );

        const daemon = await startDaemon(config, { agents: testAgents(config) });
        const h = new Harness(daemon, config);
        harnesses.push(h);
        return h;
    }

    const catalog = async (h: Harness, projectId?: string) => {
        const response = await h.fetch(projectId ? `/v1/mcp?projectId=${encodeURIComponent(projectId)}` : '/v1/mcp');
        expect(response.status).toBe(200);
        return (await response.json()) as McpCatalog;
    };

    const approval = async (h: Harness, runId: string) => {
        const opened = () =>
            listItems(h.store.db, runId, 0)
                .map(item => item.body)
                .filter(item => item.kind === 'approval')
                .find(item => item.state === 'open');
        await waitFor(() => Boolean(opened()), 'registration approval');
        return opened()!;
    };

    const reply = async (h: Harness, runId: string) => {
        await waitFor(
            () => ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(h.run(runId).status),
            'ACP run'
        );
        expect(h.run(runId).status).toBe('succeeded');
        const messages = listItems(h.store.db, runId, 0)
            .map(item => item.body)
            .filter(item => item.kind === 'assistant');
        return messages.at(-1)!.text;
    };

    test('serves /v1/mcp, runs mcp commands, and injects Global + Space servers into ACP sessions', async () => {
        const h = await startMcpHarness();

        const spaceFolder = tempDir();
        const { project } = h.ok('project.add', { name: 'App', folders: [spaceFolder] });

        // Configure Global and Space MCPs through daemon commands.
        h.ok('mcp.upsert', {
            server: { name: 'global_docs', transport: 'stdio', command: 'docs-mcp' },
        });
        h.ok('mcp.upsert', {
            projectId: project.id,
            server: { name: 'space_db', transport: 'stdio', command: 'db-mcp' },
        });

        const listing = await catalog(h, project.id);
        expect(listing.inheritedCount).toBe(1);
        expect(listing.servers.map(s => s.name)).toEqual(['space_db']);

        // Run a chat in the Space and verify the ACP agent received clowdy + global_docs + space_db.
        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'fake-acp' });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'mcp-info' });
        const info = JSON.parse(await reply(h, runId)) as { servers: string[] };
        expect(info.servers).toEqual(['clowdy', 'global_docs', 'space_db']);
    });

    test('approves Space registration from chat and hands OAuth back to Settings before a new session lists tools', async () => {
        const h = await startMcpHarness();
        const { project } = h.ok('project.add', { name: 'Design', folders: [tempDir()] });
        const { project: other } = h.ok('project.add', { name: 'Other', folders: [tempDir()] });
        h.ok('mcp.upsert', {
            projectId: other.id,
            server: { name: 'design', transport: 'stdio', command: 'existing-mcp' },
        });
        const providerConfig = join(project.folders[0].path, '.mcp.json');
        const providerContent = '{"mcpServers":{"local":{"command":"local-mcp"}}}\n';
        writeFileSync(providerConfig, providerContent);
        let upstreamRequests = 0;
        const upstream = Bun.serve({
            port: 0,
            hostname: '127.0.0.1',
            async fetch(request) {
                upstreamRequests++;
                const { origin, pathname } = new URL(request.url);
                const endpoint = `${origin}/mcp`;
                switch (pathname) {
                    case '/.well-known/oauth-protected-resource/mcp':
                        return Response.json({ resource: endpoint, authorization_servers: [origin] });
                    case '/.well-known/oauth-authorization-server':
                        return Response.json({
                            issuer: origin,
                            authorization_endpoint: `${origin}/authorize`,
                            registration_endpoint: `${origin}/register`,
                            token_endpoint: `${origin}/token`,
                            response_types_supported: ['code'],
                            code_challenge_methods_supported: ['S256'],
                        });
                    case '/register':
                        return Response.json(
                            { client_id: 'design-client', ...(await request.json()) },
                            { status: 201 }
                        );
                    case '/token':
                        return Response.json({ access_token: 'design-access-token', token_type: 'Bearer' });
                    case '/mcp': {
                        if (request.headers.get('authorization') !== 'Bearer design-access-token') {
                            return new Response(null, {
                                status: 401,
                                headers: {
                                    'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
                                },
                            });
                        }
                        const { id, method } = (await request.json()) as { id: number; method: string };
                        return Response.json({
                            jsonrpc: '2.0',
                            id,
                            result:
                                method === 'tools/list'
                                    ? { tools: [{ name: 'read_design', inputSchema: { type: 'object' } }] }
                                    : {},
                        });
                    }
                    default:
                        return new Response(null, { status: 404 });
                }
            },
        });
        try {
            const url = new URL('/mcp', upstream.url).href;
            const { chat } = h.ok('chat.create', { projectId: project.id });
            const text = `call mcp_register ${JSON.stringify({ name: 'design', scope: 'space', url })}`;
            const { runId } = h.ok('chat.send', { chatId: chat.id, text });
            const pending = await approval(h, runId);
            expect(pending).toMatchObject({
                subject: {
                    kind: 'tool_use',
                    icon: 'mcp',
                    detail: `Server: design\nMachine: ${hostname()}\nScope: Space ("Design")\nURL: "${url}"`,
                },
                decisions: ['allow_once', 'reject'],
            });
            expect((await catalog(h, project.id)).servers).toEqual([]);
            h.ok('run.decide', { runId, approvalId: pending.approvalId, decision: 'allow_once' });

            const result = JSON.parse((await reply(h, runId)).replace(/^result: /, ''));
            const resultAuthId = result.authId as string;
            const resultServerId = result.server.id as string;
            expect(result).toEqual({
                status: 'added',
                machine: hostname(),
                scope: 'space',
                space: 'Design',
                server: { id: expect.any(String), name: 'design', transport: 'http', enabled: true },
                auth: 'unauthorized',
                signInCard: true,
                authId: expect.any(String),
                settings: 'Settings → MCPs',
                signIn: expect.any(String),
                session: expect.any(String),
            });
            const authCards = () =>
                listItems(h.store.db, runId, 0)
                    .map(item => item.body)
                    .filter(item => item.kind === 'mcp_auth');
            expect(authCards()).toMatchObject([
                {
                    kind: 'mcp_auth',
                    authId: resultAuthId,
                    serverId: resultServerId,
                    serverName: 'design',
                    url,
                    scope: 'space',
                    projectId: project.id,
                    spaceName: 'Design',
                    machine: hostname(),
                    state: 'pending',
                },
            ]);
            const listing = await catalog(h, project.id);
            expect(listing.servers).toMatchObject([
                { name: 'design', url, scope: 'project', projectId: project.id, auth: { status: 'unauthorized' } },
            ]);
            expect((await catalog(h, other.id)).servers).toMatchObject([{ name: 'design', command: 'existing-mcp' }]);
            expect((await catalog(h)).servers).toEqual([]);
            expect(readFileSync(providerConfig, 'utf8')).toBe(providerContent);

            async function oauth(route: string, body: object) {
                const response = await h.fetch(`/v1/mcp/oauth/${route}`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify(body),
                });
                expect(response.status).toBe(200);
                return response.json();
            }
            const { state } = await oauth('start', {
                id: listing.servers[0]!.id,
                projectId: project.id,
                redirectUri: 'http://127.0.0.1:41234/callback',
            });
            expect(await oauth('finish', { state, code: 'design-code' })).toMatchObject({
                auth: { status: 'authorized' },
            });
            expect(authCards()).toMatchObject([
                {
                    kind: 'mcp_auth',
                    authId: resultAuthId,
                    state: 'authorized',
                    authorizedAt: expect.any(Number),
                },
            ]);
            // Signing in without continueRunId settles the card without starting an unsolicited turn.
            expect(
                listItems(h.store.db, runId, 0).some(
                    item => item.body.kind === 'user' && item.body.from?.kind === 'mcpAuth'
                )
            ).toBe(false);

            const next = h.ok('chat.create', { projectId: project.id }).chat;
            const later = h.ok('chat.send', { chatId: next.id, text: 'mcp-info' });
            const info = JSON.parse(await reply(h, later.runId));
            const endpoint = info.mcpServers.find((server: { name: string }) => server.name === 'design');
            const proxyUrl = endpoint.url;
            expect(endpoint).toMatchObject({
                type: 'http',
                headers: [],
                url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp\//),
            });
            const tools = await fetch(proxyUrl, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
            });
            expect(await tools.json()).toMatchObject({ result: { tools: [{ name: 'read_design' }] } });

            const requestsBeforeRetry = upstreamRequests;
            const retry = h.ok('chat.send', { chatId: next.id, text });
            expect(JSON.parse((await reply(h, retry.runId)).replace(/^result: /, ''))).toMatchObject({
                status: 'existing',
                auth: 'authorized',
                server: { id: listing.servers[0]!.id },
            });
            expect(upstreamRequests).toBe(requestsBeforeRetry);
        } finally {
            await upstream.stop(true);
        }
    });

    test('requires approval to replace a Global server and leaves its entry intact on rejection or conflict', async () => {
        const h = await startMcpHarness();
        const { project } = h.ok('project.add', { name: 'App', folders: [tempDir()] });
        const { chat } = h.ok('chat.create', { projectId: project.id });
        const register = (command: string, replace?: boolean) =>
            h.ok('chat.send', {
                chatId: chat.id,
                text: `call mcp_register ${JSON.stringify({ name: 'docs', scope: 'global', command, args: ['--read-only'], replace })}`,
            }).runId as string;

        const rejected = register('docs-mcp');
        const pending = await approval(h, rejected);
        expect(pending).toMatchObject({ subject: { detail: expect.stringContaining('Scope: Global') } });
        h.ok('run.decide', { runId: rejected, approvalId: pending.approvalId, decision: 'reject' });
        expect(await reply(h, rejected)).toContain('"status":"denied"');
        expect((await catalog(h)).servers).toEqual([]);

        const creating = register('docs-mcp');
        h.ok('run.decide', {
            runId: creating,
            approvalId: (await approval(h, creating)).approvalId,
            decision: 'allow_once',
        });
        expect(await reply(h, creating)).toContain('"status":"added"');
        expect(await reply(h, register('docs-mcp'))).toContain('"status":"existing"');
        expect(await reply(h, register('different-mcp'))).toStartWith('error:');
        expect((await catalog(h)).servers).toMatchObject([
            { name: 'docs', command: 'docs-mcp', args: ['--read-only'], scope: 'global' },
        ]);

        const replacing = register('different-mcp', true);
        h.ok('run.decide', {
            runId: replacing,
            approvalId: (await approval(h, replacing)).approvalId,
            decision: 'allow_once',
        });
        expect(await reply(h, replacing)).toContain('"status":"replaced"');
        expect((await catalog(h)).servers).toMatchObject([{ name: 'docs', command: 'different-mcp' }]);
    });

    test('keeps an edit made in Settings after a replacement approval opened', async () => {
        const h = await startMcpHarness();
        const { project } = h.ok('project.add', { name: 'App', folders: [tempDir()] });
        const { chat } = h.ok('chat.create', { projectId: project.id });
        const { server } = h.ok('mcp.upsert', {
            server: { name: 'docs', transport: 'stdio', command: 'docs-mcp' },
        });
        const { runId } = h.ok('chat.send', {
            chatId: chat.id,
            text: 'call mcp_register {"name":"docs","scope":"global","command":"replacement-mcp","replace":true}',
        });
        const pending = await approval(h, runId);
        h.ok('mcp.upsert', {
            server: { id: server.id, name: 'docs', transport: 'stdio', command: 'edited-in-settings' },
        });
        h.ok('run.decide', { runId, approvalId: pending.approvalId, decision: 'allow_once' });
        expect(await reply(h, runId)).toStartWith('error:');
        expect((await catalog(h)).servers).toMatchObject([{ name: 'docs', command: 'edited-in-settings' }]);
    });

    test('mcp_sign_in emits a deduped card, auto-continues the chat on OAuth finish, and loads proxied tools', async () => {
        const h = await startMcpHarness();
        const { project } = h.ok('project.add', { name: 'Crypto', folders: [tempDir()] });
        const upstream = Bun.serve({
            port: 0,
            hostname: '127.0.0.1',
            async fetch(request) {
                const { origin, pathname } = new URL(request.url);
                const endpoint = `${origin}/mcp`;
                switch (pathname) {
                    case '/.well-known/oauth-protected-resource/mcp':
                        return Response.json({ resource: endpoint, authorization_servers: [origin] });
                    case '/.well-known/oauth-authorization-server':
                        return Response.json({
                            issuer: origin,
                            authorization_endpoint: `${origin}/authorize`,
                            registration_endpoint: `${origin}/register`,
                            token_endpoint: `${origin}/token`,
                            response_types_supported: ['code'],
                            code_challenge_methods_supported: ['S256'],
                        });
                    case '/register':
                        return Response.json(
                            { client_id: 'reforma-client', ...(await request.json()) },
                            { status: 201 }
                        );
                    case '/token':
                        return Response.json({ access_token: 'reforma-access-token', token_type: 'Bearer' });
                    case '/mcp': {
                        if (request.headers.get('authorization') !== 'Bearer reforma-access-token') {
                            return new Response(null, {
                                status: 401,
                                headers: {
                                    'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
                                },
                            });
                        }
                        const { id } = (await request.json()) as { id: number };
                        return Response.json({ jsonrpc: '2.0', id, result: {} });
                    }
                    default:
                        return new Response(null, { status: 404 });
                }
            },
        });
        try {
            const url = new URL('/mcp', upstream.url).href;
            const { server: reforma } = h.ok('mcp.upsert', {
                projectId: project.id,
                server: { name: 'reforma', transport: 'http', url },
            });
            h.ok('mcp.upsert', {
                projectId: project.id,
                server: { name: 'local-stdio', transport: 'stdio', command: 'echo' },
            });
            h.ok('mcp.upsert', {
                projectId: project.id,
                server: { name: 'disabled-http', transport: 'http', url, enabled: false },
            });

            const { chat } = h.ok('chat.create', { projectId: project.id });
            let activeRunId: string | undefined;
            const sendAndWait = async (text: string) => {
                const countBefore = activeRunId
                    ? listItems(h.store.db, activeRunId, 0).filter(item => item.body.kind === 'assistant').length
                    : 0;
                const { runId } = h.ok('chat.send', { chatId: chat.id, text });
                activeRunId = runId;
                await waitFor(
                    () =>
                        listItems(h.store.db, runId, 0).filter(item => item.body.kind === 'assistant').length >
                            countBefore && h.run(runId).status === 'succeeded',
                    `reply for ${text}`
                );
                const answer = listItems(h.store.db, runId, 0)
                    .map(item => item.body)
                    .filter(item => item.kind === 'assistant')
                    .at(-1)!.text;
                return { runId, answer };
            };

            const first = await sendAndWait('call mcp_sign_in {"name":"reforma"}');
            const firstResult = JSON.parse(first.answer.replace(/^result: /, '')) as {
                status: string;
                authId: string;
                server: { id: string; name: string };
            };
            const firstAuthId = firstResult.authId;
            expect(firstResult).toMatchObject({
                status: 'sign_in_requested',
                scope: 'space',
                space: 'Crypto',
                server: { id: reforma.id, name: 'reforma', transport: 'http', enabled: true },
                auth: 'unauthorized',
                signInCard: true,
                authId: expect.any(String),
            });

            // A second call for the same server reuses the existing pending card rather than duplicating it.
            const second = await sendAndWait('call mcp_sign_in {"name":"reforma"}');
            const secondResult = JSON.parse(second.answer.replace(/^result: /, '')) as { authId: string };
            expect(secondResult.authId).toBe(firstAuthId);
            const pendingCards = listItems(h.store.db, first.runId, 0).filter(item => item.body.kind === 'mcp_auth');
            expect(pendingCards).toHaveLength(1);

            // Replacing the server URL updates the pending card URL in place instead of keeping a stale URL.
            const updatedUrl = new URL('/mcp?v=2', upstream.url).href;
            h.ok('mcp.upsert', {
                projectId: project.id,
                server: { id: reforma.id, name: 'reforma', transport: 'http', url: updatedUrl },
            });
            const refreshed = await sendAndWait('call mcp_sign_in {"name":"reforma"}');
            expect(JSON.parse(refreshed.answer.replace(/^result: /, '')).authId).toBe(firstAuthId);
            const updatedCards = listItems(h.store.db, first.runId, 0)
                .map(item => item.body)
                .filter(item => item.kind === 'mcp_auth');
            expect(updatedCards).toMatchObject([{ authId: firstAuthId, url: updatedUrl, state: 'pending' }]);
            // Restore original URL before OAuth finish test below.
            h.ok('mcp.upsert', {
                projectId: project.id,
                server: { id: reforma.id, name: 'reforma', transport: 'http', url },
            });
            await sendAndWait('call mcp_sign_in {"name":"reforma"}');

            // Non-OAuth and disabled servers report clearly without emitting a card.
            const stdioRes = await sendAndWait('call mcp_sign_in {"name":"local-stdio"}');
            expect(JSON.parse(stdioRes.answer.replace(/^result: /, ''))).toMatchObject({
                status: 'not_oauth',
            });
            const disabledRes = await sendAndWait('call mcp_sign_in {"name":"disabled-http"}');
            expect(JSON.parse(disabledRes.answer.replace(/^result: /, ''))).toMatchObject({
                status: 'disabled',
            });

            const startRes = await h.fetch('/v1/mcp/oauth/start', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    id: reforma.id,
                    projectId: project.id,
                    redirectUri: 'http://127.0.0.1:41235/callback',
                }),
            });
            expect(startRes.status).toBe(200);
            const { state } = (await startRes.json()) as { state: string };

            const assistantCountBefore = listItems(h.store.db, first.runId, 0).filter(
                item => item.body.kind === 'assistant'
            ).length;
            const finishRes = await h.fetch('/v1/mcp/oauth/finish', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ state, code: 'reforma-code', continueRunId: first.runId }),
            });
            expect(finishRes.status).toBe(200);
            expect(await finishRes.json()).toMatchObject({ auth: { status: 'authorized' } });

            // The card settles to authorized and an auto-continue turn runs in the same chat.
            await waitFor(
                () =>
                    listItems(h.store.db, first.runId, 0).filter(item => item.body.kind === 'assistant').length >
                        assistantCountBefore && h.run(first.runId).status === 'succeeded',
                'auto-continue after mcp sign-in'
            );
            const itemsAfter = listItems(h.store.db, first.runId, 0);
            expect(itemsAfter.filter(item => item.body.kind === 'mcp_auth').map(item => item.body)).toMatchObject([
                { kind: 'mcp_auth', authId: firstAuthId, state: 'authorized', authorizedAt: expect.any(Number) },
            ]);
            expect(
                itemsAfter.some(
                    item =>
                        item.body.kind === 'user' &&
                        item.body.from?.kind === 'mcpAuth' &&
                        item.body.from.serverName === 'reforma'
                )
            ).toBe(true);

            // Subsequent turns in the same chat now receive the proxied OAuth server.
            const infoTurn = await sendAndWait('mcp-info');
            const info = JSON.parse(infoTurn.answer) as { mcpServers: Array<{ name: string; url?: string }> };
            expect(info.mcpServers.find(s => s.name === 'reforma')?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\//);

            // Calling mcp_sign_in again now reports already_authorized.
            const alreadyTurn = await sendAndWait('call mcp_sign_in {"name":"reforma"}');
            expect(JSON.parse(alreadyTurn.answer.replace(/^result: /, ''))).toMatchObject({
                status: 'already_authorized',
            });
        } finally {
            await upstream.stop(true);
        }
    });
});
