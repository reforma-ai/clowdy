import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
    type AgentInfo,
    MCP_TRANSPORTS,
    type McpProviderConfig,
    type McpProviderServer,
    type McpTransport,
    type Project,
} from '@clowdy/protocol';

import { conflict, notFound } from '../errors';

type Env = Readonly<Record<string, string | undefined>>;
type ConfigFormat = 'mcpServers' | 'mcp' | 'toml' | 'yaml';

interface ResolvedProviderTarget extends McpProviderConfig {
    format: ConfigFormat;
    stub: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const isTransport = (value: unknown): value is McpTransport =>
    typeof value === 'string' && (MCP_TRANSPORTS as readonly string[]).includes(value);

function summarizeEntry(name: string, raw: Record<string, unknown>, format: ConfigFormat): McpProviderServer {
    const rawType = raw.type ?? raw.transport;
    let transport: McpTransport | undefined;
    if (isTransport(rawType)) {
        transport = rawType;
    } else if (format === 'mcp' && rawType === 'local') {
        transport = 'stdio';
    } else if (format === 'mcp' && rawType === 'remote') {
        transport = 'http';
    } else if (typeof raw.command === 'string' || Array.isArray(raw.command)) {
        transport = 'stdio';
    } else if (typeof raw.url === 'string') {
        transport = 'http';
    }

    let detail: string | undefined;
    if (typeof raw.url === 'string' && raw.url.trim()) {
        detail = raw.url.trim();
    } else if (Array.isArray(raw.command)) {
        const cmd = raw.command
            .filter((part): part is string => typeof part === 'string')
            .join(' ')
            .trim();
        if (cmd) detail = cmd;
    } else if (typeof raw.command === 'string' && raw.command.trim()) {
        const args = Array.isArray(raw.args) ? raw.args.filter((part): part is string => typeof part === 'string') : [];
        detail = [raw.command.trim(), ...args].join(' ');
    }

    return {
        name,
        ...(transport && { transport }),
        ...(detail && { detail }),
    };
}

function serverEntriesFromTable(table: unknown, format: ConfigFormat): McpProviderServer[] {
    if (!isRecord(table)) return [];
    return Object.entries(table)
        .filter(([, entry]) => isRecord(entry))
        .map(([name, entry]) => summarizeEntry(name, entry as Record<string, unknown>, format));
}

function readTomlServers(parsed: Record<string, unknown>): McpProviderServer[] {
    const merged: Record<string, Record<string, unknown>> = {};
    for (const table of [parsed.mcp_servers, parsed.mcpServers]) {
        if (!isRecord(table)) continue;
        for (const [name, entry] of Object.entries(table)) {
            if (isRecord(entry)) merged[name] = { ...entry };
        }
    }
    for (const [key, value] of Object.entries(parsed)) {
        if (!key.startsWith('mcp_servers.')) continue;
        const rest = key.slice('mcp_servers.'.length).split('.');
        const name = rest[0]?.trim();
        const field = rest[1]?.trim();
        if (!name || !field) continue;
        merged[name] ??= {};
        merged[name]![field] = value;
    }
    return Object.entries(merged).map(([name, entry]) => summarizeEntry(name, entry, 'toml'));
}

function readServers(path: string, format: ConfigFormat): McpProviderServer[] {
    try {
        const text = readFileSync(path, 'utf8');
        if (!text.trim()) return [];
        if (format === 'toml') {
            const parsed = Bun.TOML.parse(text);
            return isRecord(parsed) ? readTomlServers(parsed) : [];
        }
        if (format === 'yaml') {
            const parsed = Bun.YAML.parse(text);
            if (!isRecord(parsed)) return [];
            const fromSnake = serverEntriesFromTable(parsed.mcp_servers, 'yaml');
            return fromSnake.length > 0 ? fromSnake : serverEntriesFromTable(parsed.mcpServers, 'yaml');
        }
        const parsed: unknown = JSON.parse(text);
        if (!isRecord(parsed)) return [];
        return serverEntriesFromTable(format === 'mcp' ? parsed.mcp : parsed.mcpServers, format);
    } catch {
        return [];
    }
}

const JSON_MCP_SERVERS_STUB = '{\n  "mcpServers": {}\n}\n';
const OPENCODE_STUB = '{\n  "mcp": {}\n}\n';

function effectiveEnv(env: Env, agent: AgentInfo | undefined): Env {
    return agent?.overrides?.env ? { ...env, ...agent.overrides.env } : env;
}

function homeDir(env: Env): string {
    return env.HOME || env.USERPROFILE || homedir();
}

function isActiveProvider(agent: AgentInfo | undefined): agent is AgentInfo {
    return agent !== undefined && agent.enabled && agent.status !== 'missing';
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
        format: ConfigFormat;
        stub: string;
    }> = [
        {
            providerId: 'claude',
            fallbackName: 'Claude Code',
            path: claudeEnv.CLAUDE_CONFIG_DIR
                ? join(claudeEnv.CLAUDE_CONFIG_DIR, '.claude.json')
                : join(home, '.claude.json'),
            description: 'Global MCP servers (mcpServers)',
            format: 'mcpServers',
            stub: JSON_MCP_SERVERS_STUB,
        },
        {
            providerId: 'codex',
            fallbackName: 'Codex',
            path: join(codexEnv.CODEX_HOME || join(home, '.codex'), 'config.toml'),
            description: 'Global config and [mcp_servers]',
            format: 'toml',
            stub: '',
        },
        {
            providerId: 'cursor',
            fallbackName: 'Cursor',
            path: join(cursorDir, 'mcp.json'),
            description: cursorIsolated ? 'Isolated Clowdy Cursor config' : 'Global MCP servers (mcpServers)',
            format: 'mcpServers',
            stub: JSON_MCP_SERVERS_STUB,
        },
        {
            providerId: 'copilot',
            fallbackName: 'GitHub Copilot CLI',
            path: join(copilotEnv.COPILOT_HOME || join(home, '.copilot'), 'mcp-config.json'),
            description: 'Global MCP servers (mcpServers)',
            format: 'mcpServers',
            stub: JSON_MCP_SERVERS_STUB,
        },
        {
            providerId: 'opencode',
            fallbackName: 'OpenCode',
            path: join(opencodeEnv.XDG_CONFIG_HOME || join(home, '.config'), 'opencode', 'opencode.json'),
            description: 'Global config and mcp section',
            format: 'mcp',
            stub: OPENCODE_STUB,
        },
        {
            providerId: 'antigravity',
            fallbackName: 'Antigravity',
            path: join(home, '.gemini', 'config', 'mcp_config.json'),
            description: 'Global MCP servers (mcpServers)',
            format: 'mcpServers',
            stub: JSON_MCP_SERVERS_STUB,
        },
        {
            providerId: 'grok',
            fallbackName: 'Grok Build',
            path: join(grokEnv.GROK_HOME || join(home, '.grok'), 'config.toml'),
            description: 'Global config and MCP settings',
            format: 'toml',
            stub: '',
        },
        {
            providerId: 'hermes',
            fallbackName: 'Hermes',
            path: join(hermesEnv.HERMES_HOME || join(home, '.hermes'), 'config.yaml'),
            description: 'Global config and mcp_servers',
            format: 'yaml',
            stub: '',
        },
    ];

