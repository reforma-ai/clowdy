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
/** How long a replaced backend has to exit after SIGTERM. */
const STOP_TIMEOUT_MS = 10_000;
export const PROBE_TIMEOUT_MS = 800;
/** Another process holds the backend's lock and is not a backend this app can verify, so it is neither killed nor replaced. */
export const LOCK_HELD_DETAIL = 'Another backend process holds this folder. Quit it or restart the computer';
const MAX_IDENTITY_BYTES = 8192;

/** `endpoint.json`: where the running local backend listens. */
export interface BackendEndpoint {
    backendId: string;
    port: number;
    url: string;
    pid: number;
    networkUrl?: string;
    /** The bundle version the backend was built into; absent for one run from the sources, or by an older build. */
    version?: string;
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
    /** Asks a process to stop (SIGTERM): the backend then removes `endpoint.json` and releases its lock. */
    terminate(pid: number): void;
}

export interface LocalBackendContext {
    host: BackendHost;
    env: NodeJS.ProcessEnv;
    dataDir: string;
    /** Absent when this app has no daemon runtime (a bare run): the local backend is unavailable, one already running is still found. */
    runtime?: LocalBackendRuntime;
    /** Replace a verified local backend on the initial launch from source. */
    restartOnStartup?: boolean;
    /** The bundle version this app would launch the backend from; absent for a run from the sources. */
    version?: string;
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

    const version = typeof raw.version === 'string' && /^[\w.+-]{1,64}$/.test(raw.version) ? raw.version : undefined;

    let networkUrl: string | undefined;
    if (typeof raw.networkUrl === 'string') {
        try {
            const advertised = new URL(raw.networkUrl);
            if (
                advertised.protocol === 'https:' &&
                !advertised.username &&
                !advertised.password &&
                advertised.pathname === '/' &&
                !advertised.search &&
                !advertised.hash &&
                !['localhost', '127.0.0.1', '[::1]', '0.0.0.0', '[::]'].includes(advertised.hostname)
            )
                networkUrl = advertised.origin;
        } catch {
            /* Invalid advertisement leaves remote enrollment unavailable */
        }
    }
    return { backendId, port, url, pid: pid as number, ...(version && { version }), ...(networkUrl && { networkUrl }) };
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

export function currentBackendContext(runtime?: LocalBackendRuntime, version?: string): LocalBackendContext {
    const { platform, env } = process;

    return {
        host: nodeBackendHost,
        env,
        dataDir: backendDataDir({ platform, home: homedir(), env }),
        runtime,
        ...(version && { version }),
    };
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
    result.CLOWDY_BACKEND_LOCAL = '1';
    // Local mode keeps the private endpoint; opt-in TLS comes only from its data folder's network.json.
    // Web pages ship with the server package, not Desktop.
    delete result.CLOWDY_BACKEND_HOST;
    delete result.CLOWDY_BACKEND_TLS_CERT;
    delete result.CLOWDY_BACKEND_TLS_KEY;
    delete result.CLOWDY_BACKEND_ALLOWED_HOSTS;
    delete result.CLOWDY_BACKEND_WEB_DIR;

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
 * Whether a verified running backend should give way to the one this app launches. Only a known version of this app can ask
 * for it. One without a version predates this check and is replaced; a numeric version newer than this app's stays (a newer
 * copy of the app started it, and it may have migrated the database).
 */
export function isStaleBackend(running: string | undefined, wanted: string | undefined): boolean {
    if (!wanted) return false;

    if (running === undefined) return true;

    const [a, b] = [Number(running), Number(wanted)];

    return Number.isFinite(a) && Number.isFinite(b) ? a < b : running !== wanted;
}

/** Whether the process the data folder's lock names is alive. */
async function lockHeld({ host, dataDir }: Pick<LocalBackendContext, 'host' | 'dataDir'>): Promise<boolean> {
    const pid = Number.parseInt((await host.readText(path.join(dataDir, 'daemon.lock'))) ?? '', 10);

    return Number.isInteger(pid) && pid > 0 && host.alive(pid);
}

/**
 * Finds the local backend of this data folder, or starts one detached from the app (it keeps running when the app quits) and
 * waits for it. Two apps starting together end with one backend: its own lock makes the loser exit, and the loser then finds
 * the winner. Never throws: the window does not wait for the backend.
 */
export async function ensureLocalBackend(context: LocalBackendContext): Promise<LocalBackendResult> {
    const { host, env, dataDir, runtime } = context;
    const running = await findRunningBackend(context);
    const entry = runtime && backendEntry(runtime.daemonEntry);
    // Nothing to replace it with: the old one keeps serving.
    const canLaunch = entry !== undefined && host.exists(entry);

    if (
        running &&
        (!canLaunch || (!context.restartOnStartup && !isStaleBackend(running.endpoint.version, context.version)))
    ) {
        return { kind: 'running', ...running, launched: false };
    }

    if (running) {
        // Its identity is verified: this data folder's endpoint, a live pid, and the same backend id answering with our credential.
        const { pid } = running.endpoint;
        const deadline = host.now() + STOP_TIMEOUT_MS;

        host.terminate(pid);

        while (host.alive(pid) && host.now() < deadline) await host.sleep(POLL_INTERVAL_MS);

        if (host.alive(pid)) return { kind: 'unavailable', detail: LOCK_HELD_DETAIL };
    }

    if (!runtime || entry === undefined) {
        return { kind: 'unavailable', detail: 'This build does not include the local backend' };
    }

    if (!canLaunch) return { kind: 'unavailable', detail: 'This version has no local backend yet' };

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

    // Exited because another process holds the lock, and no backend of ours answers: nothing this app may stop.
    if (exit && !exit.error && (await lockHeld(context))) return { kind: 'unavailable', detail: LOCK_HELD_DETAIL };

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
    terminate: pid => {
        try {
            process.kill(pid, 'SIGTERM');
        } catch {
            // Already gone.
        }
    },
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

export type LocalPairingResult =
    | { kind: 'current' | 'paired'; machineId?: string }
    | { kind: 'failed'; detail: string };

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
        const memberships = (
            state.body as { memberships?: { backendId?: string; url?: string; machineId?: string }[] } | null
        )?.memberships;

        if (state.status !== 200 || !Array.isArray(memberships)) {
            return { kind: 'failed', detail: 'The daemon cannot tell its backends yet' };
        }

        const existing = memberships.find(m => m.backendId === endpoint.backendId && m.url === endpoint.url);
        if (existing) {
            return {
                kind: 'current',
                ...(typeof existing.machineId === 'string' && { machineId: existing.machineId }),
            };
        }

        const made = await backend({ method: 'POST', path: '/v1/pairings', body: {} });
        const code = made.ok ? (made.body as { code?: unknown } | null)?.code : undefined;

        if (typeof code !== 'string') return { kind: 'failed', detail: 'The backend gave no pairing code' };

        const paired = await daemon('POST', '/v1/backend-worker/pair', { url: endpoint.url, code, name });
        const machineId = (paired.body as { machine?: { id?: unknown } } | null)?.machine?.id;

        return paired.status === 200
            ? { kind: 'paired', ...(typeof machineId === 'string' && { machineId }) }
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
