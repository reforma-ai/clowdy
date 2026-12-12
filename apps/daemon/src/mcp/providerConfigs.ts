import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { conflict, notFound } from '../errors';

import type { AgentInfo, McpProviderConfig, Project } from '@clowdy/protocol';

type Env = Readonly<Record<string, string | undefined>>;

interface ResolvedProviderTarget extends McpProviderConfig {
    stub: string;
}

const JSON_MCP_SERVERS_STUB = '{\n  "mcpServers": {}\n}\n';
const OPENCODE_STUB = '{\n  "mcp": {}\n}\n';

function effectiveEnv(env: Env, agent: AgentInfo | undefined): Env {
    return agent?.overrides?.env ? { ...env, ...agent.overrides.env } : env;
}

function homeDir(env: Env): string {
    return env.HOME || env.USERPROFILE || homedir();
}

function globalTargets(
    agents: readonly AgentInfo[],
    dataDir: string | undefined,
    platform: NodeJS.Platform,
    env: Env
): ResolvedProviderTarget[] {
    const byId = new Map(agents.map(agent => [agent.id, agent]));
    const home = homeDir(env);

    const claudeEnv = effectiveEnv(env, byId.get('claude'));
    const codexEnv = effectiveEnv(env, byId.get('codex'));
    const cursorAgent = byId.get('cursor');
    const cursorEnv = effectiveEnv(env, cursorAgent);
    const copilotEnv = effectiveEnv(env, byId.get('copilot'));
    const opencodeEnv = effectiveEnv(env, byId.get('opencode'));
    const grokEnv = effectiveEnv(env, byId.get('grok'));
    const hermesEnv = effectiveEnv(env, byId.get('hermes'));

    const cursorIsolated =
        platform === 'darwin' && !!dataDir && cursorAgent?.overrides?.env?.CURSOR_CONFIG_DIR === undefined;
    const cursorDir = cursorEnv.CURSOR_CONFIG_DIR
        ? cursorEnv.CURSOR_CONFIG_DIR
        : cursorIsolated
          ? join(dataDir, 'agents', 'cursor')
          : join(home, '.cursor');

    const candidates: Array<{
        providerId: string;
        fallbackName: string;
        path: string;
        description: string;
        stub: string;
    }> = [
        {
            providerId: 'claude',
            fallbackName: 'Claude Code',
            path: claudeEnv.CLAUDE_CONFIG_DIR
                ? join(claudeEnv.CLAUDE_CONFIG_DIR, '.claude.json')
                : join(home, '.claude.json'),
            description: 'Global MCP servers (mcpServers)',
            stub: JSON_MCP_SERVERS_STUB,
        },
        {
            providerId: 'codex',
            fallbackName: 'Codex',
            path: join(codexEnv.CODEX_HOME || join(home, '.codex'), 'config.toml'),
            description: 'Global config and [mcp_servers]',
            stub: '',
        },
        {
            providerId: 'cursor',
            fallbackName: 'Cursor',
            path: join(cursorDir, 'mcp.json'),
            description: cursorIsolated ? 'Isolated Clowdy Cursor config' : 'Global MCP servers (mcpServers)',
            stub: JSON_MCP_SERVERS_STUB,
        },
        {
            providerId: 'copilot',
            fallbackName: 'GitHub Copilot CLI',
            path: join(copilotEnv.COPILOT_HOME || join(home, '.copilot'), 'mcp-config.json'),
            description: 'Global MCP servers (mcpServers)',
            stub: JSON_MCP_SERVERS_STUB,
        },
        {
            providerId: 'opencode',
            fallbackName: 'OpenCode',
            path: join(opencodeEnv.XDG_CONFIG_HOME || join(home, '.config'), 'opencode', 'opencode.json'),
            description: 'Global config and mcp section',
            stub: OPENCODE_STUB,
        },
        {
            providerId: 'antigravity',
            fallbackName: 'Antigravity',
            path: join(home, '.gemini', 'config', 'mcp_config.json'),
            description: 'Global MCP servers (mcpServers)',
            stub: JSON_MCP_SERVERS_STUB,
        },
        {
            providerId: 'grok',
            fallbackName: 'Grok Build',
            path: join(grokEnv.GROK_HOME || join(home, '.grok'), 'config.toml'),
            description: 'Global config and MCP settings',
            stub: '',
        },
        {
            providerId: 'hermes',
            fallbackName: 'Hermes',
            path: join(hermesEnv.HERMES_HOME || join(home, '.hermes'), 'config.yaml'),
            description: 'Global config and mcp_servers',
            stub: '',
        },
    ];

    return candidates
        .map(item => {
            const agent = byId.get(item.providerId);
            const installed = agent !== undefined && agent.status !== 'missing';
            const exists = existsSync(item.path);
            return {
                providerId: item.providerId,
                providerName: agent?.name ?? item.fallbackName,
                installed,
                path: item.path,
                exists,
                description: item.description,
                stub: item.stub,
            };
        })
        .filter(item => item.installed || item.exists);
}

