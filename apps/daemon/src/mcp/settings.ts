import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
    MCP_SERVER_NAME,
    MCP_TRANSPORTS,
    type McpServerConfig,
    type McpServerEntry,
    type McpServerInput,
    RESERVED_MCP_SERVER_NAME,
} from '@clowdy/protocol';
import { z } from 'zod';

import { SecretBox } from '../engine/acp/secretBox';
import { conflict, invalid, notFound } from '../errors';

const stringMapSchema = z.record(z.string(), z.string());

const storedServerSchema = z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    transport: z.enum(MCP_TRANSPORTS),
    enabled: z.boolean(),
    command: z.string().optional(),
    args: z.array(z.string()).optional(),
    env: stringMapSchema.optional(),
    url: z.string().optional(),
    headers: stringMapSchema.optional(),
});

const fileSchema = z.object({
    global: z.array(storedServerSchema).default([]),
    projects: z.record(z.string(), z.array(storedServerSchema)).default({}),
});

type StoredServer = z.infer<typeof storedServerSchema>;
type StoredData = z.infer<typeof fileSchema>;

function normalizeServer(input: McpServerInput, id: string, enabled: boolean): McpServerConfig {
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
        const env = cleanMap(input.env);
        return {
            id,
            name,
            transport: 'stdio',
            enabled,
            command,
            ...(args.length > 0 && { args }),
            ...(Object.keys(env).length > 0 && { env }),
        };
    }

    const url = input.url?.trim();
    if (!url) {
        throw invalid('URL is required for HTTP and SSE servers');
    }
    const headers = cleanMap(input.headers);
    return {
        id,
        name,
        transport: input.transport,
        enabled,
        url,
        ...(Object.keys(headers).length > 0 && { headers }),
    };
}

function cleanMap(record: Record<string, string> | undefined): Record<string, string> {
    if (!record) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(record)) {
        const trimmed = key.trim();
        if (trimmed) out[trimmed] = value;
    }
    return out;
}

function sealMap(record: Record<string, string> | undefined, box: SecretBox): Record<string, string> | undefined {
    if (!record || Object.keys(record).length === 0) return undefined;
    return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, box.seal(value)]));
}

function openMap(
    record: Record<string, string> | undefined,
    box: SecretBox,
    serverName: string,
    warnings: string[]
): Record<string, string> | undefined {
    if (!record || Object.keys(record).length === 0) return undefined;
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(record)) {
        const opened = box.open(value);
        if (opened === undefined) {
            warnings.push(`"${serverName}" has a value for ${key} that could not be unlocked; save it again`);
        } else {
            out[key] = opened;
        }
    }
    return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Persists Global and per-Space Clowdy-managed MCP server configurations in `<dataDir>/mcp.json`,
 * sealing `env` and `headers` values with `SecretBox` (`<dataDir>/mcp.key`).
 */
export class McpSettings {
    private readonly file: string;
    private readonly box: SecretBox;

    constructor(dataDir: string) {
        this.file = join(dataDir, 'mcp.json');
        this.box = new SecretBox(join(dataDir, 'mcp.key'));
    }

    /** Reads Global and per-Space servers. Unreadable files start empty with a warning. */
    read(): {
        global: McpServerConfig[];
        projects: Record<string, McpServerConfig[]>;
        warnings: string[];
        damaged: boolean;
    } {
        if (!existsSync(this.file)) {
            return { global: [], projects: {}, warnings: [], damaged: false };
        }

        try {
            const parsed = fileSchema.parse(JSON.parse(readFileSync(this.file, 'utf8')));
            const warnings: string[] = [];
            const openList = (items: StoredServer[]): McpServerConfig[] =>
                items.map(item => ({
                    ...item,
                    ...(item.env && { env: openMap(item.env, this.box, item.name, warnings) }),
                    ...(item.headers && { headers: openMap(item.headers, this.box, item.name, warnings) }),
                }));

            const projects: Record<string, McpServerConfig[]> = {};
            for (const [projectId, items] of Object.entries(parsed.projects)) {
                if (items.length > 0) projects[projectId] = openList(items);
            }

            return {
                global: openList(parsed.global),
                projects,
                warnings,
                damaged: false,
            };
        } catch {
            return {
                global: [],
                projects: {},
                warnings: ['mcp.json in the data folder cannot be read, so Clowdy MCP servers could not be loaded'],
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

    /** Enabled Global servers merged with enabled Space servers (Space overrides Global by name). */
    enabledForProject(projectId: string): McpServerConfig[] {
        const data = this.read();
        const byName = new Map<string, McpServerConfig>();
        for (const server of data.global) {
            if (!server.enabled || server.name.toLowerCase() === RESERVED_MCP_SERVER_NAME) continue;
            byName.set(server.name.toLowerCase(), server);
        }
        for (const server of data.projects[projectId] ?? []) {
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
        const id = existing?.id ?? `mcp_${randomUUID()}`;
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
            scope: projectId ? 'project' : 'global',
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
        damaged: boolean;
    }): void {
        if (data.damaged && existsSync(this.file)) {
            renameSync(this.file, `${this.file}.damaged`);
        }

        const sealList = (items: McpServerConfig[]): StoredServer[] =>
            items.map(item => ({
                ...item,
                ...(item.env && { env: sealMap(item.env, this.box) }),
                ...(item.headers && { headers: sealMap(item.headers, this.box) }),
            }));

        const sealed: StoredData = {
            global: sealList(data.global),
            projects: Object.fromEntries(
                Object.entries(data.projects)
                    .filter(([, items]) => items.length > 0)
                    .map(([projectId, items]) => [projectId, sealList(items)])
            ),
        };

        mkdirSync(dirname(this.file), { recursive: true });
        const temp = `${this.file}.tmp`;
        writeFileSync(temp, `${JSON.stringify(sealed, null, 2)}\n`, { mode: 0o600 });
        renameSync(temp, this.file);
    }
}
