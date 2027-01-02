import {
    BACKEND_PROTOCOL_VERSION,
    type BackendIdentity,
    supportsWorkspace,
    WORKSPACE_INCOMPATIBLE_ERROR,
    type WorkspaceCapabilities,
    workspaceCapabilitiesOf,
} from '@clowdy/protocol';

import {
    type BackendBinaryResponse,
    type BackendConnection,
    type BackendRemoteInput,
    type BackendRequest,
    type BackendResponse,
    type BackendSignInInput,
    type BackendSignInPending,
    type BackendsBridge,
    type BackendWorkspaceBinding,
    type BackendWorkspaceStatus,
    CLOUD_BACKEND_CONNECTION_ID,
    CLOUD_BACKEND_NAME,
} from '../../bridge/backends';
import { enrolledDaemonId } from '../../bridge/daemons';

const BACKEND_PROTOCOL_HEADER = 'x-clowdy-backend-protocol';
const MAX_CLIENT_PATH = 2048;
const REFUSED_CLIENT_PATHS = new Set([
    '/v1/pair',
    '/v1/worker/connect',
    '/v1/client-trust/physical-requests',
    '/v1/client-trust/physical-code',
]);

function isAllowedClientPath(path: string): boolean {
    if (typeof path !== 'string' || path.length === 0 || path.length > MAX_CLIENT_PATH) return false;
    if (!/^\/v1\/[\x21-\x7e]*$/.test(path) || path.includes('#') || path.includes('\\')) return false;
    const [pathname] = path.split('?') as [string];
    if (
        pathname.includes('//') ||
        /%(2e|2f|5c|00)/i.test(pathname) ||
        pathname.split('/').some(segment => segment === '.' || segment === '..')
    ) {
        return false;
    }
    return !REFUSED_CLIENT_PATHS.has(pathname.replace(/\/+$/, '').toLowerCase());
}

export interface WebBackendsBridgeOptions {
    /** Collaboration backend origin (e.g. `window.location.origin`), without trailing slash. */
    origin: string;
    /** Logical connection identifier; defaults to `cloud` so existing cloud UI flows match cleanly. */
    connectionId?: string;
    /** Display name for the connection; defaults to `Clowdy Cloud`. */
    name?: string;
    /** Already-known browser session identity so startup listsSpaces/machines immediately while `/v1/identity` hydrates in parallel. */
    initialSession?: { backendId: string; userId: string };
    /** Reads the current in-memory session API bearer token (`null` when signed out). */
    getToken: () => string | null;
    /** Refreshes the in-memory session bearer from the browser cookie session (`/auth/session`). */
    refreshToken?: () => Promise<string | null>;
    /** Invoked when UI asks to sign in from a signed-out state. */
    onSignIn?: () => Promise<void>;
    /** Invoked when UI asks to sign out of the current browser session. */
    onSignOut?: () => Promise<void>;
    /** Invoked instead of opening an external tab when Settings administration is requested. */
    onOpenAdministration?: (scope?: { organizationId: string; spaceId?: string }) => void;
    /** Fetch implementation override for tests. */
    fetch?: typeof fetch;
}

export interface WebBackendsController {
    readonly bridge: BackendsBridge;
    /** Refreshes `/v1/identity` with the current token and notifies subscribers. */
    refresh: () => Promise<BackendConnection>;
    /** Emits a `signedOut` connection snapshot immediately (without hitting the network). */
    markSignedOut: () => void;
    /** Subscribes to refreshed in-memory bearer tokens so tunneled transports stay in sync. */
    onToken: (listener: (token: string) => void) => () => void;
}

function errorBodyInfo(parsed: unknown): { error?: string; message?: string; details?: Record<string, unknown> } {
    if (typeof parsed !== 'object' || parsed === null) return {};
    const record = parsed as Record<string, unknown>;
    const { error: _error, message: _message, ...details } = record;
    return {
        ...(typeof record.error === 'string' && { error: record.error }),
        ...(typeof record.message === 'string' && { message: record.message }),
        ...(Object.keys(details).length > 0 && { details }),
    };
}

function defaultConnection(origin: string, connectionId: string, name: string): BackendConnection {
    return {
        id: connectionId,
        kind: 'remote',
        builtin: true,
        name,
        url: origin,
        backendId: null,
        user: null,
        ca: null,
        status: 'starting',
    };
}

/**
 * Browser implementation of `BackendsBridge` talking directly to the hosting backend's `/v1/*` routes and
 * `/v1/machines/:id/daemon` tunnel using the short-lived in-memory session `apiToken`.
 */
