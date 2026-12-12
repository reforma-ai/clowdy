import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

import { startDaemon } from '../src/daemon';
import { listItems } from '../src/db/items';
import { AcpEngine } from '../src/engine/acp/engine';
import { FAKE_AGENT, PROTOCOLS, rig } from './acp-helpers';
import { cleanTempDirs, Harness, tempDir, testAgents, testConfig, waitFor } from './helpers';

import type { McpServerConfig } from '@clowdy/protocol';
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

    test('gates http/sse servers on agent mcp capabilities', async () => {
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
            {
                id: 'm3',
                name: 'remote-sse',
                transport: 'sse',
                enabled: true,
                url: 'https://example.com/sse',
            },
        ];

        // Without advertised http/sse capabilities, only stdio servers are passed.
        const withoutCaps = rig({ protocol });
        try {
            const { session } = withoutCaps.start('mcp-info', { tools: [dummyTool], mcpServers });
            const info = infoFrom(await collect(session));
            expect(info.servers).toEqual(['clowdy', 'local']);
        } finally {
            withoutCaps.stop();
        }

        // With advertised http (and sse on v1), supported remote transports are passed too.
        const withCaps = rig({
            protocol,
            agentEnv: { FAKE_ACP_MCP_HTTP: '1', FAKE_ACP_MCP_SSE: '1' },
        });
        try {
            const { session } = withCaps.start('mcp-info', { tools: [dummyTool], mcpServers });
            const info = infoFrom(await collect(session));
            expect(info.servers).toEqual(
                protocol === 'v1'
                    ? ['clowdy', 'local', 'remote-http', 'remote-sse']
                    : ['clowdy', 'local', 'remote-http']
            );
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
    test('serves /v1/mcp, runs mcp commands, and injects Global + Space servers into ACP sessions', async () => {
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
                        env: {},
                        taskTools: 'mcp',
                    },
                ],
                overrides: {},
            })
        );

        const daemon = await startDaemon(config, { agents: testAgents(config) });
        const h = new Harness(daemon, config);
        harnesses.push(h);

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

        const catalogRes = await h.fetch(`/v1/mcp?projectId=${encodeURIComponent(project.id)}`);
        expect(catalogRes.status).toBe(200);
        const catalog = (await catalogRes.json()) as { servers: Array<{ name: string }>; inheritedCount: number };
        expect(catalog.inheritedCount).toBe(1);
        expect(catalog.servers.map(s => s.name)).toEqual(['space_db']);

        // Run a chat in the Space and verify the ACP agent received clowdy + global_docs + space_db.
        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'fake-acp' });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'mcp-info' });
        await waitFor(
            () => ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(h.run(runId).status),
            'acp mcp run',
            15_000
        );
        expect(h.run(runId)).toMatchObject({ status: 'succeeded' });

        const assistantTexts = listItems(h.store.db, runId, 0)
            .filter(i => i.body.kind === 'assistant')
            .map(i => (i.body as { kind: 'assistant'; text: string }).text);
        const info = JSON.parse(assistantTexts.at(-1)!) as { servers: string[] };
        expect(info.servers).toEqual(['clowdy', 'global_docs', 'space_db']);
    });
});
