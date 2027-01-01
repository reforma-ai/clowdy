// @vitest-environment happy-dom
import { BACKEND_WORKSPACE_LIVE_OPERATIONS, WORKSPACE_CONTRACT_REVISION } from '@clowdy/protocol';
import { describe, expect, it, vi } from 'vitest';

import { createWebBackendsBridge } from './features/backends/webBackends';
import { createDesktopRoot, createWebRoot } from './root';
import { RootStore } from './stores/RootStore';

import type { DesktopBridge } from './bridge/bridge';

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

describe('createDesktopRoot direct SSH', () => {
    it('wires direct SSH and follows its address changes without reloading a window with no local daemon', async () => {
        let onDaemonChange!: Parameters<DesktopBridge['onDaemonChange']>[0];
        const ensureDaemon = vi.fn(async (environmentId: string) => ({
            daemonId: `ssh:${environmentId}`,
            environmentId,
            url: 'http://127.0.0.1:4444',
            token: 'token',
            status: 'connected' as const,
        }));
        const stopSync = vi.fn();
        const sync = vi.spyOn(RootStore.prototype, 'watchDirectSshDaemons').mockReturnValue(stopSync);
        const reload = vi.spyOn(location, 'reload').mockImplementation(() => undefined);
        const previousDesktop = window.desktop;
        window.desktop = {
            remote: {
                state: async () => ({ environments: [], statuses: {} }),
                onChange: () => () => undefined,
                ensureDaemon,
            },
            onDaemonChange: (listener: (address: { daemonId?: string; url: string; token: string }) => void) => {
                onDaemonChange = listener;
                return () => undefined;
            },
            getUpdateStatus: async () => ({ ready: null }),
            onUpdateStatus: () => () => undefined,
        } as unknown as DesktopBridge;
        let dispose: (() => void) | undefined;
        try {
            const app = await createDesktopRoot();
            dispose = app.dispose;
            const applyChange = vi.spyOn(app.root, 'applyDaemonChange');
            const entry = await app.root.daemons.openSsh('env_1');
            expect(ensureDaemon).toHaveBeenCalledWith('env_1');
            expect(entry.kind).toBe('ssh');
            expect(sync).toHaveBeenCalledTimes(1);
            const address = { daemonId: 'ssh:env_1', url: 'http://127.0.0.1:5555', token: 'rotated' };
            onDaemonChange(address);
            expect(applyChange).toHaveBeenCalledWith(address);
            expect(reload).not.toHaveBeenCalled();
            onDaemonChange({ daemonId: 'local', url: 'http://127.0.0.1:6666', token: 'local' });
            expect(reload).toHaveBeenCalledTimes(1);
            dispose();
            dispose = undefined;
            expect(stopSync).toHaveBeenCalledTimes(1);
        } finally {
            dispose?.();
            window.desktop = previousDesktop;
            sync.mockRestore();
            reload.mockRestore();
        }
    });
});