export function createWebBackendsBridge(options: WebBackendsBridgeOptions): WebBackendsController {
    const origin = options.origin.replace(/\/+$/, '');
    const connectionId = options.connectionId ?? CLOUD_BACKEND_CONNECTION_ID;
    const name = options.name ?? CLOUD_BACKEND_NAME;
    const fetchImpl: typeof fetch = options.fetch ?? ((...args) => fetch(...args));
    const changeListeners = new Set<(connections: BackendConnection[]) => void>();
    const signInListeners = new Set<(pending: BackendSignInPending | null) => void>();
    const tokenListeners = new Set<(token: string) => void>();
    const workspaceListeners = new Set<(event: { daemonId: string; status: BackendWorkspaceStatus }) => void>();
    const workspaceStatuses = new Map<string, BackendWorkspaceStatus>();

    const notifyWorkspace = (daemonId: string, status: BackendWorkspaceStatus) => {
        if (workspaceStatuses.get(daemonId) === status) return;
        workspaceStatuses.set(daemonId, status);
        for (const listener of workspaceListeners) listener({ daemonId, status });
    };
    const notifyTunnelFailure = (path: string, status: number) => {
        const match = /^\/v1\/machines\/([^/?]+)\/daemon(?:\/|$)/.exec(path);
        if (!match) return;
        let daemonId: string;
        try {
            daemonId = enrolledDaemonId(connectionId, decodeURIComponent(match[1]!));
        } catch {
            return;
        }
        if (status === 403) notifyWorkspace(daemonId, 'revoked');
        else if (status === 404 || status === 0 || status >= 500) notifyWorkspace(daemonId, 'offline');
    };

    const hasInitialSession = Boolean(options.initialSession && options.getToken());
    let current: BackendConnection = hasInitialSession
        ? {
              ...defaultConnection(origin, connectionId, name),
              backendId: options.initialSession!.backendId,
              user: { id: options.initialSession!.userId, name: '', disabled: false },
              status: 'connected',
          }
        : defaultConnection(origin, connectionId, name);
    let initialListPending = hasInitialSession;
    let inflightList: Promise<BackendConnection> | undefined;
    let inflightRefresh: Promise<string | null> | undefined;

    const notify = (next: BackendConnection) => {
        const changed =
            current.status !== next.status ||
            current.backendId !== next.backendId ||
            current.user?.id !== next.user?.id ||
            current.user?.name !== next.user?.name ||
            current.user?.email !== next.user?.email ||
            current.detail !== next.detail;
        current = next;
        if (!changed) return;
        const snapshot = [current];
        for (const listener of changeListeners) listener(snapshot);
    };

    const refreshBearer = async (): Promise<string | null> => {
        if (!options.refreshToken) return null;
        if (inflightRefresh) return inflightRefresh;
        const run = options
            .refreshToken()
            .then(next => {
                if (next) {
                    for (const listener of tokenListeners) listener(next);
                }
                return next;
            })
            .finally(() => {
                if (inflightRefresh === run) inflightRefresh = undefined;
            });
        inflightRefresh = run;
        return run;
    };

    const resolveToken = async (): Promise<string | null> => {
        const existing = options.getToken();
        if (existing) return existing;
        return refreshBearer();
    };

    const notifySignedOut = () => {
        notify({ ...defaultConnection(origin, connectionId, name), status: 'signedOut' });
        for (const daemonId of workspaceStatuses.keys()) notifyWorkspace(daemonId, 'revoked');
    };

    const notifyUnauthorized = (detail?: string) => {
        notify({
            ...defaultConnection(origin, connectionId, name),
            status: 'unauthorized',
            ...(detail && { detail }),
        });
    };

    const fetchWithAuth = async (
        path: string,
        init: { method: string; headers?: Record<string, string>; body?: BodyInit; signal?: AbortSignal }
    ): Promise<Response> => {
        let token = await resolveToken();
        if (!token) {
            throw new UnauthorizedWebError();
        }
        const send = (bearer: string) =>
            fetchImpl(`${origin}${path}`, {
                method: init.method,
                headers: {
                    authorization: `Bearer ${bearer}`,
                    [BACKEND_PROTOCOL_HEADER]: String(BACKEND_PROTOCOL_VERSION),
                    ...init.headers,
                },
                ...(init.body !== undefined && { body: init.body }),
                ...(init.signal && { signal: init.signal }),
                redirect: 'error',
            });

        let response = await send(token);
        if (response.status === 401 && options.refreshToken) {
            const refreshed = await refreshBearer();
            if (refreshed && refreshed !== token) {
                token = refreshed;
                response = await send(token);
            }
        }
        return response;
    };

    const validateClientRoute = (
        reqConnectionId: string,
        path: string
    ): { ok: false; status: number; error: string; message: string } | undefined => {
        if (reqConnectionId !== connectionId) {
            return { ok: false, status: 404, error: 'not_found', message: 'Connection not found' };
        }
        if (!isAllowedClientPath(path)) {
            return { ok: false, status: 403, error: 'forbidden', message: 'Route is blocked' };
        }
        return undefined;
    };

    const refresh = async (): Promise<BackendConnection> => {
        if (inflightList) return inflightList;
        const run = (async (): Promise<BackendConnection> => {
            const base = defaultConnection(origin, connectionId, name);
            try {
                const response = await fetchWithAuth('/v1/identity', { method: 'GET' });
                if (response.status === 401 || response.status === 403) {
                    const parsed = await response.json().catch(() => undefined);
                    const info = errorBodyInfo(parsed);
                    const next: BackendConnection = {
                        ...base,
                        status: 'unauthorized',
                        ...(info.message && { detail: info.message }),
                    };
                    notify(next);
                    return next;
                }
                if (!response.ok) {
                    const next: BackendConnection = { ...base, status: 'unreachable' };
                    notify(next);
                    return next;
                }
                const identity = (await response.json()) as BackendIdentity;
                if (identity.principal?.kind !== 'client') {
                    const next: BackendConnection = { ...base, status: 'unauthorized' };
                    notify(next);
                    return next;
                }
                const next: BackendConnection = {
                    ...base,
                    backendId: identity.backendId,
                    user: identity.user ?? null,
                    status: 'connected',
                };
                notify(next);
                return next;
            } catch (error) {
                const next: BackendConnection =
                    error instanceof UnauthorizedWebError
                        ? { ...base, status: 'signedOut' }
                        : { ...base, status: 'unreachable' };
                notify(next);
                return next;
            }
        })().finally(() => {
            if (inflightList === run) inflightList = undefined;
        });
        inflightList = run;
        return run;
    };

    const bridge: BackendsBridge = {
        list: async () => {
            if (initialListPending && options.getToken()) {
                initialListPending = false;
                void refresh();
                return [current];
            }
            return [await refresh()];
        },
        openAdministration: async (_id, scope) => {
            options.onOpenAdministration?.(scope);
        },
        addRemote: async (_input: BackendRemoteInput) => {
            throw new Error('Adding external servers is unavailable in the web app');
        },
        rename: async (_id: string, _nextName: string) => {
            throw new Error('Renaming this connection is unavailable in the web app');
        },
        leave: async (_id: string) => {
            throw new Error('Leaving a connection is unavailable in the web app');
        },
        remove: async (_id: string) => {
            throw new Error('Removing this connection is unavailable in the web app');
        },
        retry: async id => {
            if (id !== connectionId) throw new Error('Connection not found');
            return refresh();
        },
        request: async <T = unknown>(req: BackendRequest): Promise<BackendResponse<T>> => {
            const invalid = validateClientRoute(req.connectionId, req.path);
            if (invalid) return invalid;
            try {
                const headers: Record<string, string> = {};
                let body: BodyInit | undefined;
                if (req.binary) {
                    headers['content-type'] = req.binary.mediaType;
                    body = req.binary.bytes;
                } else if (req.body !== undefined) {
                    headers['content-type'] = 'application/json';
                    body = JSON.stringify(req.body);
                }
                const response = await fetchWithAuth(req.path, { method: req.method, headers, body });
                if (response.status === 204) {
                    return { ok: true, status: response.status, body: undefined as T };
                }
                const parsed = await response.json().catch(() => undefined);
                if (response.ok) {
                    return { ok: true, status: response.status, body: parsed as T };
                }
                const info = errorBodyInfo(parsed);
                notifyTunnelFailure(req.path, response.status);
                if (response.status === 401) {
                    notifyUnauthorized(info.message);
                }
                return {
                    ok: false,
                    status: response.status,
                    error: info.error ?? `http_${response.status}`,
                    ...(info.message && { message: info.message }),
                    ...(info.details && { details: info.details }),
                };
            } catch (error) {
                notifyTunnelFailure(req.path, 0);
                if (error instanceof UnauthorizedWebError) {
                    notifySignedOut();
                    return { ok: false, status: 401, error: 'unauthorized' };
                }
                return {
                    ok: false,
                    status: 0,
                    error: 'unreachable',
                    ...(error instanceof Error && error.message && { message: error.message }),
                };
            }
        },
        stream: ({ connectionId: id, path }, { onText, onEnd }) => {
            const stop = new AbortController();
            void (async () => {
                if (validateClientRoute(id, path)) return;
                const response = await fetchWithAuth(path, {
                    method: 'GET',
                    headers: { accept: 'text/event-stream' },
                    signal: stop.signal,
                });
                if (!response.ok || !response.body) return;
                const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
                for (let part = await reader.read(); !part.done; part = await reader.read()) onText(part.value);
            })()
                .catch(() => undefined)
                .finally(() => {
                    if (!stop.signal.aborted) onEnd();
                });
            return () => stop.abort();
        },
        readBinary: async (req): Promise<BackendBinaryResponse> => {
            const invalid = validateClientRoute(req.connectionId, req.path);
            if (invalid) return invalid;
            try {
                const response = await fetchWithAuth(req.path, { method: req.method });
                if (response.ok) {
                    return {
                        ok: true,
                        status: response.status,
                        mediaType: response.headers.get('content-type') ?? 'application/octet-stream',
                        bytes: await response.arrayBuffer(),
                    };
                }
                const parsed = await response.json().catch(() => undefined);
                const info = errorBodyInfo(parsed);
                notifyTunnelFailure(req.path, response.status);
                if (response.status === 401) {
                    notifyUnauthorized(info.message);
                }
                return {
                    ok: false,
                    status: response.status,
                    error: info.error ?? `http_${response.status}`,
                    ...(info.message && { message: info.message }),
                };
            } catch (error) {
                notifyTunnelFailure(req.path, 0);
                if (error instanceof UnauthorizedWebError) {
                    notifySignedOut();
                    return { ok: false, status: 401, error: 'unauthorized' };
                }
                return {
                    ok: false,
                    status: 0,
                    error: 'unreachable',
                    ...(error instanceof Error && error.message && { message: error.message }),
                };
            }
        },
        signIn: async (_input: BackendSignInInput) => {
            if (options.onSignIn) await options.onSignIn();
            return refresh();
        },
        cancelSignIn: async () => false,
        pendingSignIn: async () => null,
        onSignInChange: listener => {
            signInListeners.add(listener);
            return () => {
                signInListeners.delete(listener);
            };
        },
        signOut: async id => {
            if (id !== connectionId) throw new Error('Connection not found');
            await options.onSignOut?.();
            const signedOut: BackendConnection = {
                ...defaultConnection(origin, connectionId, name),
                status: 'signedOut',
            };
            notify(signedOut);
            return signedOut;
        },
        ensureWorkspace: async ({ connectionId: reqConnectionId, machineId }): Promise<BackendWorkspaceBinding> => {
            if (reqConnectionId !== connectionId) {
                throw new Error('Connection not found');
            }
            const token = await resolveToken();
            if (!token) {
                notifySignedOut();
                throw new Error('Sign in again to connect to this machine');
            }
            const daemonId = enrolledDaemonId(reqConnectionId, machineId);
            if (workspaceStatuses.get(daemonId) !== 'connected') notifyWorkspace(daemonId, 'connecting');
            const tunnelUrl = `${origin}/v1/machines/${encodeURIComponent(machineId)}/daemon`;
            let status: BackendWorkspaceStatus = 'offline';
            let capabilities: WorkspaceCapabilities | undefined;
            try {
                const probe = await fetchWithAuth(`/v1/machines/${encodeURIComponent(machineId)}/daemon/v1/health`, {
                    method: 'GET',
                });
                const body: unknown = await probe.json().catch(() => undefined);
                const info = errorBodyInfo(body);
                if (probe.ok) {
                    capabilities = workspaceCapabilitiesOf(body);
                    status = supportsWorkspace(body, undefined, capabilities) ? 'connected' : 'incompatible';
                } else if (probe.status === 401) {
                    notifyUnauthorized(info.message);
                    throw new UnauthorizedWebError();
                } else if (probe.status === 403 || probe.status === 404) {
                    status = info.error === 'revoked' || probe.status === 403 ? 'revoked' : 'offline';
                } else if (info.error === WORKSPACE_INCOMPATIBLE_ERROR) status = 'incompatible';
            } catch (error) {
                if (error instanceof UnauthorizedWebError) {
                    if (!options.getToken()) notifySignedOut();
                    notifyWorkspace(daemonId, 'revoked');
                    throw new Error('Sign in again to connect to this machine');
                }
                status = 'offline';
            }
            notifyWorkspace(daemonId, status);
            const activeToken = options.getToken() ?? token;
            return {
                daemonId,
                url: tunnelUrl,
                token: activeToken,
                status,
                backendTunnel: true,
                ...(options.refreshToken && { refreshToken: refreshBearer }),
                ...(capabilities && { capabilities }),
            };
        },
        onChange: listener => {
            changeListeners.add(listener);
            return () => {
                changeListeners.delete(listener);
            };
        },
        onWorkspaceStatus: listener => {
            workspaceListeners.add(listener);
            for (const [daemonId, status] of workspaceStatuses) listener({ daemonId, status });
            return () => workspaceListeners.delete(listener);
        },
    };

    return {
        bridge,
        refresh,
        markSignedOut: () => {
            notifySignedOut();
        },
        onToken: listener => {
            tokenListeners.add(listener);
            return () => {
                tokenListeners.delete(listener);
            };
        },
    };
}

class UnauthorizedWebError extends Error {
    constructor() {
        super('Unauthorized');
    }
}
