// @vitest-environment happy-dom
import * as m from '@clowdy/i18n/messages';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createUnavailableTransport } from '../../daemon/config';
import { Shell } from '../../shell/Shell';
import { RootStore, RootStoreProvider } from '../../stores';
import { Backends } from '../backends/backendsStore';
import { createWebBackendsBridge } from '../backends/webBackends';
import { SettingsWindow } from '../settings/SettingsWindow';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function memoryStorage() {
    const data: Record<string, string> = {};
    return {
        getItem: (key: string) => data[key] ?? null,
        setItem: (key: string, value: string) => {
            data[key] = value;
        },
        removeItem: (key: string) => {
            delete data[key];
        },
    };
}

describe('cloudOnly workspace UI', () => {
    let container: HTMLDivElement;
    let reactRoot: Root;
    let root: RootStore;
    let backends: Backends;

    beforeEach(async () => {
        container = document.createElement('div');
        document.body.append(container);
        reactRoot = createRoot(container);
        backends = new Backends();

        const routes: Record<string, unknown> = {
            '/v1/identity': {
                backendId: 'backend_cloud',
                protocol: 1,
                principal: { backendId: 'backend_cloud', kind: 'client', userId: 'usr_1' },
                user: { id: 'usr_1', name: 'Ada', disabled: false },
            },
            '/v1/machines': [],
            '/v1/teams': [{ id: 'team_1', name: 'Core', role: 'owner', createdAt: 1 }],
            '/v1/spaces': [{ id: 'spc_1', name: 'Cloud App', teamId: 'team_1', createdAt: 1 }],
            '/v1/spaces/spc_1/tasks': {
                revision: 1,
                statuses: [],
                tasks: [],
                labels: [],
                links: [],
            },
            '/v1/spaces/spc_1/folders': [],
            '/v1/spaces/spc_1/assignees': [],
        };

        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            const url = new URL(String(input));
            const key = `${url.pathname}${url.search}`;
            const body = routes[key] ?? routes[url.pathname];
            if (body !== undefined) return Response.json(body);
            return Response.json({ error: 'not_found' }, { status: 404 });
        }) as unknown as typeof fetch;

        const { bridge } = createWebBackendsBridge({
            origin: 'https://cloud.clowdy.app',
            getToken: () => 'live-token',
            fetch: fetchMock,
        });

        root = new RootStore(createUnavailableTransport('Local daemon is unavailable', false), {
            storage: memoryStorage(),
            backends,
            ensureWorkspace: bridge.ensureWorkspace,
            cloudOnly: true,
        });
        root.watchLinks();
        await backends.start(bridge, undefined).loaded;
        await backends.refresh();
        await root.load();
        await root.refreshSharedSpaces(true);
    });

    afterEach(() => {
        act(() => reactRoot.unmount());
        container.remove();
        root.dispose();
        backends.start(undefined, undefined);
    });

    it('renders the normal workspace shell with a disabled composer and add-device action when zero machines exist', async () => {
        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <Shell />
                </RootStoreProvider>
            );
            await root.selectedProject?.load();
        });

        const connectLabel = m.desktop_connections_connect_machine();
        const addDevice = Array.from(container.querySelectorAll('button')).find(button =>
            button.textContent?.includes(connectLabel)
        );
        expect(addDevice).toBeDefined();
        expect(container.textContent).toContain('Add a device to start chats in this Space');
        expect(
            container.querySelector('[aria-disabled="true"], textarea[disabled], [contenteditable="false"]')
        ).not.toBeNull();

        await act(async () => {
            addDevice!.click();
        });
        expect(root.ui.settingsOpen).toBe(true);
        expect(root.ui.settingsPage).toBe('machines');
    });

    it('omits desktop-only Settings pages and This computer section in cloudOnly mode', async () => {
        await act(async () => {
            root.ui.openSettings('appearance');
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <SettingsWindow />
                </RootStoreProvider>
            );
        });

        const sidebarText = container.textContent ?? '';
        expect(sidebarText).toContain('Appearance');
        expect(sidebarText).toContain('Spaces');
        expect(sidebarText).toContain('Cloud & Devices');
        expect(sidebarText).not.toContain('Dictation');
        expect(sidebarText).not.toContain('System access');

        await act(async () => {
            root.ui.showSettingsPage('machines');
        });
        expect(container.textContent).not.toContain('This computer');

        await act(async () => {
            root.ui.showSettingsPage('providers');
        });
        expect(container.textContent).toContain('Add a machine to configure providers, skills, and tools');
    });

    it('shows the disabled composer with machineStatusError instead of daemon unreachable when auto-ensure fails', async () => {
        act(() => reactRoot.unmount());
        container.remove();
        root.dispose();
        backends.start(undefined, undefined);

        container = document.createElement('div');
        document.body.append(container);
        reactRoot = createRoot(container);
        backends = new Backends();

        const routes: Record<string, unknown> = {
            '/v1/identity': {
                backendId: 'backend_cloud',
                protocol: 1,
                principal: { backendId: 'backend_cloud', kind: 'client', userId: 'usr_1' },
                user: { id: 'usr_1', name: 'Ada', disabled: false },
            },
            '/v1/machines': [
                {
                    id: 'mach_1',
                    name: 'Studio Mac',
                    platform: 'darwin',
                    ownerUserId: 'usr_1',
                    online: true,
                    spaceIds: ['spc_1'],
                    createdAt: 1,
                    workspace: { access: 'owner' },
                },
            ],
            '/v1/teams': [{ id: 'team_1', name: 'Core', role: 'owner', createdAt: 1 }],
            '/v1/spaces': [{ id: 'spc_1', name: 'Cloud App', teamId: 'team_1', createdAt: 1 }],
            '/v1/spaces/spc_1/tasks': {
                revision: 1,
                statuses: [],
                tasks: [],
                labels: [],
                links: [],
            },
            '/v1/spaces/spc_1/folders': [],
            '/v1/spaces/spc_1/assignees': [],
        };

        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            const url = new URL(String(input));
            if (url.pathname === '/v1/machines/mach_1/spaces/spc_1/ensure') {
                return Response.json({ error: 'conflict', message: 'Machine is busy' }, { status: 409 });
            }
            const body = routes[url.pathname];
            if (body !== undefined) return Response.json(body);
            return Response.json({ error: 'not_found' }, { status: 404 });
        }) as unknown as typeof fetch;

        const { bridge } = createWebBackendsBridge({
            origin: 'https://cloud.clowdy.app',
            getToken: () => 'live-token',
            fetch: fetchMock,
        });

        root = new RootStore(createUnavailableTransport('Local daemon is unavailable', false), {
            storage: memoryStorage(),
            backends,
            ensureWorkspace: bridge.ensureWorkspace,
            cloudOnly: true,
        });
        root.watchLinks();
        await backends.start(bridge, undefined).loaded;
        await backends.refresh();
        await root.load();
        await root.refreshSharedSpaces(true);

        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <Shell />
                </RootStoreProvider>
            );
            await root.selectedProject?.load();
        });
        await act(async () => {
            await Promise.resolve();
            await Promise.resolve();
        });

        expect(container.textContent).toContain('Machine is busy');
        expect(container.textContent).not.toContain(m.desktop_unreachable());
    });
});
