import { describe, expect, it, vi } from 'vitest';

import { CLOUD_BACKEND_CONNECTION_ID } from '../../bridge/backends';
import { createWebBackendsBridge } from './webBackends';

describe('createWebBackendsBridge', () => {
    it('uses the in-memory apiToken and refreshes once on 401', async () => {
        let token: string | null = 'stale-token';
        const refreshToken = vi.fn(async () => {
            token = 'fresh-token';
            return token;
        });
        const calls: Array<{ url: string; method: string; headers: Headers }> = [];
        const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const headers = new Headers(init?.headers);
            calls.push({ url: String(input), method: init?.method ?? 'GET', headers });
            if (headers.get('authorization') === 'Bearer stale-token') {
                return Response.json({ error: 'unauthorized' }, { status: 401 });
            }
            return Response.json({
                backendId: 'backend_1',
                protocol: 1,
                principal: { backendId: 'backend_1', kind: 'client', userId: 'usr_1' },
                user: { id: 'usr_1', name: 'Ada', disabled: false },
            });
        }) as unknown as typeof fetch;

        const { bridge } = createWebBackendsBridge({
            origin: 'https://cloud.clowdy.app',
            getToken: () => token,
            refreshToken,
            fetch: fetchMock,
        });

        const connections = await bridge.list();
        expect(refreshToken).toHaveBeenCalledTimes(1);
        expect(calls).toHaveLength(2);
        expect(calls[0]!.headers.get('x-clowdy-backend-protocol')).toBe('1');
        expect(connections).toEqual([
            {
                id: CLOUD_BACKEND_CONNECTION_ID,
                kind: 'remote',
                builtin: true,
                name: 'Clowdy Cloud',
                url: 'https://cloud.clowdy.app',
                backendId: 'backend_1',
                user: { id: 'usr_1', name: 'Ada', disabled: false },
                ca: null,
                status: 'connected',
            },
        ]);
    });

    it('blocks restricted client routes and forwards client JSON requests', async () => {
        const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            expect(String(input)).toBe('https://cloud.clowdy.app/v1/organizations');
            expect(init?.method).toBe('GET');
            return Response.json([{ id: 'org_1', name: 'Acme' }]);
        }) as unknown as typeof fetch;

        const { bridge } = createWebBackendsBridge({
            origin: 'https://cloud.clowdy.app',
            getToken: () => 'live-token',
            fetch: fetchMock,
        });

        const blocked = await bridge.request({
            connectionId: CLOUD_BACKEND_CONNECTION_ID,
            method: 'POST',
            path: '/v1/pair',
            body: { code: 'ABCD' },
        });
        expect(blocked).toMatchObject({ ok: false, status: 403, error: 'forbidden' });
        expect(fetchMock).not.toHaveBeenCalled();

        const allowed = await bridge.request({
            connectionId: CLOUD_BACKEND_CONNECTION_ID,
            method: 'GET',
            path: '/v1/organizations',
        });
        expect(allowed).toEqual({
            ok: true,
            status: 200,
            body: [{ id: 'org_1', name: 'Acme' }],
        });
    });

    it('returns tunneled workspace bindings from ensureWorkspace across connected, offline, and revoked probes', async () => {
        const statuses: number[] = [200, 503, 403];
        let call = 0;
        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            expect(String(input)).toBe('https://cloud.clowdy.app/v1/machines/mach_1/daemon/v1/health');
            const status = statuses[call++] ?? 503;
            return Response.json(status === 403 ? { error: 'revoked' } : { ok: status === 200 }, { status });
        }) as unknown as typeof fetch;

        const { bridge } = createWebBackendsBridge({
            origin: 'https://cloud.clowdy.app/',
            getToken: () => 'live-token',
            fetch: fetchMock,
        });
        const workspaceStatuses: string[] = [];
        bridge.onWorkspaceStatus?.(event => workspaceStatuses.push(event.status));

        expect(await bridge.ensureWorkspace!({ connectionId: 'cloud', machineId: 'mach_1' })).toEqual({
            daemonId: 'enrolled:cloud:mach_1',
            url: 'https://cloud.clowdy.app/v1/machines/mach_1/daemon',
            token: 'live-token',
            status: 'connected',
            backendTunnel: true,
        });
        expect((await bridge.ensureWorkspace!({ connectionId: 'cloud', machineId: 'mach_1' })).status).toBe('offline');
        expect((await bridge.ensureWorkspace!({ connectionId: 'cloud', machineId: 'mach_1' })).status).toBe('revoked');
        expect(workspaceStatuses).toEqual(['connecting', 'connected', 'offline', 'connecting', 'revoked']);
        await expect(bridge.ensureWorkspace!({ connectionId: 'cloud', machineId: 'bad id' })).rejects.toThrow(
            'Invalid enrolled daemon identifier'
        );
    });

    it('reports a tunneled request failure to workspace status listeners', async () => {
        const { bridge } = createWebBackendsBridge({
            origin: 'https://cloud.clowdy.app',
            getToken: () => 'live-token',
            fetch: async () => Response.json({ error: 'revoked' }, { status: 403 }),
        });
        const statuses: string[] = [];
        bridge.onWorkspaceStatus?.(event => statuses.push(`${event.daemonId}:${event.status}`));

        const result = await bridge.request({
            connectionId: 'cloud',
            method: 'GET',
            path: '/v1/machines/mach_1/daemon/v1/health',
        });

        expect(result).toMatchObject({ ok: false, status: 403, error: 'revoked' });
        expect(statuses).toEqual(['enrolled:cloud:mach_1:revoked']);
    });

    it('reports a reachable relay without the workspace contract as incompatible', async () => {
        const { bridge } = createWebBackendsBridge({
            origin: 'https://cloud.clowdy.app/',
            getToken: () => 'live-token',
            fetch: async () =>
                Response.json({
                    ok: true,
                    workspace: { operations: ['health', 'snapshot', 'interactive', 'workspace-command'], revision: 0 },
                }),
        });
        const result = await bridge.ensureWorkspace!({ connectionId: 'cloud', machineId: 'mach_1' });
        expect([result.status, result.capabilities]).toEqual([
            'incompatible',
            { operations: ['health', 'snapshot', 'interactive', 'workspace-command'], revision: 0 },
        ]);
    });

    it('reports a worker missing health support as incompatible', async () => {
        const { bridge } = createWebBackendsBridge({
            origin: 'https://cloud.clowdy.app/',
            getToken: () => 'live-token',
            fetch: async () => Response.json({ error: 'incompatible' }, { status: 409 }),
        });
        expect((await bridge.ensureWorkspace!({ connectionId: 'cloud', machineId: 'mach_1' })).status).toBe(
            'incompatible'
        );
    });

    it('delegates openAdministration and signOut while notifying subscribers', async () => {
        const onOpenAdministration = vi.fn();
        const onSignOut = vi.fn(async () => undefined);
        let token: string | null = 'live-token';
        const fetchMock = vi.fn(async () =>
            Response.json({
                backendId: 'backend_1',
                protocol: 1,
                principal: { backendId: 'backend_1', kind: 'client', userId: 'usr_1' },
            })
        ) as unknown as typeof fetch;

        const { bridge } = createWebBackendsBridge({
            origin: 'https://cloud.clowdy.app',
            getToken: () => token,
            onSignOut: async () => {
                token = null;
                await onSignOut();
            },
            onOpenAdministration,
            fetch: fetchMock,
        });

        const updates: string[] = [];
        const unsubscribe = bridge.onChange(list => updates.push(list[0]!.status));

        await bridge.list();
        await bridge.openAdministration('cloud', { organizationId: 'org_1', spaceId: 'spc_1' });
        expect(onOpenAdministration).toHaveBeenCalledWith({ organizationId: 'org_1', spaceId: 'spc_1' });

        const signedOut = await bridge.signOut('cloud');
        expect(onSignOut).toHaveBeenCalledTimes(1);
        expect(signedOut.status).toBe('signedOut');
        expect(updates).toEqual(['connected', 'signedOut']);
        unsubscribe();
    });

    it('allows /v1/pairings while refusing normalized /v1/pair, /v1/worker/connect, and traversal paths', async () => {
        const fetchMock = vi.fn(async () =>
            Response.json({ code: 'K7QX-92MD', expiresAt: 1 })
        ) as unknown as typeof fetch;

        const { bridge } = createWebBackendsBridge({
            origin: 'https://cloud.clowdy.app',
            getToken: () => 'live-token',
            fetch: fetchMock,
        });

        const pairing = await bridge.request({
            connectionId: CLOUD_BACKEND_CONNECTION_ID,
            method: 'POST',
            path: '/v1/pairings',
            body: {},
        });
        expect(pairing).toEqual({ ok: true, status: 200, body: { code: 'K7QX-92MD', expiresAt: 1 } });

        for (const blockedPath of [
            '/v1/pair',
            '/v1/pair/',
            '/v1/PAIR?x=1',
            '/v1/worker/connect',
            '/v1/spaces/../pair',
        ]) {
            const response = await bridge.request({
                connectionId: CLOUD_BACKEND_CONNECTION_ID,
                method: 'GET',
                path: blockedPath,
            });
            expect(response).toMatchObject({ ok: false, status: 403, error: 'forbidden' });
        }
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('fails closed on 401 in ensureWorkspace and emits refreshed tokens via onToken', async () => {
        let token: string | null = 'stale-token';
        const refreshToken = vi.fn(async () => {
            token = 'fresh-token';
            return token;
        });
        let healthStatus = 200;
        const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const headers = new Headers(init?.headers);
            if (headers.get('authorization') === 'Bearer stale-token') {
                return Response.json({ error: 'unauthorized' }, { status: 401 });
            }
            if (String(input).endsWith('/daemon/v1/health')) {
                return Response.json(
                    healthStatus === 401 ? { error: 'unauthorized', message: 'Session expired' } : { ok: true },
                    { status: healthStatus }
                );
            }
            return Response.json({ ok: true });
        }) as unknown as typeof fetch;

        const { bridge, onToken } = createWebBackendsBridge({
            origin: 'https://cloud.clowdy.app',
            getToken: () => token,
            refreshToken,
            fetch: fetchMock,
        });

        const emitted: string[] = [];
        const stopTokens = onToken(next => emitted.push(next));
        const statuses: string[] = [];
        const stopStatus = bridge.onChange(list => statuses.push(list[0]!.status));

        // Two concurrent 401s coalesce to one refreshToken call and emit one token update.
        await Promise.all([
            bridge.request({ connectionId: 'cloud', method: 'GET', path: '/v1/spaces' }),
            bridge.request({ connectionId: 'cloud', method: 'GET', path: '/v1/machines' }),
        ]);
        expect(refreshToken).toHaveBeenCalledTimes(1);
        expect(emitted).toEqual(['fresh-token']);

        healthStatus = 401;
        await expect(bridge.ensureWorkspace!({ connectionId: 'cloud', machineId: 'mach_1' })).rejects.toThrow(
            'Sign in again to connect to this machine'
        );
        expect(statuses.at(-1)).toBe('unauthorized');

        stopTokens();
        stopStatus();
    });

    it('returns an initial connected snapshot from initialSession immediately while hydrating /v1/identity in background', async () => {
        let resolveIdentity!: (value: Response) => void;
        const identityGate = new Promise<Response>(resolve => {
            resolveIdentity = resolve;
        });
        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            expect(String(input)).toBe('https://cloud.clowdy.app/v1/identity');
            return identityGate;
        }) as unknown as typeof fetch;

        const { bridge } = createWebBackendsBridge({
            origin: 'https://cloud.clowdy.app',
            initialSession: { backendId: 'backend_1', userId: 'usr_1' },
            getToken: () => 'live-token',
            fetch: fetchMock,
        });

        const updates: Array<string | undefined> = [];
        const stop = bridge.onChange(list => updates.push(list[0]?.user?.name));

        const initial = await bridge.list();
        expect(initial).toHaveLength(1);
        expect(initial[0]).toMatchObject({
            id: CLOUD_BACKEND_CONNECTION_ID,
            backendId: 'backend_1',
            status: 'connected',
            user: { id: 'usr_1', name: '' },
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);

        resolveIdentity(
            Response.json({
                backendId: 'backend_1',
                protocol: 1,
                principal: { backendId: 'backend_1', kind: 'client', userId: 'usr_1' },
                user: { id: 'usr_1', name: 'Ada', disabled: false },
            })
        );
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(updates).toContain('Ada');
        stop();
    });
});
