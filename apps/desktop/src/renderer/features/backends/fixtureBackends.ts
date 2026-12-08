import type { BackendMachineView, BackendSpace, BackendTeam } from '@clowdy/protocol';
import type { BackendConnection, BackendRequest, BackendResponse, BackendsBridge } from '../../../shared/backends';

/** A development page (`?fixtures`) has backends in memory: this computer's, and a team's with machines in each state. */

const NOW = Date.now();
const TEAM: BackendTeam = { id: 'team_design', name: 'Design team' };
const SPACES: BackendSpace[] = [{ id: 'space_site', teamId: TEAM.id, name: 'Website' }];
const MACHINES: BackendMachineView[] = [
    {
        id: 'machine_mac',
        name: 'Studio Mac',
        ownerUserId: 'user_max',
        platform: 'darwin',
        arch: 'arm64',
        teamId: null,
        restricted: false,
        capabilities: null,
        online: true,
        lastSeenAt: NOW,
    },
    {
        id: 'machine_linux',
        name: 'Build box',
        ownerUserId: 'user_max',
        platform: 'linux',
        arch: 'x64',
        teamId: TEAM.id,
        restricted: false,
        capabilities: null,
        online: false,
        lastSeenAt: NOW - 3 * 60 * 60_000,
    },
];

const CONNECTIONS: BackendConnection[] = [
    {
        id: 'local',
        kind: 'local',
        name: 'This computer',
        url: 'http://127.0.0.1:4777',
        backendId: 'backend_local',
        user: { id: 'user_max', name: 'Max' },
        ca: null,
        status: 'connected',
    },
    {
        id: 'team',
        kind: 'remote',
        name: 'Design team',
        url: 'https://backend.example:8443',
        backendId: 'backend_team',
        user: { id: 'user_max', name: 'Max' },
        ca: null,
        status: 'connected',
    },
    {
        id: 'old',
        kind: 'remote',
        name: 'Old server',
        url: 'https://old.example:8443',
        backendId: null,
        user: null,
        ca: null,
        status: 'unreachable',
        detail: 'The connection timed out',
    },
];

export function fixtureBackends(): BackendsBridge {
    let connections = CONNECTIONS;
    const listeners = new Set<(connections: BackendConnection[]) => void>();
    const emit = () => listeners.forEach(listener => listener(connections));
    const request = async <T>({ method, path }: BackendRequest): Promise<BackendResponse<T>> => {
        const answer = (body: unknown) => ({ ok: true as const, status: 200, body: body as T });

        if (method === 'GET' && path === '/v1/machines') return answer(MACHINES);
        if (method === 'GET' && path === '/v1/teams') return answer([TEAM]);
        if (method === 'GET' && path === '/v1/spaces') return answer(SPACES);
        if (method === 'POST' && path === '/v1/pairings')
            return answer({ code: 'K7QX-92MD', expiresAt: NOW + 10 * 60_000 });

        return { ok: false, status: 404, error: 'not_found' };
    };

    return {
        list: async () => connections,
        addRemote: async input => {
            const added: BackendConnection = {
                id: `backend_${connections.length}`,
                kind: 'remote',
                name: input.name,
                url: input.url,
                backendId: null,
                user: null,
                ca: input.ca ?? null,
                status: 'starting',
            };

            connections = [...connections, added];
            emit();

            return added;
        },
        rename: async (id, name) => {
            connections = connections.map(connection => (connection.id === id ? { ...connection, name } : connection));
            emit();

            return connections.find(connection => connection.id === id)!;
        },
        remove: async id => {
            connections = connections.filter(connection => connection.id !== id);
            emit();
        },
        retry: async id => connections.find(connection => connection.id === id)!,
        leave: async id => connections.find(connection => connection.id === id)!,
        request,
        onChange: listener => {
            listeners.add(listener);

            return () => listeners.delete(listener);
        },
    };
}
