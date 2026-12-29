import { CommandError } from '../../errors';
import { BackendMcpClient, backendLinkOf } from '../client';

import type { BackendRuntimeMcpServer, McpServerEntry } from '@clowdy/protocol';
import type { BackendTaskLink } from '../client';
import type { MemoryExecution } from './memory';

/** Shared MCP reads must not noticeably delay a turn when a backend is unavailable. */
export const SHARED_MCP_TIMEOUT_MS = 1500;
export const SHARED_MCP_RETRY_AFTER_MS = 30_000;

interface CachedServers<T> {
    generation?: string;
    servers: T[];
    failedAt?: number;
}

// Runtime secrets stay in process memory. Catalog and runtime never share a cache entry.
const runtimeCache = new Map<string, CachedServers<BackendRuntimeMcpServer>>();
const catalogCache = new Map<string, CachedServers<McpServerEntry>>();

function targetOf(dataDir: string, projectId: string, execution: MemoryExecution): BackendTaskLink | undefined {
    try {
        const link = backendLinkOf(dataDir, projectId);
        if (!link) return undefined;
        if (execution.ownerUserId && execution.ownerBackendId !== link.backendId) return undefined;
        return link;
    } catch {
        return undefined;
    }
}

async function readShared<T>(
    cache: Map<string, CachedServers<T>>,
    dataDir: string,
    projectId: string,
    execution: MemoryExecution,
    read: (client: BackendMcpClient, link: BackendTaskLink) => Promise<T[]>
): Promise<T[]> {
    const link = targetOf(dataDir, projectId, execution);
    if (!link) return [];
    const key = JSON.stringify([dataDir, link.backendId, link.spaceId, execution.ownerUserId ?? '']);
    let generation: string | undefined;
    try {
        generation = link.backendId ? link.store?.membershipGeneration(link.backendId) : undefined;
    } catch {
        cache.delete(key);
        return [];
    }
    let saved = cache.get(key);
    if (saved?.generation !== generation) {
        cache.delete(key);
        saved = undefined;
    }
    if (saved?.failedAt !== undefined && Date.now() - saved.failedAt < SHARED_MCP_RETRY_AFTER_MS) {
        return structuredClone(saved.servers);
    }
    try {
        const servers = await read(new BackendMcpClient(link, execution), link);
        cache.set(key, { generation, servers: structuredClone(servers) });
        return servers;
    } catch (error) {
        // A positive denial is never replaced by stale authorization or stale decrypted secrets.
        const servers = error instanceof CommandError && error.code === 'unauthorized' ? [] : (saved?.servers ?? []);
        cache.set(key, { generation, servers, failedAt: Date.now() });
        return structuredClone(servers);
    }
}

/** Last-good authorized runtime configs, or none when the backend cannot be reached for the first time. */
export function fetchSharedMcpRuntime(
    dataDir: string,
    projectId: string,
    execution: MemoryExecution = {}
): Promise<BackendRuntimeMcpServer[]> {
    return readShared(runtimeCache, dataDir, projectId, execution, async client => {
        const response = await client.runtime(SHARED_MCP_TIMEOUT_MS);
        if (!Array.isArray(response.servers)) throw new Error('No shared MCP servers in the answer');
        return response.servers.map(server => ({ ...server, id: `mcp_org_${server.id}` }));
    });
}

/** Metadata only. Explicitly copy public fields so catalog entries never carry decrypted runtime secrets. */
export async function fetchSharedMcpCatalog(
    dataDir: string,
    projectId: string,
    execution: MemoryExecution = {}
): Promise<McpServerEntry[]> {
    const servers = await readShared(catalogCache, dataDir, projectId, execution, async (client, link) => {
        const response = await client.catalog(SHARED_MCP_TIMEOUT_MS);
        if (!Array.isArray(response.servers)) throw new Error('No shared MCP servers in the answer');
        return response.servers.map(server => ({
            id: `mcp_org_${server.id}`,
            name: server.name,
            transport: server.transport,
            enabled: server.enabled && server.accountEnabled && server.canUse,
            command: server.command,
            args: server.args,
            url: server.url,
            scope: 'project',
            shared: {
                backendId: link.backendId!,
                teamId: server.teamId,
                teamName: response.teamName,
                spaceId: server.spaceId,
                serverId: server.id,
                level: server.spaceId === null ? 'organization' : 'space',
                canManage: server.canManage,
                accountEnabled: server.accountEnabled,
                hasBearerToken: server.hasBearerToken,
                headerNames: server.headerNames,
                envKeys: server.envKeys,
                access: server.access,
            },
        }));
    });
    return servers.map(server => ({ ...server, projectId }));
}
