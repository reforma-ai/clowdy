import { existsSync } from 'node:fs';
import { request } from 'node:http';
import { homedir } from 'node:os';
import path from 'node:path';
import { BACKEND_PROTOCOL_VERSION, type BackendIdentity, backendDataDir, PROTOCOL_HEADER } from '@clowdy/protocol';

import { type DaemonExit, type DaemonHost, type DaemonLaunch, nodeHost } from '../daemonHost';

import type { BackendResponse } from '../../shared/backends';
import type { BackendCall } from './client';

const START_TIMEOUT_MS = 15_000;
const POLL_INTERVAL_MS = 100;
/** After a launched backend exits (typically because another one holds the lock), how long to wait for that other one. */
const EXIT_GRACE_MS = 3000;
export const PROBE_TIMEOUT_MS = 800;
const MAX_IDENTITY_BYTES = 8192;

/** `endpoint.json`: where the running local backend listens. */
export interface BackendEndpoint {
    backendId: string;
    port: number;
    url: string;
    pid: number;
}

/** What the app needs of `local-credentials.json`: the member credential of the person this computer acts as. Never the admin one. */
export interface LocalCredentials {
    token: string;
    userId: string;
    userName: string | null;
}

export interface LocalBackendRuntime {
    bun: string;
    /** The daemon's entry (`src/main.ts` of a checkout, `main.js` of a bundle); the backend's is beside it. */
    daemonEntry: string;
}

/** Everything `ensureLocalBackend` needs from the machine, so tests can replace it. */
export interface BackendHost extends Pick<DaemonHost, 'readText' | 'readLogTail' | 'alive' | 'sleep' | 'now'> {
    exists(file: string): boolean;
    /** `GET /v1/identity` with the member credential, or `undefined` for any failure. */
    probe(endpoint: BackendEndpoint, token: string): Promise<BackendIdentity | undefined>;
    /** Starts the backend detached from the app. Settles when that process ends. */
    launch(launch: DaemonLaunch): Promise<DaemonExit>;
}

export interface LocalBackendContext {
    host: BackendHost;
    env: NodeJS.ProcessEnv;
    dataDir: string;
    /** Absent when this app has no daemon runtime (a bare run): the local backend is unavailable, one already running is still found. */
    runtime?: LocalBackendRuntime;
}

export type LocalBackendResult =
    | { kind: 'running'; endpoint: BackendEndpoint; credentials: LocalCredentials; launched: boolean }
    | { kind: 'unavailable'; detail: string }
    | { kind: 'failed'; detail: string };

function parseJson(text: string | undefined): Record<string, unknown> | undefined {
    if (text === undefined) return undefined;

    try {
        const value: unknown = JSON.parse(text);

        return typeof value === 'object' && value !== null && !Array.isArray(value)
            ? (value as Record<string, unknown>)
            : undefined;
    } catch {
        return undefined;
    }
}

const isPort = (value: unknown): value is number =>
    Number.isInteger(value) && (value as number) > 0 && (value as number) <= 65535;

/** The contents of `endpoint.json`; a loopback address only, since this app starts the backend itself. */
export function parseEndpoint(text: string | undefined): BackendEndpoint | undefined {
    const raw = parseJson(text);

    if (!raw) return undefined;

    const { backendId, port, url, pid } = raw;

    if (
        typeof backendId !== 'string' ||
        backendId === '' ||
        !isPort(port) ||
        typeof url !== 'string' ||
        !Number.isInteger(pid) ||
        (pid as number) <= 0
    ) {
        return undefined;
    }

    if (!new RegExp(`^http://(127\\.0\\.0\\.1|localhost|\\[::1\\]):${port}$`).test(url)) return undefined;

    return { backendId, port, url, pid: pid as number };
}

/** The member credential of `local-credentials.json`. The administrative one is read by nobody here. */
export function parseLocalCredentials(text: string | undefined): LocalCredentials | undefined {
    const raw = parseJson(text);

    if (!raw) return undefined;

    const client = raw.client as { token?: unknown; principal?: { kind?: unknown; userId?: unknown } } | undefined;
    const user = raw.user as { id?: unknown; name?: unknown } | undefined;

    if (
        typeof client?.token !== 'string' ||
        !/^[A-Za-z0-9_-]{20,200}$/.test(client.token) ||
        client.principal?.kind !== 'client' ||
        typeof client.principal.userId !== 'string'
    ) {
        return undefined;
    }

    return {
        token: client.token,
        userId: client.principal.userId,
        userName: typeof user?.name === 'string' && user.id === client.principal.userId ? user.name : null,
    };
}

