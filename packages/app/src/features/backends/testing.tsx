import { type Mock, vi } from 'vitest';

import type { BackendMachineView, WorkerBackendState } from '@clowdy/protocol';
import type {
    BackendBinaryResponse,
    BackendConnection,
    BackendRequest,
    BackendResponse,
    BackendSignInPending,
    BackendsBridge,
} from '../../bridge/backends';
import type { Transport } from '../../daemon/transport';

/** What the tests of the backends slice share: connections, a bridge whose requests a test answers, and a daemon transport with spies. */

export const ME = { id: 'user_max', name: 'Max', email: 'max@example.com' };

export const CLOUD_OUT: BackendConnection = {
    id: 'cloud',
    kind: 'remote',
    builtin: true,
    name: 'Clowdy Cloud',
    url: 'https://cloud.clowdy.app',
    backendId: null,
    user: null,
    ca: null,
    status: 'signedOut',
};

export const CLOUD_IN: BackendConnection = {
    ...CLOUD_OUT,
    backendId: 'backend_cloud',
    user: ME,
    status: 'connected',
};

export const TEAM_BACKEND: BackendConnection = {
    id: 'team',
    kind: 'remote',
    name: 'Design team',
    url: 'https://backend.example:8443',
    backendId: 'backend_team',
    user: ME,
    ca: '-----BEGIN CERTIFICATE-----',
    status: 'connected',
};

export const DOWN: BackendConnection = {
    id: 'down',
    kind: 'remote',
    name: 'Old server',
    url: 'https://old.example',
    backendId: null,
    user: null,
    ca: null,
    status: 'unreachable',
    detail: 'The connection timed out',
};

export const machine = (patch: Partial<BackendMachineView> & { id: string; name: string }): BackendMachineView => ({
    ownerUserId: ME.id,
    platform: 'darwin',
    arch: 'arm64',
    capabilities: null,
    online: true,
    lastSeenAt: null,
    ...patch,
});

export type Answer = BackendResponse | ((request: BackendRequest) => BackendResponse | Promise<BackendResponse>);

export interface MockBackends extends BackendsBridge {
    list: Mock<BackendsBridge['list']>;
    addRemote: Mock<BackendsBridge['addRemote']>;
    rename: Mock<BackendsBridge['rename']>;
    remove: Mock<BackendsBridge['remove']>;
    retry: Mock<BackendsBridge['retry']>;
    leave: Mock<BackendsBridge['leave']>;
    signIn: Mock<BackendsBridge['signIn']>;
    cancelSignIn: Mock<BackendsBridge['cancelSignIn']>;
    signOut: Mock<BackendsBridge['signOut']>;
    pendingSignIn: Mock<BackendsBridge['pendingSignIn']>;
    /** Sends a pending sign-in (or null) to every `onSignInChange` listener. */
    sendSignIn: (pending: BackendSignInPending | null) => void;
    request: Mock<(request: BackendRequest) => Promise<BackendResponse<any>>>;
    readBinary: Mock<(request: Omit<BackendRequest, 'body' | 'binary'>) => Promise<BackendBinaryResponse>>;
    send: (connections: BackendConnection[]) => void;
}

