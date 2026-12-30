// @vitest-environment happy-dom
import { BACKEND_WORKSPACE_LIVE_OPERATIONS, WORKSPACE_CONTRACT_REVISION } from '@clowdy/protocol';
import { describe, expect, it, vi } from 'vitest';

import { createWebBackendsBridge } from './features/backends/webBackends';
import { createWebRoot } from './root';

const IDENTITY = {
    backendId: 'bk_1',
    protocol: 1,
    principal: { backendId: 'bk_1', kind: 'client', userId: 'usr_1' },
    user: { id: 'usr_1', name: 'Ada', disabled: false },
};

describe('createWebRoot', () => {
    it('forwards binding.refreshToken to enrolled HttpTransport for single-flight 401 recovery', async () => {
        let token: string | null = 'initial-token';
        let expireNextDaemonHealth = false;
        const refreshToken = vi.fn(async () => {
            token = 'refreshed-token';
            return token;
        });
        const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            const auth = new Headers(init?.headers).get('authorization');
            if (url.endsWith('/v1/identity')) {
                return Response.json(IDENTITY);
            }
            if (url.endsWith('/daemon/v1/health')) {
                if (expireNextDaemonHealth && auth === 'Bearer initial-token') {
                    return Response.json({ error: 'unauthorized' }, { status: 401 });
                }
                return Response.json({ ok: true, protocol: 2 });
            }
            return Response.json([]);
        }) as unknown as typeof fetch;

        const { bridge, onToken } = createWebBackendsBridge({
            origin: 'https://cloud.clowdy.app',
            getToken: () => token,
            refreshToken,
            fetch: fetchMock,
        });

        vi.stubGlobal('fetch', fetchMock);
        const { root, dispose } = createWebRoot({
            backendsBridge: bridge,
            onTokenChange: onToken,
        });

        try {
            const entry = await root.daemons.openEnrolled({
                connectionId: 'cloud',
                machineId: 'mach_1',
                backendId: 'bk_1',
            });
            expect(entry.status).toBe('connected');

            // Subsequent 401 on the enrolled HttpTransport triggers single-flight refreshToken and retries cleanly.
            expireNextDaemonHealth = true;
            await expect(entry.transport.getHealth()).resolves.toMatchObject({ ok: true });
            expect(refreshToken).toHaveBeenCalledTimes(1);
        } finally {
            dispose();
            vi.unstubAllGlobals();
        }
    });

    it('knows what a device can do from its first connection', async () => {
        const workspace = {
            operations: BACKEND_WORKSPACE_LIVE_OPERATIONS,
            revision: WORKSPACE_CONTRACT_REVISION,
        };
        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            const url = String(input);
            // A connection nobody is signed in to loses its devices.
            if (url.endsWith('/v1/identity')) return Response.json(IDENTITY);
            return url.endsWith('/daemon/v1/health')
                ? Response.json({ ok: true, protocol: 2, workspace })
                : Response.json([]);
        }) as unknown as typeof fetch;
        const { bridge, onToken } = createWebBackendsBridge({
            origin: 'https://cloud.clowdy.app',
            getToken: () => 'token',
            fetch: fetchMock,
        });
        vi.stubGlobal('fetch', fetchMock);
        const { root, dispose } = createWebRoot({ backendsBridge: bridge, onTokenChange: onToken });
        try {
            const entry = await root.daemons.openEnrolled({ connectionId: 'cloud', machineId: 'mach_1' });
            expect(entry.status).toBe('connected');
            expect(entry.transport.capabilities).toMatchObject({ deviceBrowserTabs: true, hostedBrowserStream: true });
        } finally {
            dispose();
            vi.unstubAllGlobals();
        }
    });
});
