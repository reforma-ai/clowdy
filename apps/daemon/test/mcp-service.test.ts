import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { openDatabase } from '../src/db/connection';
import { upsertProject } from '../src/db/projects';
import { AgentRegistry } from '../src/engine/acp/registry';
import { ensureProviderConfigFile, listProviderConfigs } from '../src/mcp/providerConfigs';
import { McpService } from '../src/mcp/service';
import { McpSettings } from '../src/mcp/settings';
import { Store } from '../src/store';
import { quietDiscovery } from './acp-helpers';
import { cleanTempDirs, tempDir, testConfig } from './helpers';

import type { AgentInfo, Project } from '@clowdy/protocol';

afterAll(cleanTempDirs);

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

describe('McpSettings', () => {
    test('persists global and Space servers, seals env/headers, and merges overrides on name', () => {
        const dir = tempDir();
        const settings = new McpSettings(dir);

        const globalFs = settings.upsert(undefined, {
            name: 'filesystem',
            transport: 'stdio',
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-filesystem'],
            env: { API_TOKEN: 'secret-global-token' },
        });
        const globalDisabled = settings.upsert(undefined, {
            name: 'notion',
            transport: 'http',
            url: 'https://mcp.notion.com/mcp',
            headers: { Authorization: 'Bearer secret-header' },
            enabled: false,
        });
        const spaceOverride = settings.upsert('prj_1', {
            name: 'filesystem',
            transport: 'stdio',
            command: 'node',
            args: ['local-fs.js'],
        });
        settings.upsert('prj_1', {
            name: 'linear',
            transport: 'sse',
            url: 'https://mcp.linear.app/sse',
        });

        // Secrets are sealed on disk in mcp.json.
        const raw = readFileSync(join(dir, 'mcp.json'), 'utf8');
        expect(raw).not.toContain('secret-global-token');
        expect(raw).not.toContain('secret-header');
        expect(raw).toContain('enc:v1:');

        // Reloading from disk opens the sealed values cleanly.
        const reloaded = new McpSettings(dir);
        expect(reloaded.list(undefined).servers).toMatchObject([
            { id: globalFs.id, name: 'filesystem', env: { API_TOKEN: 'secret-global-token' }, scope: 'global' },
            {
                id: globalDisabled.id,
                name: 'notion',
                headers: { Authorization: 'Bearer secret-header' },
                enabled: false,
            },
        ]);
        expect(reloaded.list('prj_1')).toMatchObject({
            inheritedCount: 1,
            servers: [
                { id: spaceOverride.id, name: 'filesystem', command: 'node', scope: 'project', projectId: 'prj_1' },
                { name: 'linear', transport: 'sse', scope: 'project', projectId: 'prj_1' },
            ],
        });

        // Merging for a run keeps enabled Global + Space servers, with Space overriding Global by name.
        expect(reloaded.enabledForProject('prj_1')).toEqual([
            {
                id: spaceOverride.id,
                name: 'filesystem',
                transport: 'stdio',
                enabled: true,
                command: 'node',
                args: ['local-fs.js'],
            },
            {
                id: expect.any(String),
                name: 'linear',
                transport: 'sse',
                enabled: true,
                url: 'https://mcp.linear.app/sse',
            },
        ]);

        // Disabling the Space override falls back to the enabled Global server.
        expect(reloaded.setEnabled(spaceOverride.id, 'prj_1', false)).toBe(true);
        expect(reloaded.enabledForProject('prj_1').map(s => [s.name, s.command])).toEqual([
            ['filesystem', 'npx'],
            ['linear', undefined],
        ]);
    });

    test('rejects reserved "clowdy" name and duplicate names in the same scope', () => {
        const settings = new McpSettings(tempDir());
        expect(() => settings.upsert(undefined, { name: 'clowdy', transport: 'stdio', command: 'echo' })).toThrow(
            'reserved'
        );

        settings.upsert(undefined, { name: 'docs', transport: 'stdio', command: 'echo' });
        expect(() => settings.upsert(undefined, { name: 'DOCS', transport: 'stdio', command: 'echo' })).toThrow(
            'already exists'
        );
        // Another Space can still define a server with the same name.
        expect(settings.upsert('prj_2', { name: 'docs', transport: 'stdio', command: 'echo' }).name).toBe('docs');
    });

    test('warns on unreadable mcp.json and backs it up as .damaged before replacing', () => {
        const dir = tempDir();
        writeFileSync(join(dir, 'mcp.json'), '{not-json');
        const settings = new McpSettings(dir);

        expect(settings.list()).toMatchObject({
            servers: [],
            warnings: [expect.stringContaining('cannot be read')],
        });

        settings.upsert(undefined, { name: 'docs', transport: 'stdio', command: 'echo' });
        expect(existsSync(join(dir, 'mcp.json.damaged'))).toBe(true);
        expect(settings.list().servers.map(s => s.name)).toEqual(['docs']);
    });
});

