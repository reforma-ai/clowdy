import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import {
    folderNames,
    MCP_SERVER_NAME,
    MCP_TRANSPORTS,
    type McpServerConfig,
    type McpServerEntry,
    type McpServerInput,
    type McpTransport,
    type Project,
    RESERVED_MCP_SERVER_NAME,
} from '@clowdy/protocol';

import { conflict, invalid, notFound } from '../errors';

export const FOLDER_MCP_RELATIVE_PATH = join('.clowdy', '.mcp.json');

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const isTransport = (value: unknown): value is McpTransport =>
    typeof value === 'string' && (MCP_TRANSPORTS as readonly string[]).includes(value);

function serverId(scope: 'global' | 'project', projectId: string | undefined, name: string): string {
    const normalized = name.toLowerCase();
    return scope === 'project' && projectId ? `mcp_prj_${projectId}_${normalized}` : `mcp_global_${normalized}`;
}

function cleanStringMap(raw: unknown): Record<string, string> | undefined {
    if (!isRecord(raw)) return undefined;
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw)) {
        const trimmed = key.trim();
        if (trimmed && typeof value === 'string') out[trimmed] = value;
    }
    return Object.keys(out).length > 0 ? out : undefined;
}

function cleanArgs(raw: unknown): string[] | undefined {
    if (!Array.isArray(raw)) return undefined;
    const args = raw
        .filter((item): item is string => typeof item === 'string')
        .map(arg => arg.trim())
        .filter(Boolean);
    return args.length > 0 ? args : undefined;
}

export function normalizeServer(input: McpServerInput, id: string, enabled: boolean): McpServerConfig {
    const name = input.name.trim();
    if (!MCP_SERVER_NAME.test(name)) {
        throw invalid('Server name may only use letters, digits, _ and -');
    }
    if (name.toLowerCase() === RESERVED_MCP_SERVER_NAME) {
        throw invalid(`The name "${RESERVED_MCP_SERVER_NAME}" is reserved`);
    }

    if (input.transport === 'stdio') {
        const command = input.command?.trim();
        if (!command) {
            throw invalid('Command is required for stdio servers');
        }
        const args = (input.args ?? []).map(arg => arg.trim()).filter(Boolean);
        const env = cleanStringMap(input.env);
        return {
            id,
            name,
            transport: 'stdio',
            enabled,
            command,
            ...(args.length > 0 && { args }),
            ...(env && { env }),
        };
    }

    const url = input.url?.trim();
    if (!url) {
        throw invalid('URL is required for HTTP servers');
    }
    const headers = cleanStringMap(input.headers);
    return {
        id,
        name,
        transport: input.transport,
        enabled,
        url,
        ...(headers && { headers }),
    };
}

function parseEntry(
    name: string,
    raw: unknown,
    id: string,
    sourceLabel: string,
    warnings: string[]
): McpServerConfig | undefined {
    const trimmedName = name.trim();
    if (!MCP_SERVER_NAME.test(trimmedName)) {
        warnings.push(`Ignored invalid MCP server name "${name}" in ${sourceLabel}`);
        return undefined;
    }
    if (trimmedName.toLowerCase() === RESERVED_MCP_SERVER_NAME) {
        warnings.push(`Ignored reserved MCP server name "${trimmedName}" in ${sourceLabel}`);
        return undefined;
    }
    if (!isRecord(raw)) {
        warnings.push(`Ignored invalid configuration for "${trimmedName}" in ${sourceLabel}`);
        return undefined;
    }

    const rawTransport = raw.type ?? raw.transport;
    if (typeof rawTransport === 'string' && rawTransport === 'sse') {
        warnings.push(`Ignored unsupported legacy "sse" transport for "${trimmedName}" in ${sourceLabel}`);
        return undefined;
    }
    const transport: McpTransport = isTransport(rawTransport)
        ? rawTransport
        : typeof raw.url === 'string' && typeof raw.command !== 'string'
          ? 'http'
          : 'stdio';
    const enabled = raw.disabled === true ? false : raw.enabled !== false;

    if (transport === 'stdio') {
        const command = typeof raw.command === 'string' ? raw.command.trim() : '';
        if (!command) {
            warnings.push(`Ignored "${trimmedName}" in ${sourceLabel}: stdio server is missing a command`);
            return undefined;
        }
        const args = cleanArgs(raw.args);
        const env = cleanStringMap(raw.env);
        return {
            id,
            name: trimmedName,
            transport: 'stdio',
            enabled,
            command,
            ...(args && { args }),
            ...(env && { env }),
        };
    }

    const url = typeof raw.url === 'string' ? raw.url.trim() : '';
    if (!url) {
        warnings.push(`Ignored "${trimmedName}" in ${sourceLabel}: ${transport} server is missing a URL`);
        return undefined;
    }
    const headers = cleanStringMap(raw.headers);
    return {
        id,
        name: trimmedName,
        transport,
        enabled,
        url,
        ...(headers && { headers }),
    };
}

