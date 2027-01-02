// @vitest-environment happy-dom
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./Screen', async importOriginal => ({
    Screen: observer((await importOriginal<typeof import('./Screen')>()).Screen),
}));
vi.mock('./AgentList', async importOriginal => ({
    AgentList: observer((await importOriginal<typeof import('./AgentList')>()).AgentList),
}));
vi.mock('../sidePanel/SidePanelRail', async importOriginal => ({
    SidePanelRail: observer((await importOriginal<typeof import('../sidePanel/SidePanelRail')>()).SidePanelRail),
}));
vi.mock('../chats/InfoTab', async importOriginal => ({
    InfoTab: observer((await importOriginal<typeof import('../chats/InfoTab')>()).InfoTab),
}));

import { resolveChannelConfig } from '../../daemon/channelConfig';
import { createUnavailableTransport } from '../../daemon/config';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { deviceStatusBecomes, deviceStatusText } from '../../shell/deviceStatusText.testing';
import { Shell } from '../../shell/Shell';
import { RootStore, RootStoreProvider } from '../../stores';
import { Backends } from '../backends/backendsStore';
import { deviceOrder } from '../backends/deviceOrder';
import { keyOf } from '../backends/sharedSpaceDirectory';
import { createWebBackendsBridge } from '../backends/webBackends';
import { draftOf, hasDraftWords, newChatDraftKey } from '../chats/composerDrafts';
import { composerEngine } from '../chats/composerEngine';
import { buttonNamed, press, settle, type } from '../remote/testing';
import { SettingsWindow } from '../settings/SettingsWindow';
import { spaceSwitcher } from './spaceSwitcherPreference';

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
    let routes: Record<string, unknown>;
    let confirmationRequests: unknown[];

    beforeEach(async () => {
        container = document.createElement('div');
        document.body.append(container);
        reactRoot = createRoot(container);
        backends = new Backends();
        confirmationRequests = [];

        const firstDevice = {
            id: 'first_device',
            name: 'MacBook',
            ownerUserId: 'usr_1',
            platform: 'darwin',
            online: false,
            workspace: { access: 'owner' },
        };
        routes = {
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

        const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = new URL(String(input));
            if (init?.method === 'POST' && url.pathname === '/v1/client-trust/request') {
                confirmationRequests.push(JSON.parse(String(init.body)));
                const request = {
                    id: 'first_browser_request',
                    clientId: 'browser:current',
                    name: 'Browser',
                    expiresAt: Date.now() + 60_000,
                    numberMatch: { number: '048' },
                };
                routes['/v1/client-trust'] = {
                    id: 'browser:current',
                    trusted: false,
                    requests: [request],
                    clients: [],
                };
                return Response.json(request);
            }
            if (init?.method === 'POST' && url.pathname === '/v1/controller-pairings/redeem') {
                const { code } = JSON.parse(String(init.body)) as { code: string };
                if (code === 'EXPD2345') {
                    return Response.json(
                        {
                            error: 'invalid',
                            message:
                                'The pairing code is invalid or expired. Get a new code from the device you want to control.',
                        },
                        { status: 400 }
                    );
                }
                routes['/v1/machines'] = [firstDevice];
                return Response.json({ machine: firstDevice });
            }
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

    it('shows confirmation only after the first remote-access device is enrolled', async () => {
        routes['/v1/client-trust'] = { id: 'browser:current', trusted: false, requests: [], clients: [] };
        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <Shell />
                </RootStoreProvider>
            );
            await root.selectedProject?.load();
        });
        await settle();

        expect(container.textContent).toContain(m.desktop_first_device_title());
        expect(confirmationRequests).toEqual([]);

        routes['/v1/machines'] = [
            {
                id: 'enrolled_mac',
                name: 'Enrolled Mac',
                ownerUserId: 'usr_1',
                platform: 'darwin',
                online: true,
                controllerRequired: true,
                spaceIds: ['spc_1'],
                workspace: { access: 'none' },
            },
        ];
        await act(async () => {
            await backends.refresh();
        });
        await settle();

        expect(container.textContent).not.toContain(m.desktop_first_device_title());
        expect(buttonNamed(container, m.desktop_connections_connect_machine())).toBeUndefined();
        expect(container.querySelector('main')?.textContent).toContain('048');
        expect(confirmationRequests).toEqual([expect.objectContaining({ numberMatch: true })]);
    });

    it('keeps device pairing available when the server does not support account confirmation', async () => {
        routes['/v1/machines'] = [
            {
                id: 'legacy_mac',
                name: 'Legacy Mac',
                ownerUserId: 'usr_1',
                platform: 'darwin',
                online: true,
                controllerRequired: true,
                spaceIds: ['spc_1'],
                workspace: { access: 'none' },
            },
        ];
        await act(async () => {
            await backends.refresh();
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <Shell />
                </RootStoreProvider>
            );
            await root.selectedProject?.load();
        });
        await settle();

        await press(buttonNamed(container, m.desktop_connections_connect_machine()));
        await settle();
        expect(
            document.body.querySelector(`input[aria-label="${m.desktop_connections_pairing_code()}"]`)
        ).not.toBeNull();
        expect(confirmationRequests).toEqual([]);
        await press(buttonNamed(document.body, m.common_close()));
    });

    afterEach(() => {
        deviceOrder.reset();
        act(() => reactRoot.unmount());
        container.remove();
        root.dispose();
        backends.start(undefined, undefined);
    });

    it('guides first-device setup without a chat sidebar or composer and connects directly to this Space', async () => {
        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <Shell />
                </RootStoreProvider>
            );
            await root.selectedProject?.load();
        });

        expect(container.textContent).toContain(m.desktop_first_device_title());
        expect(container.textContent).toContain('Settings → Devices → This device');
        expect(container.querySelector(`[aria-label="${m.desktop_conversation_new_chat()}"]`)).toBeNull();
        expect(container.querySelector(`[aria-label="${m.desktop_conversation_message()}"]`)).toBeNull();

        await press(buttonNamed(container, m.desktop_connections_connect_machine()));
        await settle();
        const code = document.body.querySelector<HTMLInputElement>('input[aria-label="Pairing code"]');
        expect(code).not.toBeNull();
        expect(root.ui.settingsOpen).toBe(false);

        await type(code!, 'ABCD2345');
        await press(buttonNamed(document.body, m.desktop_connections_connect()));
        await settle();

        expect(container.textContent).not.toContain(m.desktop_first_device_title());
        expect(container.querySelector('[data-device-header="enrolled:cloud:first_device"]')).toBeNull();
        expect(container.querySelector(`[aria-label="${m.desktop_conversation_new_chat()}"]`)).not.toBeNull();
        expect(container.querySelector(`[aria-label="${m.desktop_conversation_message()}"]`)).toBeNull();
    });

    it('opens the automations of the Space for a person who has no device', async () => {
        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <Shell />
                </RootStoreProvider>
            );
            await root.selectedProject?.load();
        });
        expect(container.textContent).toContain(m.desktop_first_device_title());

        await press(container.querySelector<HTMLButtonElement>('[data-automations-trigger]')!);
        await settle();

        expect(container.querySelector('[data-automations-page]')).not.toBeNull();
    });

    it('keeps the browser signed in and lets the user retry after an expired pairing code', async () => {
        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <Shell />
                </RootStoreProvider>
            );
            await root.selectedProject?.load();
        });

        await press(buttonNamed(container, m.desktop_connections_connect_machine()));
        await settle();
        const code = document.body.querySelector<HTMLInputElement>(
            `input[aria-label="${m.desktop_connections_pairing_code()}"]`
        )!;

        await type(code, 'EXPD2345');
        await press(buttonNamed(document.body, m.desktop_connections_connect()));
        await settle();

        expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(
            'The pairing code is invalid or expired'
        );
        expect(code.isConnected).toBe(true);

        await type(code, 'ABCD2345');
        await press(buttonNamed(document.body, m.desktop_connections_connect()));
        await settle();

        expect(container.textContent).not.toContain(m.desktop_first_device_title());
        expect(container.querySelector(`[aria-label="${m.desktop_conversation_new_chat()}"]`)).not.toBeNull();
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
        expect(sidebarText).toContain('Devices');
        expect(sidebarText).not.toContain('Dictation');
        expect(sidebarText).not.toContain('Security');

        await act(async () => {
            root.ui.showSettingsPage('machines');
        });
        expect(container.textContent).not.toContain('This computer');

        await act(async () => {
            root.ui.showSettingsPage('providers');
        });
        expect(container.textContent).toContain(m.desktop_settings_no_device());
    });

    it('shows a retryable device error without a composer when auto-ensure fails', async () => {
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

        let ensureCalls = 0;
        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            const url = new URL(String(input));
            if (url.pathname === '/v1/machines/mach_1/spaces/spc_1/ensure') {
                ensureCalls++;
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

        expect(container.querySelector(`[aria-label="${m.desktop_conversation_message()}"]`)).toBeNull();
        const retryBtn = Array.from(container.querySelectorAll('button')).find(btn =>
            btn.textContent?.includes(m.desktop_retry())
        );
        expect(retryBtn).toBeDefined();
        expect(buttonNamed(container, m.desktop_settings_edit_space_folders_action())).toBeDefined();
        await act(async () => {
            retryBtn!.click();
            await Promise.resolve();
            await Promise.resolve();
        });
        expect(ensureCalls).toBeGreaterThanOrEqual(2);
    });

    it('keeps the Space switcher and invitations available in an empty organization', async () => {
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
            '/v1/machines': [],
            '/v1/organizations': [
                { id: 'org_per', shortId: 'per001', name: 'Personal', role: 'admin', personal: true },
                { id: 'org_empty', shortId: 'emp001', name: 'Reforma', role: 'admin' },
                { id: 'org_studio', shortId: 'stu001', name: 'Studio', role: 'member' },
            ],
            '/v1/teams': [
                { id: 'org_per', name: 'Personal', role: 'owner', createdAt: 1 },
                { id: 'org_empty', name: 'Reforma', role: 'admin', createdAt: 2 },
            ],
            '/v1/spaces': [
                { id: 'spc_per', name: 'Personal', teamId: 'org_per', personal: true, createdAt: 1 },
                { id: 'spc_site', name: 'Website', teamId: 'org_studio', createdAt: 2 },
            ],
            '/v1/invitations/mine': [
                {
                    id: 'inv_pending',
                    teamId: 'org_gamma',
                    role: 'member',
                    spaceAccess: 'all',
                    state: 'pending',
                    expiresAt: Date.now() + 86_400_000,
                    createdAt: 1,
                    organization: { id: 'org_gamma', shortId: 'gam001', name: 'Gamma Lab' },
                },
            ],
            '/v1/spaces/spc_per/tasks': { revision: 1, statuses: [], tasks: [], labels: [], links: [] },
            '/v1/spaces/spc_per/folders': [],
            '/v1/spaces/spc_per/assignees': [],
        };

        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            const url = new URL(String(input));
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
        });

        expect(root.navigationProjects.map(p => p.name)).toEqual(['Personal']);
        expect(container.textContent).toContain("You're invited to Gamma Lab");

        await act(async () => {
            root.setActiveOrganization('org_empty');
        });

        expect(container.querySelector('header button[aria-label^="Organization:"]')).toBeNull();
        expect(root.navigationProjects).toEqual([]);
        expect(container.textContent).toContain('No Spaces in Reforma');
        expect(container.textContent).toContain("You're invited to Gamma Lab");
        expect(
            [...container.querySelectorAll('button[data-space-card-row]')].map(tab => tab.getAttribute('aria-label'))
        ).toEqual(['Personal', 'Website']);
        expect(container.querySelector('button[aria-label="Manage spaces"]')).not.toBeNull();

        await press(container.querySelector('button[data-space-card-row][aria-label="Website"]'));
        await vi.waitFor(() => expect(root.selectedProject?.project.name).toBe('Website'));
        expect(root.activeOrganizationId).toBe('org_studio');

        // Local Desktop projects (Personal + unlinked local) must NOT leak when switching to a team Organization.
        const desktopRoot = new RootStore(new FixtureTransport(), {
            storage: memoryStorage(),
            backends,
            ensureWorkspace: bridge.ensureWorkspace,
            cloudOnly: false,
        });
        await desktopRoot.load();
        await desktopRoot.refreshSharedSpaces(true);
        expect(desktopRoot.navigationProjects.some(p => p.name === 'Personal' || p.id.startsWith('p-'))).toBe(true);
        desktopRoot.setActiveOrganization('org_empty');
        expect(desktopRoot.navigationProjects).toEqual([]);
        desktopRoot.dispose();
    });

    it('opens a streamed browser from the web tools rail on the bound device', async () => {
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
                    name: 'Linux worker',
                    platform: 'linux',
                    ownerUserId: 'usr_1',
                    online: true,
                    spaceIds: ['spc_1'],
                    createdAt: 1,
                    workspace: { access: 'owner' },
                },
            ],
            '/v1/teams': [{ id: 'team_1', name: 'Core', role: 'owner', createdAt: 1 }],
            '/v1/spaces': [{ id: 'spc_1', name: 'Cloud App', teamId: 'team_1', createdAt: 1 }],
            '/v1/spaces/spc_1/tasks': { revision: 1, statuses: [], tasks: [], labels: [], links: [] },
            '/v1/spaces/spc_1/folders': [],
            '/v1/spaces/spc_1/assignees': [],
        };

        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            const url = new URL(String(input));
            const body = routes[url.pathname];
            if (body !== undefined) return Response.json(body);
            return Response.json({ error: 'not_found' }, { status: 404 });
        }) as unknown as typeof fetch;

        const { bridge } = createWebBackendsBridge({
            origin: 'https://cloud.clowdy.app',
            getToken: () => 'live-token',
            fetch: fetchMock,
        });

        const hostedBrowser = vi.fn(async () => ({}));
        const openHostedBrowserStream = vi.fn(() => ({
            close: vi.fn(),
            acknowledge: vi.fn(),
            control: vi.fn(),
        }));
        const remoteTransport = Object.assign(new FixtureTransport(), {
            capabilities: { ...resolveChannelConfig({ backendTunnel: true }).capabilities, hostedBrowserStream: true },
            hostedBrowser,
            openHostedBrowserStream,
        });
        const remoteSnap = await remoteTransport.getRootSnapshot();
        const remoteProjectId = remoteSnap.projects[0]!.id;
        vi.spyOn(remoteTransport, 'getRootSnapshot').mockResolvedValue({
            ...remoteSnap,
            spaceLinks: [{ projectId: remoteProjectId, backendId: 'backend_cloud', spaceId: 'spc_1' }],
        });
        routes['/v1/machines/mach_1/spaces/spc_1/ensure'] = {
            spaceId: 'spc_1',
            projectId: remoteProjectId,
            folders: [],
        };
        routes['/v1/machines/mach_1/daemon/v1/health'] = { ok: true };

        root = new RootStore(createUnavailableTransport('Local daemon is unavailable', false), {
            storage: memoryStorage(),
            backends,
            ensureWorkspace: bridge.ensureWorkspace,
            createEnrolledTransport: () => remoteTransport,
            cloudOnly: true,
        });
        root.watchLinks();
        await backends.start(bridge, undefined).loaded;
        await backends.refresh();
        await root.load();
        await root.refreshSharedSpaces(true);
        await root.selectedProject?.load();

        await root.ensureEnrolledSpace({
            connectionId: backends.connections[0]!.id,
            machineId: 'mach_1',
            backendId: 'backend_cloud',
            spaceId: 'spc_1',
        });

        expect(root.projectScreenReady).toBe(true);
        expect(root.backendOnlySelected).toBe(true);
        expect(root.hasActivePlace).toBe(true);

        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <Shell />
                </RootStoreProvider>
            );
        });

        await press(container.querySelector('nav[aria-label="Panel tabs"] button[data-drag-hover-key="browser"]'));
        const address = await vi.waitFor(() => {
            const input = container.querySelector<HTMLInputElement>('input[aria-label="Address or search"]');
            expect(input).not.toBeNull();
            return input!;
        });
        const url = 'http://localhost:5173/';
        await type(address, url);
        await act(async () =>
            address.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
        );
        expect(hostedBrowser).toHaveBeenCalledExactlyOnceWith(
            remoteProjectId,
            { action: 'open', url, sessionId: expect.any(String) },
            expect.any(AbortSignal)
        );
        expect(openHostedBrowserStream).toHaveBeenCalledExactlyOnceWith(
            remoteProjectId,
            expect.any(String),
            expect.any(Object)
        );
    });

    it('shows staged Reforma loaders during spaces, devices, and machine snapshot loading and opens the first chat instead of DraftChat', async () => {
        act(() => reactRoot.unmount());
        container.remove();
        root.dispose();
        backends.start(undefined, undefined);

        container = document.createElement('div');
        document.body.append(container);
        reactRoot = createRoot(container);
        backends = new Backends();

        let releaseSpaces!: () => void;
        const spacesGate = new Promise<void>(resolve => {
            releaseSpaces = resolve;
        });
        let releaseMachines!: () => void;
        const machinesGate = new Promise<void>(resolve => {
            releaseMachines = resolve;
        });
        let releaseProjectSnapshot!: () => void;
        const projectSnapshotGate = new Promise<void>(resolve => {
            releaseProjectSnapshot = resolve;
        });

        const remoteTransport = new FixtureTransport();
        const remoteRootSnap = await remoteTransport.getRootSnapshot();
        const remoteProjectId = remoteRootSnap.projects.find(p => !p.personal)!.id;
        const remoteProjectSnap = await remoteTransport.getProjectSnapshot(remoteProjectId);
        vi.spyOn(remoteTransport, 'getRootSnapshot').mockResolvedValue({
            ...remoteRootSnap,
            spaceLinks: [{ projectId: remoteProjectId, backendId: 'backend_cloud', spaceId: 'spc_1' }],
        });
        const snapshotSpy = vi.spyOn(remoteTransport, 'getProjectSnapshot').mockImplementation(async () => {
            await projectSnapshotGate;
            return remoteProjectSnap;
        });

        const routes: Record<string, unknown> = {
            '/v1/identity': {
                backendId: 'backend_cloud',
                protocol: 1,
                principal: { backendId: 'backend_cloud', kind: 'client', userId: 'usr_1' },
                user: { id: 'usr_1', name: 'Ada', disabled: false },
            },
            '/v1/teams': [{ id: 'team_1', name: 'Core', role: 'owner', createdAt: 1 }],
            '/v1/spaces/spc_1/tasks': { revision: 1, statuses: [], tasks: [], labels: [], links: [] },
            '/v1/spaces/spc_1/folders': [],
            '/v1/spaces/spc_1/assignees': [],
            '/v1/machines/mach_1/daemon/v1/health': { ok: true },
            '/v1/machines/mach_1/spaces/spc_1/ensure': {
                spaceId: 'spc_1',
                projectId: remoteProjectId,
                folders: [],
            },
        };

        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            const url = new URL(String(input));
            if (url.pathname === '/v1/spaces') {
                await spacesGate;
                return Response.json([{ id: 'spc_1', name: 'Cloud App', teamId: 'team_1', createdAt: 1 }]);
            }
            if (url.pathname === '/v1/machines') {
                await machinesGate;
                return Response.json([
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
                ]);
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
            createEnrolledTransport: () => remoteTransport,
            cloudOnly: true,
        });
        root.watchLinks();
        const backendsStarted = backends.start(bridge, undefined);
        const loadPromise = root.load();

        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <Shell />
                </RootStoreProvider>
            );
        });
        await backendsStarted.loaded;
        void backends.refresh();

        // Phase 1: Spaces still loading -> never flashes "Add a space".
        expect(root.phase).toBe('loading');
        expect(container.textContent).toContain(m.desktop_loading_spaces());
        expect(container.textContent).not.toContain(m.desktop_add_space());

        await act(async () => {
            releaseSpaces();
            await loadPromise;
            await root.selectedProject?.load();
        });

        // Phase 2: Space is known, waiting for the machine directory -> centered loader stays on Connecting to your devices
        // without flashing an empty sidebar, Activity unavailable, or a corner toast.
        expect(root.phase).toBe('ready');
        expect(root.isWebInitialLoading).toBe(true);
        expect(root.activity.status).toBe('loading');
        expect(deviceStatusText()).toBeUndefined();
        expect(container.textContent).toContain(m.desktop_connecting_to_devices());
        expect(container.textContent).not.toContain(m.desktop_settings_activity_unavailable());
        expect(container.querySelector('[data-project-sidebar]')).toBeNull();
        expect(container.textContent).not.toContain(m.desktop_first_device_title());

        await act(async () => {
            releaseMachines();
            await new Promise(resolve => setTimeout(resolve, 25));
        });

        // Phase 3: Machine directory arrived, project snapshot loading -> centered loader names Studio Mac
        // instead of showing a corner toast or an empty workspace before the first device is ready.
        expect(snapshotSpy).toHaveBeenCalled();
        expect({
            selectedId: root.selectedProjectId,
            backendOnly: root.backendOnlySelected,
            bindings: root.projectBindings(root.selectedProjectId!).map(b => ({
                id: b.daemonId,
                status: b.status,
                stateStatus: b.state?.status,
                backendOnly: b.state?.backendOnly,
            })),
        }).toEqual({
            selectedId: root.selectedProjectId,
            backendOnly: true,
            bindings: [
                {
                    id: 'enrolled:cloud:mach_1',
                    status: 'connected',
                    stateStatus: 'loading',
                    backendOnly: false,
                },
            ],
        });
        expect(root.hasActivePlace).toBe(false);
        expect(root.isWebInitialLoading).toBe(true);
        expect(container.querySelector('[data-device-section="enrolled:cloud:mach_1"]')).toBeNull();
        expect(deviceStatusText()).toBeUndefined();
        expect(container.textContent).toContain(m.desktop_syncing_name({ name: 'Studio Mac' }));
        expect(container.textContent).not.toContain(m.desktop_loading_chats_from_device({ machine: 'Studio Mac' }));
        expect(container.textContent).not.toContain(m.desktop_conversation_no_chats());

        await act(async () => {
            releaseProjectSnapshot();
            await new Promise(resolve => setTimeout(resolve, 25));
        });

        // Phase 4: Snapshot ready -> the toast clears, chats appear under Studio Mac, and DraftChat did not hijack.
        expect(root.hasActivePlace).toBe(true);
        expect(root.selectedProjectUi?.draft).toBe(false);
        expect(deviceStatusText()).toBeUndefined();
        expect(container.querySelector('[data-device-section="enrolled:cloud:mach_1"]')?.textContent).toContain(
            remoteProjectSnap.chats[0]!.title
        );
    });

    it('requests omitTasks=1 and defers worktree/git/info reads until the open chat stream settles', async () => {
        act(() => reactRoot.unmount());
        container.remove();
        root.dispose();
        backends.start(undefined, undefined);

        container = document.createElement('div');
        document.body.append(container);
        reactRoot = createRoot(container);
        backends = new Backends();

        let releaseStream!: () => void;
        const streamGate = new Promise<void>(resolve => {
            releaseStream = resolve;
        });

        const remoteTransport = new FixtureTransport();
        const remoteRootSnap = await remoteTransport.getRootSnapshot();
        const remoteProjectId = remoteRootSnap.projects.find(p => !p.personal)!.id;
        const remoteProjectSnap = await remoteTransport.getProjectSnapshot(remoteProjectId);
        const activeChat = remoteProjectSnap.chats.find(chat => chat.orchestratorRunId)!;
        vi.spyOn(remoteTransport, 'getRootSnapshot').mockResolvedValue({
            ...remoteRootSnap,
            spaceLinks: [{ projectId: remoteProjectId, backendId: 'backend_cloud', spaceId: 'spc_1' }],
        });
        const snapshotSpy = vi.spyOn(remoteTransport, 'getProjectSnapshot');
        const originalGetItems = remoteTransport.getItems.bind(remoteTransport);
        const itemsSpy = vi.spyOn(remoteTransport, 'getItems').mockImplementation(async (target, afterSeq) => {
            await streamGate;
            return originalGetItems(target, afterSeq);
        });
        const worktreesSpy = vi.spyOn(remoteTransport, 'getProjectWorktrees');
        const infoSpy = vi.spyOn(remoteTransport, 'getProjectsInfo');
        const gitStatusSpy = vi.spyOn(remoteTransport, 'getGitStatus');
        const serversSpy = vi.spyOn(remoteTransport, 'listServers');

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
            '/v1/spaces/spc_1/tasks': { revision: 1, statuses: [], tasks: [], labels: [], links: [] },
            '/v1/spaces/spc_1/folders': [],
            '/v1/spaces/spc_1/assignees': [],
            '/v1/machines/mach_1/daemon/v1/health': { ok: true },
            '/v1/machines/mach_1/spaces/spc_1/ensure': {
                spaceId: 'spc_1',
                projectId: remoteProjectId,
                folders: [],
            },
        };

        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            const url = new URL(String(input));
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
            createEnrolledTransport: () => remoteTransport,
            cloudOnly: true,
        });
        root.watchLinks();
        await backends.start(bridge, undefined).loaded;
        await backends.refresh();
        await root.load();
        await root.refreshSharedSpaces(true);
        await root.selectedProject?.load();
        root.selectedProjectUi?.openChat(activeChat.id);

        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <Shell />
                </RootStoreProvider>
            );
        });
        // Info, which reads the servers, has a place of its own only in a wide window.
        act(() => root.ui.setWindowFitsHalf(true));
        await act(async () => {
            await new Promise(resolve => setTimeout(resolve, 50));
        });

        expect(snapshotSpy).toHaveBeenCalledWith(remoteProjectId, { omitTasks: true, omitResults: true });
        expect(itemsSpy).toHaveBeenCalled();
        expect(root.secondaryDataReady).toBe(false);
        expect(worktreesSpy).not.toHaveBeenCalled();
        expect(infoSpy).not.toHaveBeenCalled();
        expect(gitStatusSpy).not.toHaveBeenCalled();
        expect(serversSpy).not.toHaveBeenCalled();

        await act(async () => {
            releaseStream();
            await new Promise(resolve => setTimeout(resolve, 25));
        });

        expect(root.secondaryDataReady).toBe(true);
        expect(worktreesSpy).toHaveBeenCalled();
        expect(infoSpy).toHaveBeenCalled();
        expect(gitStatusSpy).toHaveBeenCalled();
        expect(serversSpy).toHaveBeenCalled();
    });

    it('defers backend /tasks board hydration until the open chat stream settles in cloudOnly mode', async () => {
        act(() => reactRoot.unmount());
        container.remove();
        root.dispose();
        backends.start(undefined, undefined);

        container = document.createElement('div');
        document.body.append(container);
        reactRoot = createRoot(container);
        backends = new Backends();

        let releaseStream!: () => void;
        const streamGate = new Promise<void>(resolve => {
            releaseStream = resolve;
        });

        const remoteTransport = new FixtureTransport();
        const remoteRootSnap = await remoteTransport.getRootSnapshot();
        const remoteProjectId = remoteRootSnap.projects.find(p => !p.personal)!.id;
        const remoteProjectSnap = await remoteTransport.getProjectSnapshot(remoteProjectId);
        const activeChat = remoteProjectSnap.chats.find(chat => chat.orchestratorRunId)!;
        vi.spyOn(remoteTransport, 'getRootSnapshot').mockResolvedValue({
            ...remoteRootSnap,
            spaceLinks: [{ projectId: remoteProjectId, backendId: 'backend_cloud', spaceId: 'spc_1' }],
        });
        const originalGetItems = remoteTransport.getItems.bind(remoteTransport);
        vi.spyOn(remoteTransport, 'getItems').mockImplementation(async (target, afterSeq) => {
            await streamGate;
            return originalGetItems(target, afterSeq);
        });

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
            '/v1/spaces/spc_1/tasks': { revision: 1, statuses: [], tasks: [], labels: [], links: [] },
            '/v1/spaces/spc_1/folders': [],
            '/v1/spaces/spc_1/assignees': [],
            '/v1/machines/mach_1/daemon/v1/health': { ok: true },
            '/v1/machines/mach_1/spaces/spc_1/ensure': {
                spaceId: 'spc_1',
                projectId: remoteProjectId,
                folders: [],
            },
        };

        let taskFetches = 0;
        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            const url = new URL(String(input));
            if (url.pathname === '/v1/spaces/spc_1/tasks') taskFetches++;
            const body = routes[url.pathname];
            if (body !== undefined) return Response.json(body);
            return Response.json({ error: 'not_found' }, { status: 404 });
        }) as unknown as typeof fetch;

        const { bridge } = createWebBackendsBridge({
            origin: 'https://cloud.clowdy.app',
            getToken: () => 'live-token',
            fetch: fetchMock,
        });

        const storage = memoryStorage();
        root = new RootStore(createUnavailableTransport('Local daemon is unavailable', false), {
            storage,
            backends,
            ensureWorkspace: bridge.ensureWorkspace,
            createEnrolledTransport: () => remoteTransport,
            cloudOnly: true,
        });
        root.watchLinks();
        await backends.start(bridge, undefined).loaded;
        await backends.refresh();
        const conn = backends.connections[0]!;
        const spaceProjectId = JSON.stringify([conn.id, conn.backendId, 'usr_1', 'spc_1']);
        storage.setItem(`clowdy:ui:${spaceProjectId}`, JSON.stringify({ chatId: activeChat.id }));
        await root.load();
        await root.refreshSharedSpaces(true);

        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <Shell />
                </RootStoreProvider>
            );
        });
        await act(async () => {
            await new Promise(resolve => setTimeout(resolve, 50));
        });

        expect(root.openChatSettled(root.selectedProjectId)).toBe(false);
        expect(taskFetches).toBe(0);

        await act(async () => {
            releaseStream();
            await new Promise(resolve => setTimeout(resolve, 50));
        });

        expect(root.openChatSettled(root.selectedProjectId)).toBe(true);
        expect(taskFetches).toBe(1);
    });

    it('renders header UsageStatus badges from the connected cloud device in cloudOnly mode', async () => {
        act(() => reactRoot.unmount());
        container.remove();
        root.dispose();
        backends.start(undefined, undefined);

        container = document.createElement('div');
        document.body.append(container);
        reactRoot = createRoot(container);
        backends = new Backends();

        const remoteTransport = new FixtureTransport();
        const remoteRootSnap = await remoteTransport.getRootSnapshot();
        const remoteProjectId = remoteRootSnap.projects.find(p => !p.personal)!.id;
        vi.spyOn(remoteTransport, 'getRootSnapshot').mockResolvedValue({
            ...remoteRootSnap,
            spaceLinks: [{ projectId: remoteProjectId, backendId: 'backend_cloud', spaceId: 'spc_1' }],
        });
        const baseAgents = await remoteTransport.getAgents();
        const futureReset = Date.now() + 60 * 60_000;
        vi.spyOn(remoteTransport, 'getAgents').mockResolvedValue(
            baseAgents.map(agent =>
                agent.id === 'claude'
                    ? {
                          ...agent,
                          installed: true,
                          enabled: true,
                          signIn: { status: 'signed-in', checkedAt: Date.now() },
                          usage: {
                              state: 'ok',
                              fetchedAt: Date.now(),
                              windows: [{ id: 'session', label: 'Session', usedPercent: 62, resetsAt: futureReset }],
                          },
                      }
                    : agent
            )
        );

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
            '/v1/spaces/spc_1/tasks': { revision: 1, statuses: [], tasks: [], labels: [], links: [] },
            '/v1/spaces/spc_1/folders': [],
            '/v1/spaces/spc_1/assignees': [],
            '/v1/machines/mach_1/daemon/v1/health': { ok: true },
            '/v1/machines/mach_1/spaces/spc_1/ensure': {
                spaceId: 'spc_1',
                projectId: remoteProjectId,
                folders: [],
            },
        };
        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            const url = new URL(String(input));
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
            createEnrolledTransport: () => remoteTransport,
            cloudOnly: true,
        });
        root.watchLinks();
        await backends.start(bridge, undefined).loaded;
        await backends.refresh();
        await root.load();
        await root.refreshSharedSpaces(true);
        await root.selectedProject?.load();

        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <Shell />
                </RootStoreProvider>
            );
        });
        await vi.waitFor(() => {
            expect(container.querySelector('button[aria-label*="Claude Code usage 62%"]')).not.toBeNull();
        });
    });

    it('shows Unreachable with Retry instead of false No chats when a connected machine snapshot fails', async () => {
        act(() => reactRoot.unmount());
        container.remove();
        root.dispose();
        backends.start(undefined, undefined);

        container = document.createElement('div');
        document.body.append(container);
        reactRoot = createRoot(container);
        backends = new Backends();

        const remoteTransport = new FixtureTransport();
        const remoteRootSnap = await remoteTransport.getRootSnapshot();
        const remoteProjectId = remoteRootSnap.projects.find(p => !p.personal)!.id;
        const remoteProjectSnap = await remoteTransport.getProjectSnapshot(remoteProjectId);
        vi.spyOn(remoteTransport, 'getRootSnapshot').mockResolvedValue({
            ...remoteRootSnap,
            spaceLinks: [{ projectId: remoteProjectId, backendId: 'backend_cloud', spaceId: 'spc_1' }],
        });
        let failSnapshot = true;
        vi.spyOn(remoteTransport, 'getProjectSnapshot').mockImplementation(async () => {
            if (failSnapshot) throw new Error('Snapshot request failed');
            return remoteProjectSnap;
        });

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
            '/v1/spaces/spc_1/tasks': { revision: 1, statuses: [], tasks: [], labels: [], links: [] },
            '/v1/spaces/spc_1/folders': [],
            '/v1/spaces/spc_1/assignees': [],
            '/v1/machines/mach_1/daemon/v1/health': { ok: true },
            '/v1/machines/mach_1/spaces/spc_1/ensure': {
                spaceId: 'spc_1',
                projectId: remoteProjectId,
                folders: [],
            },
        };
        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            const url = new URL(String(input));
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
            createEnrolledTransport: () => remoteTransport,
            cloudOnly: true,
        });
        root.watchLinks();
        await backends.start(bridge, undefined).loaded;
        await backends.refresh();
        await root.load();
        await root.refreshSharedSpaces(true);
        await root.selectedProject?.load();

        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <Shell />
                </RootStoreProvider>
            );
        });
        await vi.waitFor(() => {
            expect(container.textContent).toContain('Snapshot request failed');
        });
        expect(container.textContent).not.toContain('No chats');

        failSnapshot = false;
        const retryButton = [...container.querySelectorAll('button')].find(
            btn => btn.textContent === m.desktop_retry()
        );
        expect(retryButton).toBeDefined();
        await act(async () => {
            retryButton!.click();
        });
        await vi.waitFor(() => {
            expect(container.textContent).toContain(remoteProjectSnap.chats[0]!.title);
        });
    });

    it('swipes between organizations and pages through the same Spaces in cloudOnly mode', async () => {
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
                    name: 'MacBook',
                    platform: 'darwin',
                    ownerUserId: 'usr_1',
                    online: false,
                    spaceIds: ['spc_personal', 'spc_1'],
                    workspace: { access: 'owner' },
                },
            ],
            '/v1/organizations': [
                { id: 'team_1', shortId: 'own001', name: 'Personal', role: 'admin', personal: true },
                { id: 'team_2', shortId: 'cor001', name: 'Core', role: 'member' },
            ],
            '/v1/teams': [
                { id: 'team_1', name: 'Personal', role: 'owner', createdAt: 1 },
                { id: 'team_2', name: 'Core', role: 'member', createdAt: 2 },
            ],
            '/v1/spaces': [
                { id: 'spc_personal', name: 'Personal', teamId: 'team_1', personal: true, createdAt: 1 },
                { id: 'spc_1', name: 'Cloud App', teamId: 'team_2', createdAt: 2 },
            ],
            '/v1/spaces/spc_personal/tasks': { revision: 1, statuses: [], tasks: [], labels: [], links: [] },
            '/v1/spaces/spc_personal/folders': [],
            '/v1/spaces/spc_personal/assignees': [],
            '/v1/spaces/spc_1/tasks': { revision: 1, statuses: [], tasks: [], labels: [], links: [] },
            '/v1/spaces/spc_1/folders': [],
            '/v1/spaces/spc_1/assignees': [],
        };

        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            const url = new URL(String(input));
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

        const [personal, shared] = root.shownProjects;
        expect(personal.personal).toBe(true);
        expect(root.selectedProjectId).toBe(personal.id);

        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <Shell />
                </RootStoreProvider>
            );
        });

        const sidebar = container.querySelector<HTMLElement>('[data-project-sidebar]')!;
        expect(sidebar).not.toBeNull();

        // Swipe on the default `tabs` mode: wheel right (`deltaX > 0`) advances to the next space (`Cloud App`),
        // and wheel left (`deltaX < 0`) returns to `Personal`.
        await act(async () => {
            sidebar.dispatchEvent(new WheelEvent('wheel', { deltaX: 120, bubbles: true, cancelable: true }));
            await new Promise(resolve => setTimeout(resolve, 450));
        });
        expect(root.selectedProjectId).toBe(shared.id);
        expect(root.activeOrganizationId).toBe('team_2');
        expect(root.history.canGoBack).toBe(true);

        // Wait out WHEEL_TAIL (400ms), then swipe back to Personal.
        await act(async () => {
            await new Promise(resolve => setTimeout(resolve, 450));
            sidebar.dispatchEvent(new WheelEvent('wheel', { deltaX: -120, bubbles: true, cancelable: true }));
            await new Promise(resolve => setTimeout(resolve, 450));
        });
        expect(root.selectedProjectId).toBe(personal.id);
        expect(root.activeOrganizationId).toBe('team_1');

        // Switching to `selector` mode renders ProjectDots for all cloud spaces (remount without desktop MobX babel plugin).
        const previousMode = spaceSwitcher.mode;
        try {
            await act(async () => {
                spaceSwitcher.setMode('selector');
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <Shell key="selector" />
                    </RootStoreProvider>
                );
            });
            expect(
                [...container.querySelectorAll('button[data-project-dot]')].map(dot => dot.getAttribute('aria-label'))
            ).toEqual(['Personal', 'Cloud App']);
        } finally {
            await act(async () => spaceSwitcher.setMode(previousMode));
        }

        // Resists swiping to a neighbor whose enrolled peer state is still loading, then switches cleanly once ready.
        const peerLoading = { status: 'loading' } as unknown as ReturnType<RootStore['projectState']>;
        const activeSpy = vi.spyOn(root, 'activePlaceBinding').mockImplementation(projectId =>
            projectId === shared.id
                ? ({
                      daemonId: 'enrolled:conn:mach_1',
                      isLocal: false,
                      projectId: 'p-remote',
                      project: shared,
                      status: 'connected',
                      state: peerLoading,
                  } as unknown as ReturnType<RootStore['activePlaceBinding']>)
                : undefined
        );
        try {
            await act(async () => {
                await new Promise(resolve => setTimeout(resolve, 450));
                container
                    .querySelector<HTMLElement>('[data-project-sidebar]')!
                    .dispatchEvent(new WheelEvent('wheel', { deltaX: 120, bubbles: true, cancelable: true }));
                await new Promise(resolve => setTimeout(resolve, 450));
            });
            expect(root.selectedProjectId).toBe(personal.id);

            activeSpy.mockRestore();
            await act(async () => {
                await new Promise(resolve => setTimeout(resolve, 450));
                container
                    .querySelector<HTMLElement>('[data-project-sidebar]')!
                    .dispatchEvent(new WheelEvent('wheel', { deltaX: 120, bubbles: true, cancelable: true }));
                await new Promise(resolve => setTimeout(resolve, 450));
            });
            expect(root.selectedProjectId).toBe(shared.id);
        } finally {
            activeSpy.mockRestore();
        }
    });

    it('hides offline devices without chat rows while preserving the unavailable message and online chats', async () => {
        act(() => reactRoot.unmount());
        container.remove();
        root.dispose();
        backends.start(undefined, undefined);

        container = document.createElement('div');
        document.body.append(container);
        reactRoot = createRoot(container);
        backends = new Backends();

        const remoteTransport = new FixtureTransport();
        const remoteRootSnap = await remoteTransport.getRootSnapshot();
        const remoteProjectId = remoteRootSnap.projects.find(p => !p.personal)!.id;
        const remoteProjectSnap = await remoteTransport.getProjectSnapshot(remoteProjectId);
        vi.spyOn(remoteTransport, 'getRootSnapshot').mockResolvedValue({
            ...remoteRootSnap,
            spaceLinks: [{ projectId: remoteProjectId, backendId: 'backend_cloud', spaceId: 'spc_online' }],
        });

        let machines: unknown[] = [
            {
                id: 'mach_offline_mac',
                name: 'MacBook',
                platform: 'darwin',
                ownerUserId: 'usr_1',
                online: false,
                lastSeenAt: Date.now() - 2 * 60 * 60 * 1000,
                spaceIds: ['spc_offline', 'spc_online'],
                createdAt: 1,
                workspace: { access: 'owner' },
            },
        ];

        const routes: Record<string, unknown> = {
            '/v1/identity': {
                backendId: 'backend_cloud',
                protocol: 1,
                principal: { backendId: 'backend_cloud', kind: 'client', userId: 'usr_1' },
                user: { id: 'usr_1', name: 'Ada', disabled: false },
            },
            '/v1/teams': [{ id: 'team_1', name: 'Core', role: 'owner', createdAt: 1 }],
            '/v1/spaces': [
                { id: 'spc_offline', name: 'clowdy', teamId: 'team_1', createdAt: 1 },
                { id: 'spc_online', name: 'Studio', teamId: 'team_1', createdAt: 2 },
            ],
            '/v1/spaces/spc_offline/tasks': { revision: 1, statuses: [], tasks: [], labels: [], links: [] },
            '/v1/spaces/spc_offline/folders': [],
            '/v1/spaces/spc_offline/assignees': [],
            '/v1/spaces/spc_online/tasks': { revision: 1, statuses: [], tasks: [], labels: [], links: [] },
            '/v1/spaces/spc_online/folders': [],
            '/v1/spaces/spc_online/assignees': [],
            '/v1/machines/mach_online/daemon/v1/health': { ok: true },
            '/v1/machines/mach_online/spaces/spc_online/ensure': {
                spaceId: 'spc_online',
                projectId: remoteProjectId,
                folders: [],
            },
        };

        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            const url = new URL(String(input));
            if (url.pathname === '/v1/machines') return Response.json(machines);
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
            createEnrolledTransport: () => remoteTransport,
            cloudOnly: true,
        });
        root.watchLinks();
        await backends.start(bridge, undefined).loaded;
        await backends.refresh();
        await root.load();
        await root.refreshSharedSpaces(true);
        await root.selectedProject?.load();

        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <Shell />
                </RootStoreProvider>
            );
        });

        // The center explains why chats cannot start when every machine is offline.
        expect(container.querySelector('[data-device-header="enrolled:cloud:mach_offline_mac"]')).toBeNull();
        expect(container.textContent).toContain(m.desktop_conversation_chats_unavailable());
        expect(container.textContent).toContain(m.desktop_conversation_no_machine_is_available_for_this_space_yet());
        expect(container.querySelector(`[aria-label="${m.desktop_conversation_message()}"]`)).toBeNull();
        expect(container.textContent).not.toContain(m.desktop_conversation_no_chats());

        // The other Space shows the online machine with chats.
        const studioSpace = root.navigationProjects.find(p => p.name === 'Studio')!;
        act(() => root.selectProject(studioSpace.id, { instant: true }));
        machines = [
            ...machines,
            {
                id: 'mach_online',
                name: 'Studio Linux',
                platform: 'linux',
                ownerUserId: 'usr_1',
                online: true,
                createdAt: 2,
                workspace: { access: 'owner' },
            },
        ];
        await act(async () => {
            await backends.refresh();
        });
        await vi.waitFor(() => {
            expect(container.textContent).toContain(remoteProjectSnap.chats[0]!.title);
        });

        const onlineHeader = container.querySelector('[data-device-header="enrolled:cloud:mach_online"]');
        expect(onlineHeader?.querySelector('svg')?.getAttribute('viewBox')).toBe('80 32 352 416');
        expect(onlineHeader?.querySelector('[data-status]')).toBeNull();
        expect(container.querySelector('[data-device-header="enrolled:cloud:mach_offline_mac"]')).toBeNull();
    });

    it('holds remembered enrolled selection while spaces load and does not auto-ensure another machine', async () => {
        act(() => reactRoot.unmount());
        container.remove();
        root.dispose();
        backends.start(undefined, undefined);

        container = document.createElement('div');
        document.body.append(container);
        reactRoot = createRoot(container);
        backends = new Backends();

        let releaseMacRoot!: () => void;
        const macRootGate = new Promise<void>(resolve => {
            releaseMacRoot = resolve;
        });
        let releaseMacProject!: () => void;
        const macProjectGate = new Promise<void>(resolve => {
            releaseMacProject = resolve;
        });

        const dockerTransport = new FixtureTransport();
        const dockerRootSnap = await dockerTransport.getRootSnapshot();
        vi.spyOn(dockerTransport, 'getRootSnapshot').mockResolvedValue({
            ...dockerRootSnap,
            spaceLinks: [],
        });

        const macTransport = new FixtureTransport();
        const macRootSnap = await macTransport.getRootSnapshot();
        const macProjectId = macRootSnap.projects.find(p => !p.personal)!.id;
        const macProjectSnap = await macTransport.getProjectSnapshot(macProjectId);
        vi.spyOn(macTransport, 'getRootSnapshot').mockImplementation(async () => {
            await macRootGate;
            return {
                ...macRootSnap,
                spaceLinks: [{ projectId: macProjectId, backendId: 'backend_cloud', spaceId: 'spc_1' }],
            };
        });
        vi.spyOn(macTransport, 'getProjectSnapshot').mockImplementation(async () => {
            await macProjectGate;
            return macProjectSnap;
        });

        const ensureCalls: string[] = [];
        const routes: Record<string, unknown> = {
            '/v1/identity': {
                backendId: 'backend_cloud',
                protocol: 1,
                principal: { backendId: 'backend_cloud', kind: 'client', userId: 'usr_1' },
                user: { id: 'usr_1', name: 'Ada', disabled: false },
            },
            '/v1/teams': [{ id: 'team_1', name: 'Core', role: 'owner', createdAt: 1 }],
            '/v1/spaces': [{ id: 'spc_1', name: 'clowdy', teamId: 'team_1', createdAt: 1 }],
            '/v1/machines': [
                {
                    id: 'mach_docker',
                    name: '4f8169414829',
                    platform: 'linux',
                    ownerUserId: 'usr_1',
                    online: true,
                    spaceIds: ['spc_1'],
                    createdAt: 1,
                    workspace: { access: 'owner' },
                },
                {
                    id: 'mach_mac',
                    name: 'kachurun-macbook-pro',
                    platform: 'darwin',
                    ownerUserId: 'usr_1',
                    online: true,
                    spaceIds: ['spc_1'],
                    createdAt: 2,
                    workspace: { access: 'owner' },
                },
            ],
            '/v1/spaces/spc_1/tasks': { revision: 1, statuses: [], tasks: [], labels: [], links: [] },
            '/v1/spaces/spc_1/folders': [],
            '/v1/spaces/spc_1/assignees': [],
            '/v1/machines/mach_docker/daemon/v1/health': { ok: true },
            '/v1/machines/mach_mac/daemon/v1/health': { ok: true },
        };

        const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = new URL(String(input));
            if (init?.method === 'POST' && url.pathname.endsWith('/ensure')) {
                ensureCalls.push(url.pathname);
                return Response.json(
                    { error: 'conflict', message: 'Git could not clone this repository on this machine' },
                    { status: 409 }
                );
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

        await backends.start(bridge, undefined).loaded;
        const spaceUiId = keyOf({
            connection: backends.connections[0]!,
            space: { id: 'spc_1', teamId: 'team_1', name: 'clowdy' },
        });
        const storage = memoryStorage();
        storage.setItem(
            'clowdy:selected-project',
            JSON.stringify({ projectId: spaceUiId, daemonId: 'enrolled:cloud:mach_mac' })
        );

        root = new RootStore(createUnavailableTransport('Local daemon is unavailable', false), {
            storage,
            backends,
            ensureWorkspace: bridge.ensureWorkspace,
            createEnrolledTransport: binding =>
                binding.daemonId.endsWith(':mach_docker') ? dockerTransport : macTransport,
            cloudOnly: true,
        });
        root.watchLinks();
        const loadPromise = root.load();
        void backends.refresh();

        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <Shell />
                </RootStoreProvider>
            );
            await loadPromise;
            await new Promise(resolve => setTimeout(resolve, 25));
        });

        // Shared spaces arrived before mach_mac finished connecting: Shell holds on Connecting to your devices
        // while pendingRemoteSelection is connecting, without dropping it or auto-ensuring mach_docker.
        expect(root.pendingRemoteSelection?.status).toBe('connecting');
        expect(container.textContent).toContain(m.desktop_connecting_to_devices());
        expect(container.textContent).not.toContain(
            m.desktop_conversation_no_machine_is_available_for_this_space_yet()
        );
        expect(ensureCalls).toEqual([]);

        await act(async () => {
            releaseMacRoot();
            await new Promise(resolve => setTimeout(resolve, 25));
        });

        // Once mach_mac's root snapshot resolves and its project snapshot loads, the centered loader names it
        // (never showing a corner toast or false No chats before the first device is ready).
        expect(container.querySelector('[data-device-section="enrolled:cloud:mach_mac"]')).toBeNull();
        expect(deviceStatusText()).toBeUndefined();
        expect(container.textContent).toContain(m.desktop_syncing_name({ name: 'kachurun-macbook-pro' }));
        expect(container.textContent).not.toContain(
            m.desktop_loading_chats_from_device({ machine: 'kachurun-macbook-pro' })
        );
        expect(container.textContent).not.toContain(m.desktop_conversation_no_chats());
        expect(ensureCalls).toEqual([]);

        await act(async () => {
            releaseMacProject();
            await new Promise(resolve => setTimeout(resolve, 25));
        });

        expect(deviceStatusText()).toBeUndefined();
        expect(container.textContent).toContain(macProjectSnap.chats[0]!.title);
        expect(ensureCalls).toEqual([]);
        expect(root.daemons.entryOf('enrolled:cloud:mach_docker')?.status).not.toBe('offline');
    });

    it('waits for slower online peers to finish loading snapshots before auto-ensuring another machine', async () => {
        act(() => reactRoot.unmount());
        container.remove();
        root.dispose();
        backends.start(undefined, undefined);

        container = document.createElement('div');
        document.body.append(container);
        reactRoot = createRoot(container);
        backends = new Backends();

        let releaseMacRoot!: () => void;
        const macRootGate = new Promise<void>(resolve => {
            releaseMacRoot = resolve;
        });

        const dockerTransport = new FixtureTransport();
        const dockerRootSnap = await dockerTransport.getRootSnapshot();
        vi.spyOn(dockerTransport, 'getRootSnapshot').mockResolvedValue({
            ...dockerRootSnap,
            spaceLinks: [],
        });

        const macTransport = new FixtureTransport();
        const macRootSnap = await macTransport.getRootSnapshot();
        const macProjectId = macRootSnap.projects.find(p => !p.personal)!.id;
        vi.spyOn(macTransport, 'getRootSnapshot').mockImplementation(async () => {
            await macRootGate;
            return {
                ...macRootSnap,
                spaceLinks: [{ projectId: macProjectId, backendId: 'backend_cloud', spaceId: 'spc_1' }],
            };
        });

        const ensureCalls: string[] = [];
        const routes: Record<string, unknown> = {
            '/v1/identity': {
                backendId: 'backend_cloud',
                protocol: 1,
                principal: { backendId: 'backend_cloud', kind: 'client', userId: 'usr_1' },
                user: { id: 'usr_1', name: 'Ada', disabled: false },
            },
            '/v1/teams': [{ id: 'team_1', name: 'Core', role: 'owner', createdAt: 1 }],
            '/v1/spaces': [{ id: 'spc_1', name: 'clowdy', teamId: 'team_1', createdAt: 1 }],
            '/v1/machines': [
                {
                    id: 'mach_docker',
                    name: '4f8169414829',
                    platform: 'linux',
                    ownerUserId: 'usr_1',
                    online: true,
                    spaceIds: ['spc_1'],
                    createdAt: 1,
                    workspace: { access: 'owner' },
                },
                {
                    id: 'mach_mac',
                    name: 'kachurun-macbook-pro',
                    platform: 'darwin',
                    ownerUserId: 'usr_1',
                    online: true,
                    spaceIds: ['spc_1'],
                    createdAt: 2,
                    workspace: { access: 'owner' },
                },
            ],
            '/v1/spaces/spc_1/tasks': { revision: 1, statuses: [], tasks: [], labels: [], links: [] },
            '/v1/spaces/spc_1/folders': [],
            '/v1/spaces/spc_1/assignees': [],
            '/v1/machines/mach_docker/daemon/v1/health': { ok: true },
            '/v1/machines/mach_mac/daemon/v1/health': { ok: true },
        };

        const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = new URL(String(input));
            if (init?.method === 'POST' && url.pathname.endsWith('/ensure')) {
                ensureCalls.push(url.pathname);
                return Response.json(
                    { error: 'conflict', message: 'Git could not clone this repository on this machine' },
                    { status: 409 }
                );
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
            createEnrolledTransport: binding =>
                binding.daemonId.endsWith(':mach_docker') ? dockerTransport : macTransport,
            cloudOnly: true,
        });
        root.watchLinks();
        await backends.start(bridge, undefined).loaded;
        await backends.refresh();
        await root.load();

        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <Shell />
                </RootStoreProvider>
            );
            await new Promise(resolve => setTimeout(resolve, 25));
        });

        // mach_docker finished with no link, while mach_mac is still loading its root snapshot.
        expect(root.isSpaceDevicesLoading(root.selectedProjectId!)).toBe(true);
        expect(deviceStatusText()).toBeUndefined();
        expect(container.textContent).toContain(m.desktop_syncing_name({ name: 'kachurun-macbook-pro' }));
        expect(ensureCalls).toEqual([]);

        await act(async () => {
            releaseMacRoot();
            await new Promise(resolve => setTimeout(resolve, 25));
        });

        await vi.waitFor(() => {
            expect(container.textContent).toContain('kachurun-macbook-pro');
        });
        expect(ensureCalls).toEqual([]);
    });

    it('keeps a connected machine online when ensureEnrolledSpace fails with a git clone error', async () => {
        act(() => reactRoot.unmount());
        container.remove();
        root.dispose();
        backends.start(undefined, undefined);

        container = document.createElement('div');
        document.body.append(container);
        reactRoot = createRoot(container);
        backends = new Backends();

        const dockerTransport = new FixtureTransport();
        const dockerRootSnap = await dockerTransport.getRootSnapshot();
        vi.spyOn(dockerTransport, 'getRootSnapshot').mockResolvedValue({
            ...dockerRootSnap,
            spaceLinks: [],
        });

        const routes: Record<string, unknown> = {
            '/v1/identity': {
                backendId: 'backend_cloud',
                protocol: 1,
                principal: { backendId: 'backend_cloud', kind: 'client', userId: 'usr_1' },
                user: { id: 'usr_1', name: 'Ada', disabled: false },
            },
            '/v1/teams': [{ id: 'team_1', name: 'Core', role: 'owner', createdAt: 1 }],
            '/v1/spaces': [{ id: 'spc_1', name: 'clowdy', teamId: 'team_1', createdAt: 1 }],
            '/v1/machines': [
                {
                    id: 'mach_docker',
                    name: '4f8169414829',
                    platform: 'linux',
                    ownerUserId: 'usr_1',
                    online: true,
                    spaceIds: ['spc_1'],
                    createdAt: 1,
                    workspace: { access: 'owner' },
                },
            ],
            '/v1/spaces/spc_1/tasks': { revision: 1, statuses: [], tasks: [], labels: [], links: [] },
            '/v1/spaces/spc_1/folders': [],
            '/v1/spaces/spc_1/assignees': [],
            '/v1/machines/mach_docker/daemon/v1/health': { ok: true },
        };

        const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = new URL(String(input));
            if (init?.method === 'POST' && url.pathname === '/v1/machines/mach_docker/spaces/spc_1/ensure') {
                return Response.json(
                    { error: 'conflict', message: 'Git could not clone this repository on this machine' },
                    { status: 409 }
                );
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
            createEnrolledTransport: () => dockerTransport,
            cloudOnly: true,
        });
        root.watchLinks();
        await backends.start(bridge, undefined).loaded;
        await backends.refresh();
        await root.load();
        await root.openEnrolledDaemon({
            connectionId: backends.connections[0]!.id,
            machineId: 'mach_docker',
            backendId: 'backend_cloud',
        });

        await expect(
            root.ensureEnrolledSpace({
                connectionId: backends.connections[0]!.id,
                machineId: 'mach_docker',
                backendId: 'backend_cloud',
                spaceId: 'spc_1',
            })
        ).rejects.toThrow('Git could not clone this repository on this machine');

        expect(root.daemons.entryOf('enrolled:cloud:mach_docker')?.status).toBe('connected');
        expect(root.spaceMachineChoices(root.selectedProjectId!)[0]?.online).toBe(true);
    });

    it('shows devices loading in parallel and keeps their ready folders when they have no chats', async () => {
        act(() => reactRoot.unmount());
        container.remove();
        root.dispose();
        backends.start(undefined, undefined);

        container = document.createElement('div');
        document.body.append(container);
        reactRoot = createRoot(container);
        backends = new Backends();

        let releaseFastProject!: () => void;
        const fastProjectGate = new Promise<void>(resolve => {
            releaseFastProject = resolve;
        });
        let releaseSlowProject!: () => void;
        const slowProjectGate = new Promise<void>(resolve => {
            releaseSlowProject = resolve;
        });

        const fastTransport = new FixtureTransport();
        const fastRootSnap = await fastTransport.getRootSnapshot();
        const fastProjectId = fastRootSnap.projects.find(p => !p.personal)!.id;
        const fastBaseSnap = await fastTransport.getProjectSnapshot(fastProjectId);
        const fastChat = { ...fastBaseSnap.chats[0]!, id: 'cht_fast_1', title: 'Fast Mac thread' };
        const fastProjectSnap = { ...fastBaseSnap, chats: [fastChat], runs: [] };
        vi.spyOn(fastTransport, 'getRootSnapshot').mockResolvedValue({
            ...fastRootSnap,
            spaceLinks: [{ projectId: fastProjectId, backendId: 'backend_cloud', spaceId: 'spc_1' }],
        });
        vi.spyOn(fastTransport, 'getProjectSnapshot').mockImplementation(async () => {
            await fastProjectGate;
            return fastProjectSnap;
        });

        const slowTransport = new FixtureTransport();
        const slowRootSnap = await slowTransport.getRootSnapshot();
        const slowProjectId = slowRootSnap.projects.find(p => !p.personal)!.id;
        const slowBaseSnap = await slowTransport.getProjectSnapshot(slowProjectId);
        const slowProjectSnap = { ...slowBaseSnap, chats: [], runs: [] };
        vi.spyOn(slowTransport, 'getRootSnapshot').mockResolvedValue({
            ...slowRootSnap,
            spaceLinks: [{ projectId: slowProjectId, backendId: 'backend_cloud', spaceId: 'spc_1' }],
        });
        vi.spyOn(slowTransport, 'getProjectSnapshot').mockImplementation(async () => {
            await slowProjectGate;
            return slowProjectSnap;
        });

        const routes: Record<string, unknown> = {
            '/v1/identity': {
                backendId: 'backend_cloud',
                protocol: 1,
                principal: { backendId: 'backend_cloud', kind: 'client', userId: 'usr_1' },
                user: { id: 'usr_1', name: 'Ada', disabled: false },
            },
            '/v1/teams': [{ id: 'team_1', name: 'Core', role: 'owner', createdAt: 1 }],
            '/v1/spaces': [{ id: 'spc_1', name: 'clowdy', teamId: 'team_1', createdAt: 1 }],
            '/v1/machines': [
                {
                    id: 'mach_fast',
                    name: 'Fast Mac',
                    platform: 'darwin',
                    ownerUserId: 'usr_1',
                    online: true,
                    spaceIds: ['spc_1'],
                    createdAt: 1,
                    workspace: { access: 'owner' },
                },
                {
                    id: 'mach_slow',
                    name: 'Slow Linux',
                    platform: 'linux',
                    ownerUserId: 'usr_1',
                    online: true,
                    spaceIds: ['spc_1'],
                    createdAt: 2,
                    workspace: { access: 'owner' },
                },
            ],
            '/v1/spaces/spc_1/tasks': { revision: 1, statuses: [], tasks: [], labels: [], links: [] },
            '/v1/spaces/spc_1/folders': [],
            '/v1/spaces/spc_1/assignees': [],
            '/v1/machines/mach_fast/daemon/v1/health': { ok: true },
            '/v1/machines/mach_slow/daemon/v1/health': { ok: true },
        };

        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            const url = new URL(String(input));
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
            createEnrolledTransport: binding =>
                binding.daemonId.endsWith(':mach_fast') ? fastTransport : slowTransport,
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
            await new Promise(resolve => setTimeout(resolve, 25));
        });

        // Before any device is ready, the centered loader names the first syncing device without a corner toast.
        expect(deviceStatusText()).toBeUndefined();
        expect(container.textContent).toContain(m.desktop_syncing_name({ name: 'Fast Mac' }));
        expect(container.querySelector('[data-device-section="enrolled:cloud:mach_fast"]')).toBeNull();
        expect(container.querySelector('[data-device-section="enrolled:cloud:mach_slow"]')).toBeNull();
        expect(container.textContent).not.toContain(m.desktop_conversation_no_chats());

        // Fast Mac finishes -> its chats appear immediately while the corner toast moves on to Slow Linux.
        await act(async () => {
            releaseFastProject();
            await new Promise(resolve => setTimeout(resolve, 25));
        });

        await deviceStatusBecomes(m.desktop_syncing_name({ name: 'Slow Linux' }));
        expect(container.querySelector('[data-device-section="enrolled:cloud:mach_fast"]')?.textContent).toContain(
            'Fast Mac thread'
        );
        expect(container.querySelector('[data-device-section="enrolled:cloud:mach_slow"]')).toBeNull();
        expect(root.selectedProjectUi?.draft).toBe(false);

        // Slow Linux keeps its ready folder, as it does on desktop, once loading finishes.
        await act(async () => {
            releaseSlowProject();
            await new Promise(resolve => setTimeout(resolve, 25));
        });

        await deviceStatusBecomes(undefined);
        expect(
            container.querySelector('[data-device-section="enrolled:cloud:mach_slow"] [data-chat-move-place]')
        ).not.toBeNull();
        expect(container.querySelector('[data-device-section="enrolled:cloud:mach_fast"]')?.textContent).toContain(
            'Fast Mac thread'
        );
    });

    it('keeps a draft typed during device loading without remounting Composer and confines specific chat loading to the main pane', async () => {
        act(() => reactRoot.unmount());
        container.remove();
        root.dispose();
        backends.start(undefined, undefined);

        container = document.createElement('div');
        document.body.append(container);
        reactRoot = createRoot(container);
        backends = new Backends();

        let releaseProject!: () => void;
        const projectGate = new Promise<void>(resolve => {
            releaseProject = resolve;
        });

        const readyTransport = new FixtureTransport();
        const readyRootSnap = await readyTransport.getRootSnapshot();
        const readyProjectId = readyRootSnap.projects.find(p => !p.personal)!.id;
        const readyBaseSnap = await readyTransport.getProjectSnapshot(readyProjectId);
        const readyProjectSnap = {
            ...readyBaseSnap,
            chats: [],
            runs: [],
        };
        vi.spyOn(readyTransport, 'getRootSnapshot').mockResolvedValue({
            ...readyRootSnap,
            spaceLinks: [{ projectId: readyProjectId, backendId: 'backend_cloud', spaceId: 'spc_1' }],
        });
        vi.spyOn(readyTransport, 'getProjectSnapshot').mockResolvedValue(readyProjectSnap);

        const remoteTransport = new FixtureTransport();
        const remoteRootSnap = await remoteTransport.getRootSnapshot();
        const remoteProjectId = remoteRootSnap.projects.find(p => !p.personal)!.id;
        const remoteProjectSnap = await remoteTransport.getProjectSnapshot(remoteProjectId);
        vi.spyOn(remoteTransport, 'getRootSnapshot').mockResolvedValue({
            ...remoteRootSnap,
            spaceLinks: [{ projectId: remoteProjectId, backendId: 'backend_cloud', spaceId: 'spc_1' }],
        });
        vi.spyOn(remoteTransport, 'getProjectSnapshot').mockImplementation(async () => {
            await projectGate;
            return remoteProjectSnap;
        });

        const routes: Record<string, unknown> = {
            '/v1/identity': {
                backendId: 'backend_cloud',
                protocol: 1,
                principal: { backendId: 'backend_cloud', kind: 'client', userId: 'usr_1' },
                user: { id: 'usr_1', name: 'Ada', disabled: false },
            },
            '/v1/teams': [{ id: 'team_1', name: 'Core', role: 'owner', createdAt: 1 }],
            '/v1/spaces': [{ id: 'spc_1', name: 'Cloud App', teamId: 'team_1', createdAt: 1 }],
            '/v1/machines': [
                {
                    id: 'mach_ready',
                    name: 'Fast Mac',
                    platform: 'darwin',
                    ownerUserId: 'usr_1',
                    online: true,
                    spaceIds: ['spc_1'],
                    createdAt: 1,
                    workspace: { access: 'owner' },
                },
                {
                    id: 'mach_1',
                    name: 'Studio Mac',
                    platform: 'darwin',
                    ownerUserId: 'usr_1',
                    online: true,
                    spaceIds: ['spc_1'],
                    createdAt: 2,
                    workspace: { access: 'owner' },
                },
            ],
            '/v1/spaces/spc_1/tasks': { revision: 1, statuses: [], tasks: [], labels: [], links: [] },
            '/v1/spaces/spc_1/folders': [],
            '/v1/spaces/spc_1/assignees': [],
            '/v1/machines/mach_ready/daemon/v1/health': { ok: true },
            '/v1/machines/mach_1/daemon/v1/health': { ok: true },
        };

        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            const url = new URL(String(input));
            const body = routes[url.pathname];
            if (body !== undefined) return Response.json(body);
            return Response.json({ error: 'not_found' }, { status: 404 });
        }) as unknown as typeof fetch;

        const { bridge } = createWebBackendsBridge({
            origin: 'https://cloud.clowdy.app',
            getToken: () => 'live-token',
            fetch: fetchMock,
        });

        // 1. With Fast Mac already ready, typing while Studio Mac is still loading opens the draft without remounting Composer
        // and preserves the draft once Studio Mac's existing chats finish loading.
        root = new RootStore(createUnavailableTransport('Local daemon is unavailable', false), {
            storage: memoryStorage(),
            backends,
            ensureWorkspace: bridge.ensureWorkspace,
            createEnrolledTransport: binding =>
                binding.daemonId.endsWith(':mach_ready') ? readyTransport : remoteTransport,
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
            await new Promise(resolve => setTimeout(resolve, 25));
        });

        const fieldBefore = container.querySelector<
            HTMLElement & { editor?: { commands: { insertContent: (t: string) => void } } }
        >(`[contenteditable="true"][aria-label="${m.desktop_conversation_message()}"]`);
        expect(fieldBefore).not.toBeNull();
        expect(root.selectedProjectUi?.draft).toBe(false);

        const commandSpy = vi.spyOn(remoteTransport, 'command');
        await act(async () => {
            root.selectedProjectUi?.setDraftWorkspace({ mode: 'existing', path: '/tmp/worktree' });
            await new Promise(resolve => setTimeout(resolve, 10));
        });
        expect(commandSpy).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'workspace.open' }));

        await act(async () => {
            fieldBefore!.editor!.commands.insertContent('Draft started while loading');
        });

        const fieldAfter = container.querySelector<HTMLElement>(
            `[contenteditable="true"][aria-label="${m.desktop_conversation_message()}"]`
        );
        expect(fieldAfter).toBe(fieldBefore);
        expect(root.selectedProjectUi?.draft).toBe(true);
        expect(hasDraftWords(draftOf(newChatDraftKey(root.selectedProjectId!)))).toBe(false);
        // The bar of a phone reads the picked provider by the space of the account, not by the project of the device.
        expect(composerEngine(newChatDraftKey(root.selectedProjectId!))).toBeDefined();

        await act(async () => {
            releaseProject();
            await new Promise(resolve => setTimeout(resolve, 25));
        });

        expect(root.selectedProjectUi?.draft).toBe(true);
        expect(container.querySelector('[data-device-section="enrolled:cloud:mach_1"]')?.textContent).toContain(
            remoteProjectSnap.chats[0]!.title
        );
        expect(container.textContent).toContain('Draft started while loading');

        // 2. Restoring a specific chatId confines the device loader to the main pane while the sidebar stays visible.
        act(() => reactRoot.unmount());
        reactRoot = createRoot(container);
        root.dispose();
        backends.start(undefined, undefined);
        backends = new Backends();

        let releaseSecondProject!: () => void;
        const secondProjectGate = new Promise<void>(resolve => {
            releaseSecondProject = resolve;
        });
        vi.spyOn(remoteTransport, 'getProjectSnapshot').mockImplementation(async () => {
            await secondProjectGate;
            return remoteProjectSnap;
        });

        const storage = memoryStorage();
        root = new RootStore(createUnavailableTransport('Local daemon is unavailable', false), {
            storage,
            backends,
            ensureWorkspace: bridge.ensureWorkspace,
            createEnrolledTransport: binding =>
                binding.daemonId.endsWith(':mach_ready') ? readyTransport : remoteTransport,
            cloudOnly: true,
        });
        root.watchLinks();
        await backends.start(bridge, undefined).loaded;
        await backends.refresh();
        const conn = backends.connections[0]!;
        const spaceProjectId = JSON.stringify([conn.id, conn.backendId, 'usr_1', 'spc_1']);
        storage.setItem(`clowdy:ui:${spaceProjectId}`, JSON.stringify({ chatId: remoteProjectSnap.chats[0]!.id }));
        await root.load();
        await root.refreshSharedSpaces(true);

        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <Shell />
                </RootStoreProvider>
            );
            await new Promise(resolve => setTimeout(resolve, 25));
        });

        await deviceStatusBecomes(m.desktop_syncing_name({ name: 'Studio Mac' }));
        expect(container.querySelector('section')?.textContent).toContain(m.desktop_loading_chat());
        expect(container.querySelector('section')?.textContent).not.toContain(
            m.desktop_loading_chats_from_device({ machine: 'Studio Mac' })
        );

        await act(async () => {
            releaseSecondProject();
            await new Promise(resolve => setTimeout(resolve, 25));
        });

        await deviceStatusBecomes(undefined);
        expect(container.textContent).toContain(remoteProjectSnap.chats[0]!.title);
    });

    it('shows the centered loader instead of Remote device is offline or Activity unavailable when reloading a remembered chat before devices load', async () => {
        act(() => reactRoot.unmount());
        container.remove();
        root.dispose();
        backends.start(undefined, undefined);

        container = document.createElement('div');
        document.body.append(container);
        reactRoot = createRoot(container);
        backends = new Backends();

        let releaseSpaces!: () => void;
        const spacesGate = new Promise<void>(resolve => {
            releaseSpaces = resolve;
        });
        let releaseMachines!: () => void;
        const machinesGate = new Promise<void>(resolve => {
            releaseMachines = resolve;
        });
        let releaseProjectSnapshot!: () => void;
        const projectGate = new Promise<void>(resolve => {
            releaseProjectSnapshot = resolve;
        });

        const remoteTransport = new FixtureTransport();
        const remoteRootSnap = await remoteTransport.getRootSnapshot();
        const remoteProjectId = remoteRootSnap.projects.find(p => !p.personal)!.id;
        const remoteProjectSnap = await remoteTransport.getProjectSnapshot(remoteProjectId);
        const savedChat = remoteProjectSnap.chats[0]!;
        vi.spyOn(remoteTransport, 'getRootSnapshot').mockResolvedValue({
            ...remoteRootSnap,
            spaceLinks: [{ projectId: remoteProjectId, backendId: 'backend_cloud', spaceId: 'spc_1' }],
        });
        vi.spyOn(remoteTransport, 'getProjectSnapshot').mockImplementation(async () => {
            await projectGate;
            return remoteProjectSnap;
        });

        const routes: Record<string, unknown> = {
            '/v1/identity': {
                backendId: 'backend_cloud',
                protocol: 1,
                principal: { backendId: 'backend_cloud', kind: 'client', userId: 'usr_1' },
                user: { id: 'usr_1', name: 'Ada', disabled: false },
            },
            '/v1/teams': [{ id: 'team_1', name: 'Core', role: 'owner', createdAt: 1 }],
            '/v1/spaces/spc_1/tasks': { revision: 1, statuses: [], tasks: [], labels: [], links: [] },
            '/v1/spaces/spc_1/folders': [],
            '/v1/spaces/spc_1/assignees': [],
            '/v1/machines/mach_1/daemon/v1/health': { ok: true },
        };

        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            const url = new URL(String(input));
            if (url.pathname === '/v1/spaces') {
                await spacesGate;
                return Response.json([{ id: 'spc_1', name: 'Cloud App', teamId: 'team_1', createdAt: 1 }]);
            }
            if (url.pathname === '/v1/machines') {
                await machinesGate;
                return Response.json([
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
                ]);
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

        const storage = memoryStorage();
        const spaceProjectId = JSON.stringify(['cloud', 'backend_cloud', 'usr_1', 'spc_1']);
        storage.setItem(`clowdy:ui:${spaceProjectId}`, JSON.stringify({ chatId: savedChat.id }));

        root = new RootStore(createUnavailableTransport('Local daemon is unavailable', false), {
            storage,
            backends,
            ensureWorkspace: bridge.ensureWorkspace,
            createEnrolledTransport: () => remoteTransport,
            cloudOnly: true,
        });
        root.watchLinks();
        const backendsStarted = backends.start(bridge, undefined);
        const loadPromise = root.load();

        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <Shell />
                </RootStoreProvider>
            );
        });
        await backendsStarted.loaded;
        void backends.refresh();

        expect(container.textContent).toContain(m.desktop_loading_spaces());
        expect(deviceStatusText()).toBeUndefined();

        await act(async () => {
            releaseSpaces();
            await loadPromise;
            await root.selectedProject?.load();
        });

        expect(root.isWebInitialLoading).toBe(true);
        expect(root.activity.status).toBe('loading');
        expect(deviceStatusText()).toBeUndefined();
        expect(container.textContent).toContain(m.desktop_connecting_to_devices());
        expect(container.textContent).not.toContain('Remote device is offline');
        expect(container.textContent).not.toContain(m.desktop_settings_activity_unavailable());

        await act(async () => {
            releaseMachines();
            await new Promise(resolve => setTimeout(resolve, 25));
        });

        expect(root.isWebInitialLoading).toBe(true);
        expect(deviceStatusText()).toBeUndefined();
        expect(container.textContent).toContain(m.desktop_syncing_name({ name: 'Studio Mac' }));
        expect(container.textContent).not.toContain('Remote device is offline');
        expect(container.textContent).not.toContain(m.desktop_settings_activity_unavailable());

        await act(async () => {
            releaseProjectSnapshot();
            await new Promise(resolve => setTimeout(resolve, 25));
        });

        expect(root.isWebInitialLoading).toBe(false);
        expect(root.activity.status).toBe('ready');
        expect(deviceStatusText()).toBeUndefined();
        expect(container.textContent).toContain(savedChat.title);
    });

    it('keeps device order stable across the title band pill and loaded sections when slower device finishes first', async () => {
        act(() => reactRoot.unmount());
        container.remove();
        root.dispose();
        backends.start(undefined, undefined);

        container = document.createElement('div');
        document.body.append(container);
        reactRoot = createRoot(container);
        backends = new Backends();

        let releaseFirstProject!: () => void;
        const firstProjectGate = new Promise<void>(resolve => {
            releaseFirstProject = resolve;
        });
        let releaseSecondProject!: () => void;
        const secondProjectGate = new Promise<void>(resolve => {
            releaseSecondProject = resolve;
        });

        const firstTransport = new FixtureTransport();
        const firstRootSnap = await firstTransport.getRootSnapshot();
        const firstProjectId = firstRootSnap.projects.find(p => !p.personal)!.id;
        const firstBaseSnap = await firstTransport.getProjectSnapshot(firstProjectId);
        const firstProjectSnap = {
            ...firstBaseSnap,
            chats: [{ ...firstBaseSnap.chats[0]!, id: 'cht_first_1', title: 'First device chat' }],
            runs: [],
        };
        vi.spyOn(firstTransport, 'getRootSnapshot').mockResolvedValue({
            ...firstRootSnap,
            spaceLinks: [{ projectId: firstProjectId, backendId: 'backend_cloud', spaceId: 'spc_1' }],
        });
        vi.spyOn(firstTransport, 'getProjectSnapshot').mockImplementation(async () => {
            await firstProjectGate;
            return firstProjectSnap;
        });

        const secondTransport = new FixtureTransport();
        const secondRootSnap = await secondTransport.getRootSnapshot();
        const secondProjectId = secondRootSnap.projects.find(p => !p.personal)!.id;
        const secondBaseSnap = await secondTransport.getProjectSnapshot(secondProjectId);
        const secondProjectSnap = {
            ...secondBaseSnap,
            chats: [{ ...secondBaseSnap.chats[0]!, id: 'cht_second_1', title: 'Second device chat' }],
            runs: [],
        };
        vi.spyOn(secondTransport, 'getRootSnapshot').mockResolvedValue({
            ...secondRootSnap,
            spaceLinks: [{ projectId: secondProjectId, backendId: 'backend_cloud', spaceId: 'spc_1' }],
        });
        vi.spyOn(secondTransport, 'getProjectSnapshot').mockImplementation(async () => {
            await secondProjectGate;
            return secondProjectSnap;
        });

        const routes: Record<string, unknown> = {
            '/v1/identity': {
                backendId: 'backend_cloud',
                protocol: 1,
                principal: { backendId: 'backend_cloud', kind: 'client', userId: 'usr_1' },
                user: { id: 'usr_1', name: 'Ada', disabled: false },
            },
            '/v1/teams': [{ id: 'team_1', name: 'Core', role: 'owner', createdAt: 1 }],
            '/v1/spaces': [{ id: 'spc_1', name: 'clowdy', teamId: 'team_1', createdAt: 1 }],
            '/v1/machines': [
                {
                    id: 'mach_alpha',
                    name: 'Alpha Mac',
                    platform: 'darwin',
                    ownerUserId: 'usr_1',
                    online: true,
                    spaceIds: ['spc_1'],
                    createdAt: 1,
                    workspace: { access: 'owner' },
                },
                {
                    id: 'mach_beta',
                    name: 'Beta Linux',
                    platform: 'linux',
                    ownerUserId: 'usr_1',
                    online: true,
                    spaceIds: ['spc_1'],
                    createdAt: 2,
                    workspace: { access: 'owner' },
                },
            ],
            '/v1/spaces/spc_1/tasks': { revision: 1, statuses: [], tasks: [], labels: [], links: [] },
            '/v1/spaces/spc_1/folders': [],
            '/v1/spaces/spc_1/assignees': [],
            '/v1/machines/mach_alpha/daemon/v1/health': { ok: true },
            '/v1/machines/mach_beta/daemon/v1/health': { ok: true },
        };
        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            const url = new URL(String(input));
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
            createEnrolledTransport: binding =>
                binding.daemonId.endsWith(':mach_alpha') ? firstTransport : secondTransport,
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
            await new Promise(resolve => setTimeout(resolve, 25));
        });

        // Second device finishes first -> the toast stays on Alpha.
        await act(async () => {
            releaseSecondProject();
            await new Promise(resolve => setTimeout(resolve, 25));
        });
        await deviceStatusBecomes(m.desktop_syncing_name({ name: 'Alpha Mac' }));

        // First device finishes second -> loaded sections also stay Alpha before Beta.
        await act(async () => {
            releaseFirstProject();
            await new Promise(resolve => setTimeout(resolve, 25));
        });
        await deviceStatusBecomes(undefined);
        expect(
            [...container.querySelectorAll<HTMLElement>('[data-device-section]')].map(el => el.dataset.deviceSection)
        ).toEqual(['enrolled:cloud:mach_alpha', 'enrolled:cloud:mach_beta']);
    });

    it('orders cloud choices, syncing checklist, and sidebar sections by saved deviceOrder', async () => {
        act(() => reactRoot.unmount());
        container.remove();
        root.dispose();
        backends.start(undefined, undefined);

        container = document.createElement('div');
        document.body.append(container);
        reactRoot = createRoot(container);
        backends = new Backends();

        let releaseFirst!: () => void;
        let releaseSecond!: () => void;
        const firstGate = new Promise<void>(resolve => {
            releaseFirst = resolve;
        });
        const secondGate = new Promise<void>(resolve => {
            releaseSecond = resolve;
        });

        const makeChatTransport = async (id: string, title: string, gate: Promise<void>) => {
            const transport = new FixtureTransport();
            const rootSnap = await transport.getRootSnapshot();
            const projectId = rootSnap.projects.find(p => !p.personal)!.id;
            const baseSnap = await transport.getProjectSnapshot(projectId);
            const projectSnap = {
                ...baseSnap,
                chats: [{ ...baseSnap.chats[0]!, id, title }],
                runs: [],
            };
            vi.spyOn(transport, 'getRootSnapshot').mockResolvedValue({
                ...rootSnap,
                spaceLinks: [{ projectId, backendId: 'backend_cloud', spaceId: 'spc_1' }],
            });
            vi.spyOn(transport, 'getProjectSnapshot').mockImplementation(async () => {
                await gate;
                return projectSnap;
            });
            return transport;
        };

        const dockerTransport = await makeChatTransport('c_docker', 'Docker chat', firstGate);
        const macTransport = await makeChatTransport('c_mac', 'Mac chat', secondGate);

        const routes: Record<string, unknown> = {
            '/v1/identity': {
                backendId: 'backend_cloud',
                protocol: 1,
                principal: { backendId: 'backend_cloud', kind: 'client', userId: 'usr_1' },
                user: { id: 'usr_1', name: 'Ada', disabled: false },
            },
            '/v1/teams': [{ id: 'team_1', name: 'Core', role: 'owner', createdAt: 1 }],
            '/v1/spaces': [{ id: 'spc_1', name: 'clowdy', teamId: 'team_1', createdAt: 1 }],
            '/v1/machines': [
                {
                    id: 'mach_docker',
                    name: 'Docker 1',
                    platform: 'linux',
                    ownerUserId: 'usr_1',
                    online: true,
                    spaceIds: ['spc_1'],
                    createdAt: 1,
                    workspace: { access: 'owner' },
                },
                {
                    id: 'mach_mac',
                    name: 'Macbook Pro',
                    platform: 'darwin',
                    ownerUserId: 'usr_1',
                    online: true,
                    spaceIds: ['spc_1'],
                    createdAt: 2,
                    workspace: { access: 'owner' },
                },
            ],
            '/v1/spaces/spc_1/tasks': { revision: 1, statuses: [], tasks: [], labels: [], links: [] },
            '/v1/spaces/spc_1/folders': [],
            '/v1/spaces/spc_1/assignees': [],
            '/v1/machines/mach_docker/daemon/v1/health': { ok: true },
            '/v1/machines/mach_mac/daemon/v1/health': { ok: true },
        };

        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            const url = new URL(String(input));
            const body = routes[url.pathname];
            if (body !== undefined) return Response.json(body);
            return Response.json({ error: 'not_found' }, { status: 404 });
        }) as unknown as typeof fetch;

        const { bridge } = createWebBackendsBridge({
            origin: 'https://cloud.clowdy.app',
            getToken: () => 'live-token',
            fetch: fetchMock,
        });

        deviceOrder.setOrder([{ primaryKey: 'mach_mac' }, { primaryKey: 'mach_docker' }]);

        root = new RootStore(createUnavailableTransport('Local daemon is unavailable', false), {
            storage: memoryStorage(),
            backends,
            ensureWorkspace: bridge.ensureWorkspace,
            createEnrolledTransport: binding =>
                binding.daemonId.endsWith(':mach_mac') ? macTransport : dockerTransport,
            cloudOnly: true,
        });
        root.watchLinks();
        await backends.start(bridge, undefined).loaded;
        await backends.refresh();
        await root.load();
        await root.refreshSharedSpaces(true);

        expect(root.spaceMachineChoices(root.selectedProjectId!).map(choice => choice.machineId)).toEqual([
            'mach_mac',
            'mach_docker',
        ]);

        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <Shell />
                </RootStoreProvider>
            );
            await new Promise(resolve => setTimeout(resolve, 25));
        });

        expect(deviceStatusText()).toBeUndefined();
        expect(container.textContent).toContain(m.desktop_syncing_name({ name: 'Macbook Pro' }));

        await act(async () => {
            releaseFirst();
            releaseSecond();
            await new Promise(resolve => setTimeout(resolve, 25));
        });

        expect(
            [...container.querySelectorAll<HTMLElement>('[data-device-section]')].map(el => el.dataset.deviceSection)
        ).toEqual(['enrolled:cloud:mach_mac', 'enrolled:cloud:mach_docker']);
    });
});
