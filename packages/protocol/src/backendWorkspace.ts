/** Explicit workspace surface. Adding a route requires policy review on both peers. */
export type BackendWorkspaceOperation =
    | 'health'
    | 'snapshot'
    | 'events'
    | 'fs-list'
    | 'fs-read'
    | 'fs-write'
    | 'fs-watch'
    | 'terminal-stream';
export type BackendWorkspaceTransport = 'http' | 'sse' | 'websocket';
export type BackendWorkspaceMethod = 'GET' | 'PUT';
export interface BackendWorkspaceRoute {
    operation: BackendWorkspaceOperation;
    transport: BackendWorkspaceTransport;
    method: BackendWorkspaceMethod;
    /** Canonical relative daemon target, never a destination URL. */
    target: string;
}

/**
 * The operations an enrolled worker serves today, in its `ready` order. The route policy below recognizes more
 * (`terminal-stream`): recognition alone never advertises or admits an operation.
 */
export const BACKEND_WORKSPACE_LIVE_OPERATIONS = [
    'health',
    'snapshot',
    'events',
    'fs-list',
    'fs-read',
    'fs-write',
    'fs-watch',
] as const satisfies readonly BackendWorkspaceOperation[];
export type BackendWorkspaceLiveOperation = (typeof BACKEND_WORKSPACE_LIVE_OPERATIONS)[number];

/** A session lasts this long unless renewed; expiry closes its open streams. */
export const BACKEND_WORKSPACE_SESSION_TTL_MS = 30_000;
/** The largest file body a remote `fs-write` carries; the native daemon's own limit is higher. */
export const MAX_BACKEND_WORKSPACE_WRITE_BYTES = 8 * 1024 * 1024;

/**
 * A workspace session on one enrolled machine, bound to the credential that opened it. Requests go to
 * `/v1/workspace-sessions/:id/<native target without /v1/>`, e.g. `/v1/workspace-sessions/:id/events?cursor=4`.
 */
export interface BackendWorkspaceSession {
    id: string;
    backendId: string;
    machineId: string;
    userId: string;
    expiresAt: number;
    operations: BackendWorkspaceLiveOperation[];
}

const ID = /^[A-Za-z0-9_-]{1,200}$/;

/** A folder-relative path as the native file routes take it; the daemon still judges links and the folder boundary. */
function relativePath(value: string): boolean {
    if (value === '') return true;
    if (value.length > 4096 || value.startsWith('/') || value.endsWith('/') || value.includes('\\')) return false;
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses
    if (/[\u0000-\u001f\u007f]/.test(value)) return false;
    return value.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..');
}

/** Unique keys from an allowed set, each value checked; anything else fails closed. */
function queryOf(query: string, allowed: Record<string, (value: string) => boolean>): Map<string, string> | null {
    const params = new Map<string, string>();
    for (const [key, value] of new URLSearchParams(query)) {
        const check = Object.hasOwn(allowed, key) ? allowed[key] : undefined;
        if (!check || params.has(key) || !check(value)) return null;
        params.set(key, value);
    }
    return params;
}

const cursor = (value: string) => /^\d{1,16}$/.test(value) && Number.isSafeInteger(Number(value));

/**
 * Shared backend/worker boundary, not an authorization check or an advertised live capability.
 * Callers must additionally authenticate and authorize the current machine session.
 * Unknown routes, methods, query keys and transport mismatches fail closed.
 */
export function classifyBackendWorkspaceRoute(
    method: unknown,
    target: unknown,
    transport: unknown
): BackendWorkspaceRoute | null {
    if ((method !== 'GET' && method !== 'PUT') || typeof target !== 'string' || target.length > 4096) return null;
    // Validate before URL parsing, which normalizes dot segments and backslashes.
    if (!target.startsWith('/v1/') || /[\\#\s]/.test(target) || target.includes('//')) return null;
    const [path, query = ''] = target.split('?');
    if (!path || target.split('?').length > 2 || /%|(?:^|\/)\.{1,2}(?:\/|$)/.test(path)) return null;
    let operation: BackendWorkspaceOperation;
    let expected: BackendWorkspaceTransport;
    let write = false;
    const fs = /^\/v1\/projects\/([^/]+)\/fs\/(list|file|watch)$/.exec(path);
    if (path === '/v1/health' || path === '/v1/snapshot') {
        if (query) return null;
        operation = path === '/v1/health' ? 'health' : 'snapshot';
        expected = 'http';
    } else if (path === '/v1/events') {
        if (!queryOf(query, { cursor, projectId: v => ID.test(v) })) return null;
        operation = 'events';
        expected = 'sse';
    } else if (fs && ID.test(fs[1]!)) {
        const kind = fs[2];
        const params = queryOf(query, {
            folderId: v => ID.test(v),
            workspaceId: v => ID.test(v),
            ...(kind !== 'watch' && { path: relativePath }),
            ...(kind === 'list' && { depth: v => /^\d{1,3}$/.test(v) }),
        });
        if (!params?.has('folderId') || (kind === 'file' && !params.get('path'))) return null;
        write = kind === 'file' && method === 'PUT';
        operation = kind === 'list' ? 'fs-list' : kind === 'watch' ? 'fs-watch' : write ? 'fs-write' : 'fs-read';
        expected = kind === 'watch' ? 'sse' : 'http';
    } else if (/^\/v1\/terminals\/[A-Za-z0-9_-]{1,200}\/stream$/.test(path)) {
        if (query) return null;
        operation = 'terminal-stream';
        expected = 'websocket';
    } else return null;
    if (method === 'PUT' && !write) return null;
    return transport === expected ? { operation, transport: expected, method, target } : null;
}
