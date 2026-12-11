/** Explicit initial workspace surface. Adding a route requires policy review on both peers. */
export type BackendWorkspaceOperation = 'health' | 'snapshot' | 'events' | 'terminal-stream';
export type BackendWorkspaceTransport = 'http' | 'sse' | 'websocket';
export interface BackendWorkspaceRoute {
    operation: BackendWorkspaceOperation;
    transport: BackendWorkspaceTransport;
    /** Canonical relative daemon target, never a destination URL. */
    target: string;
}

/** The live read-only pilot; broader route classification does not advertise support. */
export type BackendWorkspacePilotOperation = 'health' | 'snapshot';
export interface BackendWorkspacePilotSession {
    id: string;
    backendId: string;
    machineId: string;
    userId: string;
    expiresAt: number;
    operations: BackendWorkspacePilotOperation[];
}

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
    if (method !== 'GET' || typeof target !== 'string' || target.length > 4096) return null;
    // Validate before URL parsing, which normalizes dot segments and backslashes.
    if (!target.startsWith('/v1/') || /[\\#\s]/.test(target) || target.includes('//')) return null;
    const [path, query = ''] = target.split('?');
    if (!path || target.split('?').length > 2 || /%|(?:^|\/)\.{1,2}(?:\/|$)/.test(path)) return null;
    const params = new URLSearchParams(query);
    let operation: BackendWorkspaceOperation;
    let expected: BackendWorkspaceTransport;
    if (path === '/v1/health' || path === '/v1/snapshot') {
        if (query) return null;
        operation = path === '/v1/health' ? 'health' : 'snapshot';
        expected = 'http';
    } else if (path === '/v1/events') {
        const seen = new Set<string>();
        for (const [key, value] of params) {
            if (seen.has(key)) return null;
            seen.add(key);
            if (key === 'cursor') {
                if (!/^\d{1,16}$/.test(value) || !Number.isSafeInteger(Number(value))) return null;
            } else if (key === 'projectId') {
                if (!/^[A-Za-z0-9_-]{1,200}$/.test(value)) return null;
            } else return null;
        }
        operation = 'events';
        expected = 'sse';
    } else if (/^\/v1\/terminals\/[A-Za-z0-9_-]{1,200}\/stream$/.test(path)) {
        if (query) return null;
        operation = 'terminal-stream';
        expected = 'websocket';
    } else return null;
    return transport === expected ? { operation, transport: expected, target } : null;
}