describe('McpService and provider config files', () => {
    test('announces mcp.changed on mutations and prunes project entries on forgetProject', async () => {
        const config = testConfig();
        mkdirSync(config.dataDir, { recursive: true });
        const store = new Store(openDatabase(join(config.dataDir, 'clowdy.db')));
        const spaceDir = tempDir();
        const prj1 = project('prj_1', spaceDir);
        upsertProject(store.db, prj1);
        const events: string[] = [];
        const unsubscribe = store.subscribe(batch => {
            for (const event of batch) {
                if (event.projectId === 'prj_1') events.push(event.data.type);
            }
        });

        const registry = new AgentRegistry({ discovery: quietDiscovery({}), dataDir: config.dataDir });
        const service = new McpService(store, config, registry, { HOME: tempDir() }, 'darwin');

        const entry = service.upsert(undefined, { name: 'docs', transport: 'stdio', command: 'echo' });
        service.setEnabled(entry.id, undefined, false);
        service.upsert('prj_1', { name: 'repo', transport: 'stdio', command: 'echo' });
        expect(events).toEqual(['mcp.changed', 'mcp.changed', 'mcp.changed']);

        service.forgetProject(prj1);
        expect((await service.catalog(prj1)).servers).toEqual([]);

        unsubscribe();
        store.db.close();
    });

    test('resolves and safely initializes Global and Space provider config files', () => {
        const home = tempDir();
        const spaceDir = tempDir();
        const dataDir = tempDir();
        const agents: AgentInfo[] = [
            {
                id: 'claude',
                name: 'Claude Code',
                custom: false,
                enabled: true,
                status: 'ready',
                launch: 'claude',
                settings: [],
            },
            {
                id: 'codex',
                name: 'Codex',
                custom: false,
                enabled: true,
                status: 'ready',
                launch: 'codex',
                settings: [],
            },
            {
                id: 'cursor',
                name: 'Cursor',
                custom: false,
                enabled: true,
                status: 'missing',
                launch: 'cursor',
                settings: [],
            },
            {
                id: 'grok',
                name: 'Grok Build',
                custom: false,
                enabled: false,
                status: 'disabled',
                launch: 'grok',
                settings: [],
            },
        ];

        // Even when config files exist on disk, missing or disabled providers stay hidden.
        const existingCursorGlobal = join(home, '.cursor', 'mcp.json');
        mkdirSync(join(home, '.cursor'), { recursive: true });
        writeFileSync(existingCursorGlobal, '{"mcpServers":{"custom":{}}}\n');
        mkdirSync(join(home, '.grok'), { recursive: true });
        writeFileSync(join(home, '.grok', 'config.toml'), '');

        const globalConfigs = listProviderConfigs(agents, {
            dataDir,
            platform: 'linux',
            env: { HOME: home },
        });
        expect(globalConfigs.map(c => [c.providerId, c.exists, c.path])).toEqual([
            ['claude', false, join(home, '.claude.json')],
            ['codex', false, join(home, '.codex', 'config.toml')],
        ]);

        // Ensuring a missing global config writes a minimal stub; ensuring an existing file preserves it.
        const existingClaudeGlobal = join(home, '.claude.json');
        const createdClaude = ensureProviderConfigFile(agents, {
            providerId: 'claude',
            dataDir,
            platform: 'linux',
            env: { HOME: home },
        });
        expect(readFileSync(createdClaude.path, 'utf8')).toBe('{\n  "mcpServers": {}\n}\n');
        writeFileSync(existingClaudeGlobal, '{"mcpServers":{"custom":{}}}\n');
        ensureProviderConfigFile(agents, {
            providerId: 'claude',
            dataDir,
            platform: 'linux',
            env: { HOME: home },
        });
        expect(readFileSync(existingClaudeGlobal, 'utf8')).toBe('{"mcpServers":{"custom":{}}}\n');

        // Space configs resolve per folder and create nested parent folders cleanly.
        const prj = project('prj_space', spaceDir);
        const spaceConfigs = listProviderConfigs(agents, { project: prj });
        expect(spaceConfigs.map(c => [c.providerId, c.path])).toEqual([
            ['claude', join(spaceDir, '.mcp.json')],
            ['codex', join(spaceDir, '.codex', 'config.toml')],
        ]);

        const createdCodexSpace = ensureProviderConfigFile(agents, {
            providerId: 'codex',
            project: prj,
            folderId: prj.folders[0].id,
        });
        expect(createdCodexSpace.path).toBe(join(spaceDir, '.codex', 'config.toml'));
        expect(existsSync(createdCodexSpace.path)).toBe(true);
    });
});