function parseServerMap(
    record: Record<string, unknown>,
    makeId: (name: string) => string,
    sourceLabel: string,
    warnings: string[]
): McpServerConfig[] {
    const list: McpServerConfig[] = [];
    const seen = new Set<string>();
    for (const [name, entry] of Object.entries(record)) {
        const parsed = parseEntry(name, entry, makeId(name.trim()), sourceLabel, warnings);
        if (!parsed) continue;
        const lower = parsed.name.toLowerCase();
        if (seen.has(lower)) continue;
        seen.add(lower);
        list.push(parsed);
    }
    return list;
}

function parseLegacyArray(
    items: unknown[],
    makeId: (name: string) => string,
    sourceLabel: string,
    warnings: string[]
): McpServerConfig[] {
    const list: McpServerConfig[] = [];
    const seen = new Set<string>();
    for (const entry of items) {
        if (!isRecord(entry) || typeof entry.name !== 'string') continue;
        const id = typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : makeId(entry.name.trim());
        const parsed = parseEntry(entry.name, entry, id, sourceLabel, warnings);
        if (!parsed) continue;
        const lower = parsed.name.toLowerCase();
        if (seen.has(lower)) continue;
        seen.add(lower);
        list.push(parsed);
    }
    return list;
}

function serializeServerEntry(server: McpServerConfig): Record<string, unknown> {
    const base: Record<string, unknown> =
        server.transport === 'stdio'
            ? {
                  command: server.command,
                  ...(server.args?.length && { args: server.args }),
                  ...(server.env && Object.keys(server.env).length > 0 && { env: server.env }),
              }
            : {
                  type: server.transport,
                  url: server.url,
                  ...(server.headers && Object.keys(server.headers).length > 0 && { headers: server.headers }),
              };
    return server.enabled ? base : { ...base, disabled: true };
}

function serializeServerMap(servers: readonly McpServerConfig[]): Record<string, Record<string, unknown>> {
    return Object.fromEntries(servers.map(server => [server.name, serializeServerEntry(server)]));
}