function projectTargets(agents: readonly AgentInfo[], project: Project): ResolvedProviderTarget[] {
    const byId = new Map(agents.map(agent => [agent.id, agent]));
    const specs: Array<{
        providerId: string;
        fallbackName: string;
        relativePath: string;
        description: string;
        stub: string;
    }> = [
        {
            providerId: 'claude',
            fallbackName: 'Claude Code',
            relativePath: '.mcp.json',
            description: 'Project MCP servers',
            stub: JSON_MCP_SERVERS_STUB,
        },
        {
            providerId: 'codex',
            fallbackName: 'Codex',
            relativePath: join('.codex', 'config.toml'),
            description: 'Project config and [mcp_servers]',
            stub: '',
        },
        {
            providerId: 'cursor',
            fallbackName: 'Cursor',
            relativePath: join('.cursor', 'mcp.json'),
            description: 'Project MCP servers',
            stub: JSON_MCP_SERVERS_STUB,
        },
        {
            providerId: 'opencode',
            fallbackName: 'OpenCode',
            relativePath: 'opencode.json',
            description: 'Project config and mcp section',
            stub: OPENCODE_STUB,
        },
    ];

    const targets: ResolvedProviderTarget[] = [];
    for (const folder of project.folders) {
        if (!existsSync(folder.path)) continue;
        for (const item of specs) {
            const agent = byId.get(item.providerId);
            const installed = agent !== undefined && agent.status !== 'missing';
            const path = join(folder.path, item.relativePath);
            const exists = existsSync(path);
            if (!installed && !exists) continue;
            targets.push({
                providerId: item.providerId,
                providerName: agent?.name ?? item.fallbackName,
                installed,
                path,
                exists,
                folderId: folder.id,
                folderPath: folder.path,
                description: item.description,
                stub: item.stub,
            });
        }
    }
    return targets;
}

export function listProviderConfigs(
    agents: readonly AgentInfo[],
    options: {
        project?: Project;
        dataDir?: string;
        platform?: NodeJS.Platform;
        env?: Env;
    }
): McpProviderConfig[] {
    const targets = options.project
        ? projectTargets(agents, options.project)
        : globalTargets(agents, options.dataDir, options.platform ?? process.platform, options.env ?? process.env);

    return targets.map(({ stub: _stub, ...config }) => config);
}

/** Creates a minimal empty config file for a provider if it does not exist yet, and returns its path. */
export function ensureProviderConfigFile(
    agents: readonly AgentInfo[],
    options: {
        providerId: string;
        project?: Project;
        folderId?: string;
        dataDir?: string;
        platform?: NodeJS.Platform;
        env?: Env;
    }
): { path: string } {
    const targets = options.project
        ? projectTargets(agents, options.project)
        : globalTargets(agents, options.dataDir, options.platform ?? process.platform, options.env ?? process.env);

    const match = targets.find(
        target =>
            target.providerId === options.providerId &&
            (options.folderId === undefined || target.folderId === options.folderId)
    );

    if (!match) {
        throw notFound('Provider config', options.providerId);
    }

    if (options.project && match.folderPath && !existsSync(match.folderPath)) {
        throw conflict(`The folder ${match.folderPath} no longer exists`);
    }

    if (!existsSync(match.path)) {
        mkdirSync(dirname(match.path), { recursive: true });
        try {
            writeFileSync(match.path, match.stub, { flag: 'wx' });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
                throw error;
            }
        }
    }

    return { path: match.path };
}
