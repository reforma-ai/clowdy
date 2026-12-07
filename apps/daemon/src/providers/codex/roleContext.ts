import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { MCP_SERVER_NAME } from '@clowdy/protocol';

import { BRIDGE_SERVER_NAME } from '../../engine/acp/bridge';

import type { RoleContextAdapter } from '../../engine/acp/catalog';

type Env = Readonly<Record<string, string | undefined>>;
type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The MCP servers of the person's own Codex configuration (`$CODEX_HOME/config.toml`, `~/.codex` by default), by name. Only these can be turned off for a
 * session: Codex 0.174 refuses to start on `mcp_servers.<name>.enabled` for a name no configuration file defines ("invalid transport", checked with
 * `codex -c mcp_servers.<name>.enabled=false mcp list` on 2026-12-07), and that includes the servers its plugins bring. A file that is not there names
 * none; one that cannot be read or parsed throws.
 */
export function codexConfigServers(env: Env): string[] {
    const home = env.CODEX_HOME || join(env.HOME || env.USERPROFILE || homedir(), '.codex');
    let text: string;
    try {
        text = readFileSync(join(home, 'config.toml'), 'utf8');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
    }
    const servers = (Bun.TOML.parse(text) as Json).mcp_servers;
    if (!isObject(servers)) return [];
    return Object.keys(servers)
        .filter(name => MCP_SERVER_NAME.test(name) && isObject(servers[name]))
        .sort();
}

/**
 * The `skills` and `mcp_servers` keys of a `CODEX_CONFIG` as tables, with any dotted keys under them (`skills.include_instructions`) folded in, so what
 * this adds is one table each: Codex applies the keys of the override one after another, and a table written after a dotted key of the same name would
 * replace it. The adapter folds `mcp_servers` the same way (`expandConfigTables` of `codex-acp@2.8.0`).
 */
function folded(config: Json, table: string): { rest: Json; value: Json } {
    const value: Json = isObject(config[table]) ? { ...(config[table] as Json) } : {};
    const rest: Json = {};
    for (const [key, item] of Object.entries(config)) {
        if (key === table) continue;
        if (!key.startsWith(`${table}.`)) {
            rest[key] = item;
            continue;
        }
        const path = key.slice(table.length + 1).split('.');
        const field = path.pop()!;
        let parent = value;
        for (const part of path) {
            parent[part] = isObject(parent[part]) ? { ...(parent[part] as Json) } : {};
            parent = parent[part] as Json;
        }
        parent[field] = item;
    }
    return { rest, value };
}

/**
 * Codex: a role's choice goes into `CODEX_CONFIG`, the per-session override `codex-acp@2.8.0` reads, on top of what the settings and the person's own
 * variable already put there. `skills.include_instructions = false` leaves the skill list out of the model's instructions (measured: about 5,300 fewer
 * input tokens on a first turn, `controlled-baseline.md`); the skills stay on disk and enabled. A server selection turns `enabled` off for each server
 * of the person's configuration file that is not kept; the runtime's own server comes from the session request and is never one of them. Nothing here
 * touches the sandbox, approvals or any other setting.
 */
export const codexRoleContext: RoleContextAdapter = {
    skillCatalog: true,
    mcpServers: 'select',
    servers: codexConfigServers,
    note: 'Only servers in your user config.toml with names using letters, numbers, hyphens or underscores can be selected. Other names and servers from CODEX_CONFIG, plugins or project configuration stay unchanged.',
    apply(start, context, env) {
        const raw = env.CODEX_CONFIG;
        let config: unknown = {};
        if (raw !== undefined && raw.trim() !== '') {
            try {
                config = JSON.parse(raw);
            } catch {
                config = undefined;
            }
        }
        if (!isObject(config)) {
            return {
                refused:
                    'CODEX_CONFIG is not a JSON object, so Codex cannot take this chat’s context choices and the turn was not started',
            };
        }
        let next: Json = config;
        if (context.skillCatalog === false) {
            const skills = folded(next, 'skills');
            next = { ...skills.rest, skills: { ...skills.value, include_instructions: false } };
        }
        if (context.mcpServers) {
            let configured: string[];
            try {
                configured = codexConfigServers(env);
            } catch {
                return {
                    refused:
                        'Codex’s config.toml cannot be read, so the MCP servers this chat’s role keeps cannot be chosen and the turn was not started',
                };
            }
            const kept = new Set(context.mcpServers);
            const off = configured.filter(name => !kept.has(name) && name !== BRIDGE_SERVER_NAME);
            if (off.length) {
                const servers = folded(next, 'mcp_servers');
                const value = { ...servers.value };
                for (const name of off) value[name] = { ...(isObject(value[name]) ? value[name] : {}), enabled: false };
                next = { ...servers.rest, mcp_servers: value };
            }
        }
        return { ...start, env: { ...start.env, CODEX_CONFIG: JSON.stringify(next) } };
    },
};