function readSafeFileInside(root: string, relativePath: string): { text?: string; path: string; warning?: string } {
    const candidate = join(root, relativePath);
    if (!existsSync(candidate)) {
        return { path: candidate };
    }
    try {
        const realRoot = realpathSync(root);
        const realTarget = realpathSync(candidate);
        if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${sep}`)) {
            return { path: candidate, warning: `${relativePath} points outside ${root} and was ignored` };
        }
        const stat = lstatSync(realTarget);
        if (!stat.isFile()) {
            return { path: candidate, warning: `${relativePath} is not a regular file and was ignored` };
        }
        return { path: candidate, text: readFileSync(realTarget, 'utf8') };
    } catch {
        return { path: candidate, warning: `${relativePath} could not be read` };
    }
}

export interface FolderMcpResult {
    entries: McpServerEntry[];
    warnings: string[];
}

/**
 * Reads `<folder>/.clowdy/.mcp.json` across all folders in a Space (`project`).
 * When a run executes in a worktree (`activeWorktree`), reads `.clowdy/.mcp.json` from that worktree first for its folder,
 * falling back to the base checkout folder.
 */
export function readFolderMcpServers(
    project: Project,
    activeWorktree?: { folderId?: string; path: string }
): FolderMcpResult {
    const names = folderNames(project.folders);
    const entries: McpServerEntry[] = [];
    const warnings: string[] = [];

    for (let index = 0; index < project.folders.length; index++) {
        const folder = project.folders[index]!;
        const folderName = names[index];
        const useWorktree =
            activeWorktree &&
            activeWorktree.path !== folder.path &&
            (activeWorktree.folderId === folder.id || (!activeWorktree.folderId && index === 0));

        let read = useWorktree ? readSafeFileInside(activeWorktree.path, FOLDER_MCP_RELATIVE_PATH) : undefined;
        if (!read || (read.text === undefined && !read.warning)) {
            read = readSafeFileInside(folder.path, FOLDER_MCP_RELATIVE_PATH);
        }

        if (read.warning) {
            warnings.push(read.warning);
            continue;
        }
        if (read.text === undefined) continue;

        try {
            const parsed: unknown = JSON.parse(read.text);
            if (!isRecord(parsed)) {
                warnings.push(`${read.path} must contain a JSON object`);
                continue;
            }
            const rawMap = isRecord(parsed.mcpServers) ? parsed.mcpServers : undefined;
            if (!rawMap) continue;
            const list = parseServerMap(
                rawMap,
                name => `mcp_file_${folder.id}_${name.toLowerCase()}`,
                read.path,
                warnings
            );
            for (const server of list) {
                entries.push({
                    ...server,
                    scope: 'project',
                    projectId: project.id,
                    sourceFile: read.path,
                    ...(folderName && { folderName }),
                });
            }
        } catch {
            warnings.push(`${read.path} is not valid JSON`);
        }
    }

    return { entries, warnings };
}

/**
 * Persists Global (`mcpServers`) and per-Space (`projects[projectId].mcpServers`) Clowdy-managed MCP server configurations
 * as plaintext JSON in `<configDir>/.mcp.json` (`~/.clowdy/.mcp.json` by default).
 */
export class McpSettings {
    readonly file: string;

    constructor(configDir: string) {
        this.file = join(configDir, '.mcp.json');
    }

    /** Reads Global and per-Space servers. Unreadable files start empty with a warning. */
    read(): {
        global: McpServerConfig[];
        projects: Record<string, McpServerConfig[]>;
        extra: Record<string, unknown>;
        warnings: string[];
        damaged: boolean;
    } {
        if (!existsSync(this.file)) {
            return { global: [], projects: {}, extra: {}, warnings: [], damaged: false };
        }

        try {
            const parsed: unknown = JSON.parse(readFileSync(this.file, 'utf8'));
            if (!isRecord(parsed)) {
                throw new Error('Root must be a JSON object');
            }

            const warnings: string[] = [];
            let global: McpServerConfig[] = [];
            if (isRecord(parsed.mcpServers)) {
                global = parseServerMap(
                    parsed.mcpServers,
                    name => serverId('global', undefined, name),
                    this.file,
                    warnings
                );
            } else if (Array.isArray(parsed.global)) {
                global = parseLegacyArray(
                    parsed.global,
                    name => serverId('global', undefined, name),
                    this.file,
                    warnings
                );
            }

            const projects: Record<string, McpServerConfig[]> = {};
            if (isRecord(parsed.projects)) {
                for (const [projectId, rawProject] of Object.entries(parsed.projects)) {
                    let list: McpServerConfig[] = [];
                    if (isRecord(rawProject) && isRecord(rawProject.mcpServers)) {
                        list = parseServerMap(
                            rawProject.mcpServers,
                            name => serverId('project', projectId, name),
                            this.file,
                            warnings
                        );
                    } else if (Array.isArray(rawProject)) {
                        list = parseLegacyArray(
                            rawProject,
                            name => serverId('project', projectId, name),
                            this.file,
                            warnings
                        );
                    } else if (isRecord(rawProject)) {
                        list = parseServerMap(
                            rawProject,
                            name => serverId('project', projectId, name),
                            this.file,
                            warnings
                        );
                    }
                    if (list.length > 0) projects[projectId] = list;
                }
            }

            const extra: Record<string, unknown> = {};
            for (const [key, value] of Object.entries(parsed)) {
                if (key !== 'mcpServers' && key !== 'global' && key !== 'projects') {
                    extra[key] = value;
                }
            }

            return { global, projects, extra, warnings, damaged: false };
        } catch {
            return {
                global: [],
                projects: {},
                extra: {},
                warnings: ['.mcp.json cannot be read, so Clowdy MCP servers could not be loaded'],
                damaged: true,
            };
        }
    }

    /** Entries for one scope (`undefined` for global, `projectId` for a Space). */
    list(projectId?: string): { servers: McpServerEntry[]; inheritedCount: number; warnings: string[] } {
        const data = this.read();
        const scope = projectId ? 'project' : 'global';
        const raw = projectId ? (data.projects[projectId] ?? []) : data.global;
        return {
            servers: raw.map(server => ({
                ...server,
                scope,
                ...(projectId && { projectId }),
            })),
            inheritedCount: projectId ? data.global.filter(server => server.enabled).length : 0,
            warnings: data.warnings,
        };
    }

    /** Enabled Global servers merged with optional Space folder `.clowdy/.mcp.json` and Space UI servers. */
    enabledForProject(
        projectId: string,
        folderServers: readonly McpServerConfig[] = [],
        sharedServers: readonly McpServerConfig[] = [],
        includeLocal = true
    ): McpServerConfig[] {
        const data = this.read();
        const byName = new Map<string, McpServerConfig>();
        for (const server of includeLocal ? data.global : []) {
            if (!server.enabled || server.name.toLowerCase() === RESERVED_MCP_SERVER_NAME) continue;
            byName.set(server.name.toLowerCase(), server);
        }
        for (const server of sharedServers) {
            if (!server.enabled || server.name.toLowerCase() === RESERVED_MCP_SERVER_NAME) continue;
            byName.set(server.name.toLowerCase(), server);
        }
        for (const server of folderServers) {
            if (server.name.toLowerCase() === RESERVED_MCP_SERVER_NAME) continue;
            if (!server.enabled) {
                byName.delete(server.name.toLowerCase());
                continue;
            }
            byName.set(server.name.toLowerCase(), server);
        }
        for (const server of includeLocal ? (data.projects[projectId] ?? []) : []) {
            if (!server.enabled || server.name.toLowerCase() === RESERVED_MCP_SERVER_NAME) continue;
            byName.set(server.name.toLowerCase(), server);
        }
        return [...byName.values()];
    }

    upsert(projectId: string | undefined, input: McpServerInput): McpServerEntry {
        const data = this.read();
        const list = projectId ? [...(data.projects[projectId] ?? [])] : [...data.global];
        const existingIndex = input.id ? list.findIndex(item => item.id === input.id) : -1;

        if (input.id && existingIndex === -1) {
            throw notFound('MCP server', input.id);
        }

        const nextName = input.name.trim().toLowerCase();
        if (list.some(item => item.name.toLowerCase() === nextName && item.id !== input.id)) {
            throw conflict(`An MCP server named "${input.name.trim()}" already exists in this scope`);
        }

        const existing = existingIndex >= 0 ? list[existingIndex] : undefined;
        const scope = projectId ? 'project' : 'global';
        const id = serverId(scope, projectId, input.name.trim());
        const enabled = input.enabled ?? existing?.enabled ?? true;
        const normalized = normalizeServer(input, id, enabled);

        if (existingIndex >= 0) {
            list[existingIndex] = normalized;
        } else {
            list.push(normalized);
        }

        if (projectId) {
            data.projects[projectId] = list;
        } else {
            data.global = list;
        }

        this.write(data);

        return {
            ...normalized,
            scope,
            ...(projectId && { projectId }),
        };
    }

    setEnabled(id: string, projectId: string | undefined, enabled: boolean): boolean {
        const data = this.read();
        const list = projectId ? [...(data.projects[projectId] ?? [])] : [...data.global];
        const index = list.findIndex(item => item.id === id);

        if (index === -1) {
            throw notFound('MCP server', id);
        }

        if (list[index].enabled === enabled) {
            return false;
        }

        list[index] = { ...list[index], enabled };

        if (projectId) {
            data.projects[projectId] = list;
        } else {
            data.global = list;
        }

        this.write(data);
        return true;
    }

    remove(id: string, projectId: string | undefined): void {
        const data = this.read();
        const list = projectId ? [...(data.projects[projectId] ?? [])] : [...data.global];
        const next = list.filter(item => item.id !== id);

        if (next.length === list.length) {
            throw notFound('MCP server', id);
        }

        if (projectId) {
            if (next.length > 0) data.projects[projectId] = next;
            else delete data.projects[projectId];
        } else {
            data.global = next;
        }

        this.write(data);
    }

    removeProject(projectId: string): boolean {
        const data = this.read();
        if (!Object.hasOwn(data.projects, projectId)) return false;
        delete data.projects[projectId];
        this.write(data);
        return true;
    }

    private write(data: {
        global: McpServerConfig[];
        projects: Record<string, McpServerConfig[]>;
        extra: Record<string, unknown>;
        damaged: boolean;
    }): void {
        if (data.damaged && existsSync(this.file)) {
            renameSync(this.file, `${this.file}.damaged`);
        }

        const serializedProjects = Object.fromEntries(
            Object.entries(data.projects)
                .filter(([, items]) => items.length > 0)
                .map(([projectId, items]) => [projectId, { mcpServers: serializeServerMap(items) }])
        );

        const next: Record<string, unknown> = {
            ...data.extra,
            mcpServers: serializeServerMap(data.global),
            ...(Object.keys(serializedProjects).length > 0 && { projects: serializedProjects }),
        };

        mkdirSync(dirname(this.file), { recursive: true });
        const temp = `${this.file}.tmp`;
        writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
        renameSync(temp, this.file);
    }
}