export function currentBackendContext(runtime?: LocalBackendRuntime): LocalBackendContext {
    const { platform, env } = process;

    return { host: nodeBackendHost, env, dataDir: backendDataDir({ platform, home: homedir(), env }), runtime };
}

/** The backend's entry beside the daemon's: `backend.js` beside a bundle's `main.js`, `backend/main.ts` beside a checkout's `main.ts`. */
export function backendEntry(daemonEntry: string): string {
    const dir = path.dirname(daemonEntry);

    return path.basename(daemonEntry) === 'main.js'
        ? path.join(dir, 'backend.js')
        : path.join(dir, 'backend', 'main.ts');
}

/** The environment of the backend: the app's own minus what only makes sense inside Electron, with the data folder pinned. */
export function backendEnvironment(env: NodeJS.ProcessEnv, dataDir: string): Record<string, string> {
    const result: Record<string, string> = {};

    for (const [name, value] of Object.entries(env)) {
        const upper = name.toUpperCase();

        // The daemon's data folder and port are not the backend's; its address and TLS settings come from its own variables only.
        if (
            value !== undefined &&
            !upper.startsWith('ELECTRON_') &&
            !['CHROME_DESKTOP', 'CHROME_CRASHPAD_PIPE_NAME'].includes(upper)
        )
            result[name] = value;
    }

    result.CLOWDY_BACKEND_DATA_DIR = dataDir;
    // The backend of this app serves this computer only.
    delete result.CLOWDY_BACKEND_HOST;
    delete result.CLOWDY_BACKEND_TLS_CERT;
    delete result.CLOWDY_BACKEND_TLS_KEY;
    delete result.CLOWDY_BACKEND_ALLOWED_HOSTS;

    return result;
}

/** The backend `endpoint.json` names, when that very process answers with the member credential. */
export async function findRunningBackend({
    host,
    dataDir,
}: Pick<LocalBackendContext, 'host' | 'dataDir'>): Promise<
    { endpoint: BackendEndpoint; credentials: LocalCredentials } | undefined
> {
    const endpoint = parseEndpoint(await host.readText(path.join(dataDir, 'endpoint.json')));

    if (!endpoint || !host.alive(endpoint.pid)) return undefined;

    const credentials = parseLocalCredentials(await host.readText(path.join(dataDir, 'local-credentials.json')));

    if (!credentials) return undefined;

    const identity = await host.probe(endpoint, credentials.token);

    return identity?.backendId === endpoint.backendId && identity.principal.kind === 'client'
        ? { endpoint, credentials }
        : undefined;
}

/**
 * Finds the local backend of this data folder, or starts one detached from the app (it keeps running when the app quits) and
 * waits for it. Two apps starting together end with one backend: its own lock makes the loser exit, and the loser then finds
 * the winner. Never throws: the window does not wait for the backend.
 */
export async function ensureLocalBackend(context: LocalBackendContext): Promise<LocalBackendResult> {
    const { host, env, dataDir, runtime } = context;
    const running = await findRunningBackend(context);

    if (running) return { kind: 'running', ...running, launched: false };

    if (!runtime) return { kind: 'unavailable', detail: 'This build does not include the local backend' };

    const entry = backendEntry(runtime.daemonEntry);

    if (!host.exists(entry)) return { kind: 'unavailable', detail: 'This version has no local backend yet' };

    const logPath = path.join(dataDir, 'backend.log');
    const failure = async (message: string): Promise<LocalBackendResult> => {
        const tail = (await host.readLogTail(logPath)).trimEnd().split(/\r?\n/).slice(-3).join(' ').slice(0, 300);

        return { kind: 'failed', detail: tail ? `${message}: ${tail}` : message };
    };
    let exited: Promise<DaemonExit>;

    try {
        exited = host.launch({
            bun: runtime.bun,
            entry,
            cwd: path.dirname(path.dirname(runtime.daemonEntry)),
            env: backendEnvironment(env, dataDir),
            logPath,
        });
    } catch (error) {
        return failure(`The backend could not be started (${error instanceof Error ? error.message : String(error)})`);
    }

    let deadline = host.now() + START_TIMEOUT_MS;
    let exit: DaemonExit | undefined;

    void exited.then(result => {
        exit = result;
        // A process that never started cannot have lost the race for the lock.
        deadline = Math.min(deadline, host.now() + (result.error ? 0 : EXIT_GRACE_MS));
    });

    while (host.now() < deadline) {
        const found = await findRunningBackend(context);

        if (found) return { kind: 'running', ...found, launched: true };

        await host.sleep(POLL_INTERVAL_MS);
    }

    return failure(
        exit
            ? exit.error
                ? `The backend could not be started (${exit.error})`
                : `The backend exited with code ${exit.code}`
            : `The backend did not answer within ${START_TIMEOUT_MS / 1000} seconds`
    );
}

