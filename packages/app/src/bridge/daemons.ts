const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,200}$/;

/** Canonical identifier of the daemon running on this computer. */
export const LOCAL_DAEMON_ID = 'local';

/** Builds a canonical daemon identifier for an enrolled machine reached through a backend connection. */
export function enrolledDaemonId(connectionId: string, machineId: string): string {
    if (!SAFE_SEGMENT.test(connectionId) || !SAFE_SEGMENT.test(machineId)) {
        throw new Error('Invalid enrolled daemon identifier');
    }
    return `enrolled:${connectionId}:${machineId}`;
}

/** Parses an enrolled machine daemon identifier, or returns `null`. */
export function parseEnrolledDaemonId(daemonId: string): { connectionId: string; machineId: string } | null {
    if (!daemonId.startsWith('enrolled:')) return null;
    const parts = daemonId.split(':');
    if (parts.length !== 3) return null;
    const [, connectionId, machineId] = parts;
    if (!SAFE_SEGMENT.test(connectionId ?? '') || !SAFE_SEGMENT.test(machineId ?? '')) return null;
    return { connectionId: connectionId!, machineId: machineId! };
}

/** True when `value` is a syntactically valid daemon identifier (`local` or `enrolled:*`). */
export function isValidDaemonId(value: unknown): value is string {
    return typeof value === 'string' && (value === LOCAL_DAEMON_ID || parseEnrolledDaemonId(value) !== null);
}