/** A bridge over `connections`. `routes` answers a request by `METHOD path`; an unknown route is `not_found`. */
export function mockBackends(connections: BackendConnection[], routes: Record<string, Answer> = {}): MockBackends {
    const listeners = new Set<(connections: BackendConnection[]) => void>();
    const signInListeners = new Set<(pending: BackendSignInPending | null) => void>();
    const saved = new Map<string, string>();
    const bridge = {
        // Each bridge keeps its own cache, so no test reads what another one left.
        readCache: async (key: string) => saved.get(key) ?? null,
        writeCache: vi.fn(async (key: string, value: string | null) => {
            if (value === null) saved.delete(key);
            else saved.set(key, value);
        }),
        list: vi.fn(async () => connections),
        openAdministration: vi.fn(async () => undefined),
        addRemote: vi.fn(async (input: { name: string; url: string }) => ({ ...TEAM_BACKEND, ...input })),
        rename: vi.fn(async (id: string, name: string) => ({ ...TEAM_BACKEND, id, name })),
        remove: vi.fn(async () => undefined),
        retry: vi.fn(async (id: string) => ({ ...TEAM_BACKEND, id })),
        leave: vi.fn(async (id: string) => ({ ...TEAM_BACKEND, id })),
        signIn: vi.fn(async (input: { name: string; url: string } | { connectionId: string }) =>
            'connectionId' in input ? { ...TEAM_BACKEND, id: input.connectionId } : { ...TEAM_BACKEND, ...input }
        ),
        cancelSignIn: vi.fn(async () => true),
        pendingSignIn: vi.fn(async () => null),
        onSignInChange: vi.fn((listener: (pending: BackendSignInPending | null) => void) => {
            signInListeners.add(listener);

            return () => signInListeners.delete(listener);
        }),
        sendSignIn: (pending: BackendSignInPending | null) => signInListeners.forEach(listener => listener(pending)),
        signOut: vi.fn(async (id: string) => ({ ...TEAM_BACKEND, id, status: 'signedOut' })),
        request: vi.fn(async (request: BackendRequest): Promise<BackendResponse> => {
            const route = `${request.method} ${request.path}`;
            // Who can be assigned is one route, with the roles or without.
            const answer = routes[route] ?? routes[route.replace('?include=roles', '')];

            if (!answer) return { ok: false, status: 404, error: 'not_found' };

            return typeof answer === 'function' ? answer(request) : answer;
        }),
        readBinary: vi.fn(async (): Promise<BackendBinaryResponse> => ({ ok: false, status: 404, error: 'not_found' })),
        onChange: vi.fn((listener: (connections: BackendConnection[]) => void) => {
            listeners.add(listener);

            return () => listeners.delete(listener);
        }),
        send: (next: BackendConnection[]) => listeners.forEach(listener => listener(next)),
    };

    return bridge as unknown as MockBackends;
}

export const ok = (body: unknown): BackendResponse => ({ ok: true, status: 200, body });
export const refused = (error: string, message?: string, status = 403): BackendResponse => ({
    ok: false,
    status,
    error,
    ...(message && { message }),
});

export interface MockDaemon {
    transport: Transport;
    getBackendWorker: Mock;
    pairBackendWorker: Mock;
    leaveBackendWorker: Mock;
    linkProjectToBackend: Mock;
}

/** The daemon's backend routes over `state`: pairing adds or replaces a membership for the same backend. */
export function mockDaemon(state: WorkerBackendState = { memberships: [], links: [] }): MockDaemon {
    const current = { memberships: [...state.memberships], links: [...state.links] };
    const daemon = {
        getBackendWorker: vi.fn(async () => structuredClone(current)),
        pairBackendWorker: vi.fn(async (request: { url: string; ca?: string }) => {
            current.memberships = current.memberships.filter(
                membership => membership.backendId !== TEAM_BACKEND.backendId
            );
            current.memberships.push({
                backendId: TEAM_BACKEND.backendId!,
                url: request.url,
                machineId: 'machine_me',
                pinnedCa: request.ca !== undefined,
            });

            return {
                backendId: TEAM_BACKEND.backendId!,
                machine: { id: 'machine_me', name: 'Mac', ownerUserId: ME.id, platform: 'darwin', arch: 'arm64' },
            };
        }),
        leaveBackendWorker: vi.fn(async (backendId: string) => {
            current.memberships = current.memberships.filter(membership => membership.backendId !== backendId);
            current.links = current.links.filter(link => link.backendId !== backendId);
        }),
        linkProjectToBackend: vi.fn(async (projectId: string, request: { backendId: string; spaceId: string }) => {
            const link = { projectId, ...request };

            current.links = [...current.links.filter(item => item.projectId !== projectId), link];

            return link;
        }),
    };

    return { ...daemon, transport: daemon as unknown as Transport };
}