/** `GET /v1/identity` of the backend on a loopback port, over plain `node:http` (no system proxy). `undefined` for any failure. */
export function probeIdentity(endpoint: BackendEndpoint, token: string): Promise<BackendIdentity | undefined> {
    return new Promise(resolve => {
        const req = request(
            {
                host: '127.0.0.1',
                port: endpoint.port,
                path: '/v1/identity',
                agent: false,
                headers: {
                    authorization: `Bearer ${token}`,
                    'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
                },
                signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
            },
            response => {
                if (response.statusCode !== 200) {
                    response.resume();
                    resolve(undefined);

                    return;
                }

                let body = '';

                response.setEncoding('utf8');
                response.on('data', (chunk: string) => {
                    body += chunk;

                    if (body.length > MAX_IDENTITY_BYTES) req.destroy();
                });
                response.on('end', () => {
                    const raw = parseJson(body);
                    const principal = raw?.principal as { kind?: unknown } | undefined;

                    resolve(
                        raw && typeof raw.backendId === 'string' && typeof principal?.kind === 'string'
                            ? (raw as unknown as BackendIdentity)
                            : undefined
                    );
                });
                response.on('close', () => resolve(undefined));
            }
        );

        req.on('error', () => resolve(undefined));
        req.end();
    });
}

export const nodeBackendHost: BackendHost = {
    readText: nodeHost.readText,
    readLogTail: nodeHost.readLogTail,
    alive: nodeHost.alive,
    sleep: nodeHost.sleep,
    now: nodeHost.now,
    exists: file => existsSync(file),
    probe: probeIdentity,
    launch: nodeHost.launch,
};

/** One request to the daemon's own API, with its token. */
export type DaemonCall = (method: string, path: string, body?: unknown) => Promise<{ status: number; body: unknown }>;

export interface LocalPairingDeps {
    endpoint: BackendEndpoint;
    /** A call to the backend with the member credential. */
    backend: (call: BackendCall) => Promise<BackendResponse>;
    daemon: DaemonCall;
    /** The name of this computer. */
    name: string;
}

export type LocalPairingResult = { kind: 'current' | 'paired' } | { kind: 'failed'; detail: string };

/**
 * Makes this computer's worker a machine of the local backend: the daemon holds a membership of that backend whose URL is the
 * current endpoint. The backend's port can change between runs, so a membership with another URL is paired again; the owner
 * pairing again keeps the machine. Never throws.
 */
export async function ensureLocalWorkerPairing({
    endpoint,
    backend,
    daemon,
    name,
}: LocalPairingDeps): Promise<LocalPairingResult> {
    try {
        const state = await daemon('GET', '/v1/backend-worker');
        const memberships = (state.body as { memberships?: { backendId?: string; url?: string }[] } | null)
            ?.memberships;

        if (state.status !== 200 || !Array.isArray(memberships)) {
            return { kind: 'failed', detail: 'The daemon cannot tell its backends yet' };
        }

        if (memberships.some(m => m.backendId === endpoint.backendId && m.url === endpoint.url)) {
            return { kind: 'current' };
        }

        const made = await backend({ method: 'POST', path: '/v1/pairings', body: {} });
        const code = made.ok ? (made.body as { code?: unknown } | null)?.code : undefined;

        if (typeof code !== 'string') return { kind: 'failed', detail: 'The backend gave no pairing code' };

        const paired = await daemon('POST', '/v1/backend-worker/pair', { url: endpoint.url, code, name });

        return paired.status === 200
            ? { kind: 'paired' }
            : { kind: 'failed', detail: `The daemon refused the pairing (${paired.status})` };
    } catch (error) {
        return { kind: 'failed', detail: error instanceof Error ? error.message : String(error) };
    }
}

/** The daemon's API from main, by the address `daemon.json` gave. */
export function daemonCaller(info: { port: number; token: string; protocol: number }): DaemonCall {
    return async (method, urlPath, body) => {
        const response = await fetch(`http://127.0.0.1:${info.port}${urlPath}`, {
            method,
            headers: {
                authorization: `Bearer ${info.token}`,
                [PROTOCOL_HEADER]: String(info.protocol),
                ...(body !== undefined && { 'content-type': 'application/json' }),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: AbortSignal.timeout(20_000),
            redirect: 'manual',
        });

        return { status: response.status, body: await response.json().catch(() => null) };
    };
}
