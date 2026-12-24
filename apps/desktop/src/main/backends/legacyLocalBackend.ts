import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { BACKEND_PROTOCOL_VERSION, type BackendIdentity, backendDataDir, PROTOCOL_HEADER } from '@clowdy/protocol';

import { parseJsonObject, probeLoopbackJson } from '../localProcess';

const STOP_PROBE_TIMEOUT_MS = 800;

/**
 * Stops any orphaned detached local backend left running from an older Desktop build after verifying its identity.
 */
export async function stopLegacyLocalBackend(
    env: NodeJS.ProcessEnv = process.env,
    log: (message: string) => void = () => undefined
): Promise<void> {
    const dir = backendDataDir({ env, platform: process.platform, home: homedir() });
    let rawEndpoint: string;
    let rawCredentials: string;
    try {
        [rawEndpoint, rawCredentials] = await Promise.all([
            readFile(path.join(dir, 'endpoint.json'), 'utf8'),
            readFile(path.join(dir, 'local-credentials.json'), 'utf8'),
        ]);
    } catch {
        return;
    }

    const endpoint = parseJsonObject(rawEndpoint);
    const credentials = parseJsonObject(rawCredentials);
    if (!endpoint || !credentials) return;

    const pid = endpoint.pid;
    const port = endpoint.port;
    const backendId = endpoint.backendId;
    const token = credentials.token;
    if (
        typeof pid !== 'number' ||
        !Number.isInteger(pid) ||
        pid <= 0 ||
        typeof port !== 'number' ||
        !Number.isInteger(port) ||
        port <= 0 ||
        port > 65535 ||
        typeof backendId !== 'string' ||
        typeof token !== 'string'
    )
        return;

    const identity = await probeLoopbackJson<BackendIdentity>({
        port,
        path: '/v1/identity',
        headers: {
            authorization: `Bearer ${token}`,
            [PROTOCOL_HEADER]: String(BACKEND_PROTOCOL_VERSION),
        },
        timeoutMs: STOP_PROBE_TIMEOUT_MS,
    });
    if (!identity || identity.backendId !== backendId) return;

    try {
        process.kill(pid, 'SIGTERM');
        log(`Stopped orphaned local backend (pid ${pid})`);
    } catch {
        // Already exited.
    }
}
