import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { openDatabase } from '../src/db/connection';
import { upsertProject } from '../src/db/projects';
import { AgentRegistry } from '../src/engine/acp/registry';
import { ensureProviderConfigFile, listProviderConfigs } from '../src/mcp/providerConfigs';
import { McpService } from '../src/mcp/service';
import { McpSettings, readFolderMcpServers } from '../src/mcp/settings';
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
    test('persists global and Space servers as plaintext mcpServers JSON, accepts external edits, and merges overrides on name', () => {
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
            transport: 'http',
            url: 'https://mcp.linear.app/mcp',
        });

        // Saved as readable plaintext `{ mcpServers }` JSON for external tools/scripts.
        const rawText = readFileSync(join(dir, '.mcp.json'), 'utf8');
        expect(rawText).toContain('secret-global-token');
        expect(rawText).toContain('secret-header');
        expect(rawText).not.toContain('enc:v1:');
        const parsedRaw = JSON.parse(rawText);
        expect(parsedRaw).toEqual({
            mcpServers: {
                filesystem: {
                    command: 'npx',
                    args: ['-y', '@modelcontextprotocol/server-filesystem'],
                    env: { API_TOKEN: 'secret-global-token' },
                },
                notion: {
                    type: 'http',
                    url: 'https://mcp.notion.com/mcp',
                    headers: { Authorization: 'Bearer secret-header' },
                    disabled: true,
                },
            },
            projects: {
                prj_1: {
                    mcpServers: {
                        filesystem: {
                            command: 'node',
                            args: ['local-fs.js'],
                        },
                        linear: {
                            type: 'http',
                            url: 'https://mcp.linear.app/mcp',
                        },
                    },
                },
            },
        });

        // External tools can append directly into `mcpServers` without id/type/enabled boilerplate.
        parsedRaw.mcpServers.external = { command: 'uvx', args: ['mcp-external'] };
        writeFileSync(join(dir, '.mcp.json'), JSON.stringify(parsedRaw, null, 2));

        // Reloading from disk reads both UI and external entries cleanly.
        const reloaded = new McpSettings(dir);
        expect(reloaded.list(undefined).servers).toMatchObject([
            { id: globalFs.id, name: 'filesystem', env: { API_TOKEN: 'secret-global-token' }, scope: 'global' },
            {
                id: globalDisabled.id,
                name: 'notion',
                headers: { Authorization: 'Bearer secret-header' },
                enabled: false,
            },
            { name: 'external', transport: 'stdio', command: 'uvx', args: ['mcp-external'], enabled: true },
        ]);
        expect(reloaded.list('prj_1')).toMatchObject({
            inheritedCount: 2,
            servers: [
                { id: spaceOverride.id, name: 'filesystem', command: 'node', scope: 'project', projectId: 'prj_1' },
                { name: 'linear', transport: 'http', scope: 'project', projectId: 'prj_1' },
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
                name: 'external',
                transport: 'stdio',
                enabled: true,
                command: 'uvx',
                args: ['mcp-external'],
            },
            {
                id: expect.any(String),
                name: 'linear',
                transport: 'http',
                enabled: true,
                url: 'https://mcp.linear.app/mcp',
            },
        ]);

        // Disabling the Space override falls back to the enabled Global server.
        expect(reloaded.setEnabled(spaceOverride.id, 'prj_1', false)).toBe(true);
        expect(reloaded.enabledForProject('prj_1').map(s => [s.name, s.command])).toEqual([
            ['filesystem', 'npx'],
            ['external', 'uvx'],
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

    test('warns on unreadable .mcp.json and backs it up as .damaged before replacing', () => {
        const dir = tempDir();
        writeFileSync(join(dir, '.mcp.json'), '{not-json');
        const settings = new McpSettings(dir);

        expect(settings.list()).toMatchObject({
            servers: [],
            warnings: [expect.stringContaining('cannot be read')],
        });

        settings.upsert(undefined, { name: 'docs', transport: 'stdio', command: 'echo' });
        expect(existsSync(join(dir, '.mcp.json.damaged'))).toBe(true);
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

        // Clowdy's own global .mcp.json and Space <folder>/.clowdy/.mcp.json can be created safely.
        const clowdyGlobalPath = join(dataDir, '.mcp.json');
        const createdClowdyGlobal = ensureProviderConfigFile(agents, {
            providerId: 'clowdy',
            configPath: clowdyGlobalPath,
        });
        expect(createdClowdyGlobal.path).toBe(clowdyGlobalPath);
        expect(readFileSync(clowdyGlobalPath, 'utf8')).toBe('{\n  "mcpServers": {}\n}\n');

        const createdClowdySpace = ensureProviderConfigFile(agents, {
            providerId: 'clowdy',
            project: prj,
            folderId: prj.folders[0].id,
        });
        expect(createdClowdySpace.path).toBe(join(spaceDir, '.clowdy', '.mcp.json'));
        expect(existsSync(createdClowdySpace.path)).toBe(true);
    });

    test('reads Space <folder>/.clowdy/.mcp.json, supports worktrees, and merges precedence cleanly', async () => {
        const configDir = tempDir();
        const config = testConfig({ configDir });
        mkdirSync(config.dataDir, { recursive: true });
        const store = new Store(openDatabase(join(config.dataDir, 'clowdy.db')));
        const spaceDir = tempDir();
        const worktreeDir = tempDir();
        const prj = project('prj_repo', spaceDir);
        upsertProject(store.db, prj);

        mkdirSync(join(spaceDir, '.clowdy'), { recursive: true });
        writeFileSync(
            join(spaceDir, '.clowdy', '.mcp.json'),
            JSON.stringify({
                mcpServers: {
                    repoTool: { command: 'node', args: ['repo.js'] },
                    shared: { command: 'node', args: ['from-folder.js'] },
                },
            })
        );
        mkdirSync(join(worktreeDir, '.clowdy'), { recursive: true });
        writeFileSync(
            join(worktreeDir, '.clowdy', '.mcp.json'),
            JSON.stringify({
                mcpServers: {
                    repoTool: { command: 'node', args: ['worktree.js'] },
                },
            })
        );

        const registry = new AgentRegistry({ discovery: quietDiscovery({}), dataDir: config.dataDir, configDir });
        const service = new McpService(store, config, registry, { HOME: tempDir() }, 'darwin');
        service.upsert(undefined, { name: 'shared', transport: 'stdio', command: 'global-cmd' });
        service.upsert(undefined, { name: 'uiOverride', transport: 'stdio', command: 'global-ui' });
        service.upsert(prj.id, { name: 'uiOverride', transport: 'stdio', command: 'space-ui' });

        // Stored inside configDir (~/.clowdy), not dataDir.
        expect(existsSync(join(configDir, '.mcp.json'))).toBe(true);
        expect(existsSync(join(config.dataDir, '.mcp.json'))).toBe(false);

        const catalog = await service.catalog(prj);
        expect(catalog.configPath).toBe(join(configDir, '.mcp.json'));
        expect(catalog.servers.find(s => s.name === 'repoTool')).toMatchObject({
            command: 'node',
            args: ['repo.js'],
            sourceFile: join(spaceDir, '.clowdy', '.mcp.json'),
        });

        // For runs: Space UI > .clowdy/.mcp.json > Global; worktree overrides its checkout folder.
        expect(service.serversForProject(prj).map(s => [s.name, s.command, s.args?.[0]])).toEqual([
            ['shared', 'node', 'from-folder.js'],
            ['uiOverride', 'space-ui', undefined],
            ['repoTool', 'node', 'repo.js'],
        ]);
        expect(
            service
                .serversForProject(prj, { folderId: prj.folders[0].id, path: worktreeDir })
                .find(s => s.name === 'repoTool')
        ).toMatchObject({ args: ['worktree.js'] });

        expect(readFolderMcpServers(prj).warnings).toEqual([]);
        service.stop();
        store.db.close();
    });

    test('reads configured MCP server names from provider JSON, TOML, and YAML configs', () => {
        const home = tempDir();
        const dataDir = tempDir();
        const spaceDir = tempDir();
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
                id: 'opencode',
                name: 'OpenCode',
                custom: false,
                enabled: true,
                status: 'ready',
                launch: 'opencode',
                settings: [],
            },
            {
                id: 'hermes',
                name: 'Hermes',
                custom: false,
                enabled: true,
                status: 'ready',
                launch: 'hermes',
                settings: [],
            },
        ];

        writeFileSync(
            join(home, '.claude.json'),
            JSON.stringify({
                mcpServers: {
                    context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp'] },
                    github: { url: 'https://mcp.github.com' },
                },
            })
        );
        mkdirSync(join(home, '.codex'), { recursive: true });
        writeFileSync(
            join(home, '.codex', 'config.toml'),
            'mcp_servers.linear.url = "https://mcp.linear.app"\n\n[mcp_servers.figma]\ncommand = "npx"\nargs = ["-y", "figma-mcp"]\n'
        );
        mkdirSync(join(home, '.config', 'opencode'), { recursive: true });
        writeFileSync(
            join(home, '.config', 'opencode', 'opencode.json'),
            JSON.stringify({ mcp: { docs: { type: 'remote', url: 'https://docs.example.com/mcp' } } })
        );
        mkdirSync(join(home, '.hermes'), { recursive: true });
        writeFileSync(join(home, '.hermes', 'config.yaml'), 'mcp_servers:\n  filesystem:\n    command: npx\n');

        const configs = listProviderConfigs(agents, { dataDir, platform: 'linux', env: { HOME: home } });
        expect(configs.map(c => [c.providerId, c.servers])).toEqual([
            [
                'claude',
                [
                    { name: 'context7', transport: 'stdio', detail: 'npx -y @upstash/context7-mcp' },
                    { name: 'github', transport: 'http', detail: 'https://mcp.github.com' },
                ],
            ],
            [
                'codex',
                [
                    { name: 'linear', transport: 'http', detail: 'https://mcp.linear.app' },
                    { name: 'figma', transport: 'stdio', detail: 'npx -y figma-mcp' },
                ],
            ],
            ['opencode', [{ name: 'docs', transport: 'http', detail: 'https://docs.example.com/mcp' }]],
            ['hermes', [{ name: 'filesystem', transport: 'stdio', detail: 'npx' }]],
        ]);

        // Unreadable or empty files simply omit servers.
        mkdirSync(join(spaceDir, '.codex'), { recursive: true });
        writeFileSync(join(spaceDir, '.codex', 'config.toml'), '= broken [toml');
        const prj = project('prj_toml', spaceDir);
        expect(
            listProviderConfigs(agents, { project: prj }).find(c => c.providerId === 'codex')?.servers
        ).toBeUndefined();
    });
});