    return candidates.flatMap(item => {
        const agent = byId.get(item.providerId);
        if (!isActiveProvider(agent)) return [];
        const exists = existsSync(item.path);
        return [
            {
                providerId: item.providerId,
                providerName: agent.name,
                installed: true,
                path: item.path,
                exists,
                description: item.description,
                format: item.format,
                stub: item.stub,
            },
        ];
    });
}

function projectTargets(agents: readonly AgentInfo[], project: Project): ResolvedProviderTarget[] {
    const byId = new Map(agents.map(agent => [agent.id, agent]));
    const specs: Array<{
        providerId: string;
        fallbackName: string;
        relativePath: string;
        description: string;
        format: ConfigFormat;
        stub: string;
    }> = [
        {
            providerId: 'claude',
            fallbackName: 'Claude Code',
            relativePath: '.mcp.json',
            description: 'Project MCP servers',
            format: 'mcpServers',
            stub: JSON_MCP_SERVERS_STUB,
        },
        {
            providerId: 'codex',
            fallbackName: 'Codex',
            relativePath: join('.codex', 'config.toml'),
            description: 'Project config and [mcp_servers]',
            format: 'toml',
            stub: '',
        },
        {
            providerId: 'cursor',
            fallbackName: 'Cursor',
            relativePath: join('.cursor', 'mcp.json'),
            description: 'Project MCP servers',
            format: 'mcpServers',
            stub: JSON_MCP_SERVERS_STUB,
        },
        {
            providerId: 'opencode',
            fallbackName: 'OpenCode',
            relativePath: 'opencode.json',
            description: 'Project config and mcp section',
            format: 'mcp',
            stub: OPENCODE_STUB,
        },
    ];

    const targets: ResolvedProviderTarget[] = [];
    for (const folder of project.folders) {
        if (!existsSync(folder.path)) continue;
        for (const item of specs) {
            const agent = byId.get(item.providerId);
            if (!isActiveProvider(agent)) continue;
            const path = join(folder.path, item.relativePath);
            const exists = existsSync(path);
            targets.push({
                providerId: item.providerId,
                providerName: agent.name,
                installed: true,
                path,
                exists,
                folderId: folder.id,
                folderPath: folder.path,
                description: item.description,
                format: item.format,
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

    return targets.map(({ stub: _stub, format, ...config }) => {
        const servers = config.exists ? readServers(config.path, format) : [];
        return {
            ...config,
            ...(servers.length > 0 && { servers }),
        };
    });
}

/** Creates a minimal empty config file for a provider (or Clowdy itself) if it does not exist yet, and returns its path. */
export function ensureProviderConfigFile(
    agents: readonly AgentInfo[],
    options: {
        providerId: string;
        project?: Project;
        folderId?: string;
        dataDir?: string;
        configPath?: string;
        platform?: NodeJS.Platform;
        env?: Env;
    }
): { path: string } {
    if (options.providerId === 'clowdy') {
        if (options.project) {
            const folder =
                (options.folderId
                    ? options.project.folders.find(candidate => candidate.id === options.folderId)
                    : options.project.folders[0]) ?? undefined;
            if (!folder) {
                throw notFound('Folder', options.folderId ?? 'main');
            }
            if (!existsSync(folder.path)) {
                throw conflict(`The folder ${folder.path} no longer exists`);
            }
            const path = join(folder.path, '.clowdy', '.mcp.json');
            if (!existsSync(path)) {
                mkdirSync(dirname(path), { recursive: true });
                try {
                    writeFileSync(path, JSON_MCP_SERVERS_STUB, { flag: 'wx' });
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
                }
            }
            return { path };
        }
        if (!options.configPath) {
            throw notFound('Provider config', options.providerId);
        }
        if (!existsSync(options.configPath)) {
            mkdirSync(dirname(options.configPath), { recursive: true });
            try {
                writeFileSync(options.configPath, JSON_MCP_SERVERS_STUB, { mode: 0o600, flag: 'wx' });
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
            }
        }
        return { path: options.configPath };
    }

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
