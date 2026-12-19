import { describe, expect, it } from 'vitest';

import { FIXTURE_EMPTY_PROJECT_ID, FIXTURE_PERSONAL_PROJECT_ID, FIXTURE_PROJECT_ID } from './fixtureData';
import { FixtureTransport } from './fixtureTransport';
import { TestHttpTransport } from './testing';

import type { ClowdyEvent } from '@clowdy/protocol';

describe('HttpTransport MCP', () => {
    it('fetches global and Space MCP catalogs and creates provider configs', async () => {
        const calls: Array<{ url: string; method: string; body: unknown }> = [];
        const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
            calls.push({
                url: String(input),
                method: init?.method ?? 'GET',
                body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
            });
            return new Response(
                JSON.stringify({
                    servers: [],
                    inheritedCount: 0,
                    providerConfigs: [],
                    warnings: [],
                    path: '/tmp/.mcp.json',
                }),
                { status: 200 }
            );
        }) as typeof fetch;

        const transport = new TestHttpTransport({ url: 'http://127.0.0.1:4310', token: 't', fetch: fetchImpl });
        await transport.getMcp();
        await transport.getMcp('prj 1');
        await transport.createMcpProviderConfig({ providerId: 'claude', projectId: 'prj 1', folderId: 'fld_1' });
        await transport.probeMcp({ id: 'mcp_1', projectId: 'prj 1' });
        await transport.startMcpOAuth({ id: 'mcp_1', redirectUri: 'http://127.0.0.1:41234/callback' });
        await transport.finishMcpOAuth({ state: 'st_1', code: 'code_1' });
        await transport.signOutMcp({ id: 'mcp_1', projectId: 'prj 1' });

        expect(calls).toEqual([
            { url: 'http://127.0.0.1:4310/v1/mcp', method: 'GET', body: null },
            { url: 'http://127.0.0.1:4310/v1/mcp?projectId=prj%201', method: 'GET', body: null },
            {
                url: 'http://127.0.0.1:4310/v1/mcp/provider-config',
                method: 'POST',
                body: { providerId: 'claude', projectId: 'prj 1', folderId: 'fld_1' },
            },
            {
                url: 'http://127.0.0.1:4310/v1/mcp/probe',
                method: 'POST',
                body: { id: 'mcp_1', projectId: 'prj 1' },
            },
            {
                url: 'http://127.0.0.1:4310/v1/mcp/oauth/start',
                method: 'POST',
                body: { id: 'mcp_1', redirectUri: 'http://127.0.0.1:41234/callback' },
            },
            {
                url: 'http://127.0.0.1:4310/v1/mcp/oauth/finish',
                method: 'POST',
                body: { state: 'st_1', code: 'code_1' },
            },
            {
                url: 'http://127.0.0.1:4310/v1/mcp/oauth/sign-out',
                method: 'POST',
                body: { id: 'mcp_1', projectId: 'prj 1' },
            },
        ]);
    });
});

describe('FixtureTransport MCP', () => {
    it('lists scoped servers, inherited counts, and provider configs', async () => {
        const transport = new FixtureTransport();
        const global = await transport.getMcp();
        const car = await transport.getMcp(FIXTURE_PROJECT_ID);
        const empty = await transport.getMcp(FIXTURE_EMPTY_PROJECT_ID);

        expect(global.servers.map(s => s.name)).toEqual(['filesystem']);
        expect(global.inheritedCount).toBe(0);
        expect(global.providerConfigs.map(c => c.providerId)).toEqual(['claude', 'codex']);

        expect(car.servers.map(s => s.name)).toEqual(['postgres']);
        expect(car.inheritedCount).toBe(1);
        expect(car.providerConfigs.map(c => c.path)).toEqual([
            '/Users/dev/car-rental/.mcp.json',
            '/Users/dev/car-rental/.codex/config.toml',
        ]);

        expect(empty.servers).toEqual([]);
        expect(empty.inheritedCount).toBe(1);
    });

    it('upserts, toggles, removes servers, announces mcp.changed, and creates missing provider configs', async () => {
        const transport = new FixtureTransport();
        const events: ClowdyEvent[] = [];
        const { cursor } = await transport.getRootSnapshot();
        transport.subscribe(
            cursor,
            event => events.push(event),
            () => undefined
        );

        const created = await transport.command({
            type: 'mcp.upsert',
            server: { name: 'linear', transport: 'http', url: 'https://mcp.linear.app/mcp' },
        });
        expect(created.ok).toBe(true);
        await new Promise(resolve => setTimeout(resolve, 0));

        // Global change announces to every project.
        expect(events.map(e => e.data.type)).toEqual(['mcp.changed', 'mcp.changed', 'mcp.changed']);
        expect(events.map(e => e.projectId).sort()).toEqual(
            [FIXTURE_PROJECT_ID, FIXTURE_EMPTY_PROJECT_ID, FIXTURE_PERSONAL_PROJECT_ID].sort()
        );

        // Duplicate name in global scope is rejected.
        expect(
            await transport.command({
                type: 'mcp.upsert',
                server: { name: 'LINEAR', transport: 'http', url: 'https://mcp.linear.app/mcp' },
            })
        ).toMatchObject({ ok: false, error: { code: 'conflict' } });

        const serverId = (created as { ok: true; data: { server: { id: string } } }).data.server.id;
        expect(await transport.command({ type: 'mcp.setEnabled', id: serverId, enabled: false })).toMatchObject({
            ok: true,
        });
        expect((await transport.getMcp()).servers.find(s => s.id === serverId)?.enabled).toBe(false);

        expect(await transport.command({ type: 'mcp.remove', id: serverId })).toMatchObject({ ok: true });
        expect((await transport.getMcp()).servers.some(s => s.id === serverId)).toBe(false);

        // Creating a missing Space provider config flips its `exists` flag.
        const createdConfig = await transport.createMcpProviderConfig({
            providerId: 'codex',
            projectId: FIXTURE_PROJECT_ID,
            folderId: 'fld_car_rental',
        });
        expect(createdConfig.path).toBe('/Users/dev/car-rental/.codex/config.toml');
        expect(
            (await transport.getMcp(FIXTURE_PROJECT_ID)).providerConfigs.find(c => c.providerId === 'codex')?.exists
        ).toBe(true);

        // Disabling a provider hides its config file from MCP settings.
        await transport.command({ type: 'agent.update', id: 'codex', enabled: false });
        expect((await transport.getMcp()).providerConfigs.map(c => c.providerId)).toEqual(['claude']);
    });
});
