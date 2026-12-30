import { describe, expect, it, vi } from 'vitest';

import { createCloudWebAuth } from './cloudWebAuth';

import type { BackendConnection } from '../../bridge/backends';
import type { Backends } from './backendsStore';

function setup() {
    const connection = {
        id: 'cloud',
        kind: 'remote',
        name: 'Cloud',
        url: 'https://cloud.example',
        backendId: 'backend',
        user: { id: 'user' },
        ca: null,
        status: 'connected',
    } as BackendConnection;
    const request = vi.fn().mockResolvedValue([]);
    const signOut = vi.fn().mockResolvedValue(undefined);
    const store = { connectionOf: () => connection, request, bridge: { signOut } } as unknown as Backends;
    return { auth: createCloudWebAuth(store, connection), request, signOut };
}

describe('desktop account sessions', () => {
    it('loads backend current-session metadata unchanged', async () => {
        const { auth, request } = setup();
        const sessions = [{ id: 'browser', current: false, name: 'Safari', updatedAt: 123 }];
        request.mockResolvedValue(sessions);
        expect(await auth.request('sessions')).toEqual(sessions);
        expect(request).toHaveBeenCalledWith('cloud', 'GET', '/v1/sessions', undefined);
    });

    it('only tolerates missing session endpoints on older backends', async () => {
        const { auth, request } = setup();
        request.mockRejectedValue({ status: 404 });
        expect(await auth.request('sessions')).toEqual([]);
        request.mockRejectedValue({ status: 401 });
        await expect(auth.request('sessions')).rejects.toEqual({ status: 401 });
    });

    it('signs out others with one atomic request without listing or guessing the current session', async () => {
        const { auth, request, signOut } = setup();
        await auth.request('revoke-others', {});
        expect(request.mock.calls).toEqual([['cloud', 'POST', '/v1/sessions/revoke-others', {}]]);
        expect(signOut).not.toHaveBeenCalled();
    });

    it('revokes the selected browser and preserves desktop logout', async () => {
        const { auth, request, signOut } = setup();
        await auth.request('revoke', { id: 'browser' });
        expect(request).toHaveBeenCalledWith('cloud', 'POST', '/v1/sessions/revoke', { id: 'browser' });
        await auth.request('logout', {});
        auth.onSignedOut();
        expect(signOut.mock.calls).toEqual([['cloud']]);
    });

    it('maps organizations/update to PATCH /v1/organizations/:id', async () => {
        const { auth, request } = setup();
        const updated = { id: 'org/1', shortId: 'org1', name: 'Renamed', role: 'admin' };
        request.mockResolvedValue(updated);

        expect(await auth.request('organizations/update', { teamId: 'org/1', name: 'Renamed' })).toEqual(updated);
        expect(request).toHaveBeenCalledWith('cloud', 'PATCH', '/v1/organizations/org%2F1', { name: 'Renamed' });

        await expect(auth.request('organizations/update', { teamId: '   ', name: 'Renamed' })).rejects.toMatchObject({
            status: 400,
        });
    });
});
