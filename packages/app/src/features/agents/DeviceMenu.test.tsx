// @vitest-environment happy-dom
import { Z_INDEX } from '@clowdy/components/modals';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { ROUTES } from '@clowdy/protocol';
import { runInAction } from 'mobx';
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { PlaceTransportProvider } from '../../daemon/usePlaceTransport';
import { ProjectProvider, ProjectUiProvider, RootStore, RootStoreProvider } from '../../stores';
import { backends } from '../backends/backendsStore';
import { fixtureBackends } from '../backends/fixtureBackends';
import { newChatDefaults } from '../chats/newChatDefaults';
import { remoteEnvironments } from '../remote/remoteStore';
import { BUILD, buttonNamed, mockBridge, press, settle, type } from '../remote/testing';
import { named } from '../settings/accessibleName';
import { SettingsWindow } from '../settings/SettingsWindow';
import { AgentList } from './AgentList';
import { DeviceMenu } from './DeviceMenu';

import type { BackendMachineView, Project, RootSnapshot, ServerUpdateStatus } from '@clowdy/protocol';
import type { BackendConnection, BackendsBridge, BackendWorkspaceBinding } from '../../bridge/backends';
import type { RemoteBridge } from '../../bridge/remote';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeRemoteSnapshot(project: Project, home = '/home/build'): RootSnapshot {
    return {
        home,
        projects: [project],
        spaceLinks: [{ projectId: project.id, backendId: 'backend_team', spaceId: 'space_site' }],
        cursor: 1,
    };
}

describe('DeviceMenu in sidebar device headers', () => {
    let container: HTMLDivElement;
    let reactRoot: Root;
    let localTransport: FixtureTransport;
    let remoteTransport: FixtureTransport;
    let root: RootStore;
    let stopBackends: (() => void) | undefined;
    let stopRemote: (() => void) | undefined;

    beforeEach(() => {
        localStorage.clear();
        container = document.createElement('div');
        document.body.append(container);
        reactRoot = createRoot(container);
        localTransport = new FixtureTransport({ data: createFixtureData() });
        const remoteData = createFixtureData();
        remoteData.projects = [
            {
                id: 'prj_remote',
                name: 'Remote Site',
                folders: [{ id: 'fld_remote', path: '/home/build/site' }],
                taskPrefix: 'REM',
                settings: {},
                createdAt: 100,
                position: 0,
            },
        ];
        remoteData.chats = [
            {
                id: 'cht_remote_1',
                projectId: 'prj_remote',
                folderId: 'fld_remote',
                title: 'Remote deploy check',
                mode: 'default',
                createdAt: 200,
                updatedAt: 200,
            },
        ];
        remoteData.runs = [];
        remoteData.tasks = [];
        remoteTransport = Object.assign(new FixtureTransport({ data: remoteData }), { isLocal: false });
    });

    afterEach(async () => {
        act(() => reactRoot.unmount());
        container.remove();
        root?.dispose();
        stopBackends?.();
        stopRemote?.();
        await act(async () => {
            await backends.start(undefined).loaded;
            await remoteEnvironments.start(undefined).loaded;
        });
        vi.restoreAllMocks();
    });

    async function mountSidebar({
        ownerUserId = 'user_max',
        controllerRequired = false,
        sshBridge,
        cloudUpdateStatus,
        onApplyCloudUpdate,
        onRenameBackend,
    }: {
        ownerUserId?: string;
        controllerRequired?: boolean;
        sshBridge?: RemoteBridge;
        cloudUpdateStatus?: ServerUpdateStatus | (() => ServerUpdateStatus);
        onApplyCloudUpdate?: (version: number) => void;
        onRenameBackend?: (name: string) => void;
    } = {}) {
        const connection: BackendConnection = {
            id: 'team',
            kind: 'remote',
            name: 'Design team',
            url: 'https://backend.example:8443',
            backendId: 'backend_team',
            user: { id: 'user_max', name: 'Max' },
            ca: null,
            status: 'connected',
        };
        const remoteMachine: BackendMachineView = {
            id: 'machine_build',
            name: 'Build box',
            ownerUserId,
            controllerRequired,
            platform: 'linux',
            arch: 'x64',
            capabilities: null,
            online: true,
            lastSeenAt: Date.now(),
            workspace: { access: 'owner' },
        };
        const bridge: BackendsBridge = {
            ...fixtureBackends(),
            list: async () => [connection],
            request: (async ({ method, path, body }) => {
                if (method === 'GET' && path === '/v1/machines') {
                    return { ok: true, status: 200, body: [remoteMachine] };
                }
                if (method === 'PATCH' && path === '/v1/machines/machine_build') {
                    const name = (body as { name?: string })?.name ?? remoteMachine.name;
                    onRenameBackend?.(name);
                    remoteMachine.name = name;
                    return { ok: true, status: 200, body: remoteMachine };
                }
                if (
                    method === 'GET' &&
                    path.split('?')[0] === `/v1/machines/machine_build/daemon${ROUTES.serverUpdate}`
                ) {
                    return {
                        ok: true,
                        status: 200,
                        body: (typeof cloudUpdateStatus === 'function' ? cloudUpdateStatus() : cloudUpdateStatus) ?? {
                            supported: true,
                            channel: 'dev',
                            installedVersion: 100,
                            availableVersion: 101,
                            operation: null,
                        },
                    };
                }
                if (method === 'POST' && path === `/v1/machines/machine_build/daemon${ROUTES.serverUpdate}`) {
                    const version = (body as { version: number }).version;
                    onApplyCloudUpdate?.(version);
                    return {
                        ok: true,
                        status: 200,
                        body: { id: 'op_1', version, status: 'running', startedAt: Date.now(), detail: null },
                    };
                }
                return { ok: false, status: 404, error: 'not_found' };
            }) as BackendsBridge['request'],
        };

        const startedBackends = backends.start(bridge);
        stopBackends = startedBackends.stop;
        await startedBackends.loaded;
        await backends.refreshDirectory(backends.connectionOf('team')!);

        if (sshBridge) {
            const startedRemote = remoteEnvironments.start(sshBridge);
            stopRemote = startedRemote.stop;
            await startedRemote.loaded;
        }

        const remoteSnapshot = makeRemoteSnapshot({
            id: 'prj_remote',
            name: 'Remote Site',
            folders: [{ id: 'fld_remote', path: '/home/build/site' }],
            taskPrefix: 'REM',
            settings: {},
            createdAt: 100,
            position: 0,
        });
        const remoteWrapped = overrideTransport(remoteTransport, {
            isLocal: false,
            getRootSnapshot: async () => remoteSnapshot,
        });

        runInAction(() => {
            backends.worker = {
                memberships: [],
                links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
            };
        });

        root = new RootStore(localTransport, {
            backends,
            ensureWorkspace: async ({ connectionId, machineId }): Promise<BackendWorkspaceBinding> => ({
                daemonId: `enrolled:${connectionId}:${machineId}`,
                url: 'https://backend.example:8443/v1/machines/machine_build/daemon',
                token: 'tok',
                status: 'connected',
            }),
            createEnrolledTransport: () => remoteWrapped,
        });

        await root.load();
        root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
        await vi.waitFor(() => expect(root.enrolled.has('enrolled:team:machine_build')).toBe(true));

        const ui = root.ui.forProject(FIXTURE_PROJECT_ID);
        act(() => ui.setChatListLayout('simple'));
        const remoteState = root
            .projectBindings(FIXTURE_PROJECT_ID)
            .find(binding => binding.daemonId === 'enrolled:team:machine_build')!.state!;
        await remoteState.load();

        const spaceProject = root.selectedProject!;
        const ObservedList = observer(() => {
            const bindings = root.projectBindings(FIXTURE_PROJECT_ID);
            void ui.collapsedDevices.length;
            for (const binding of bindings) void root.isDeviceHidden(FIXTURE_PROJECT_ID, binding.daemonId);
            return (
                <RootStoreProvider value={root}>
                    <ProjectUiProvider value={ui}>
                        <ProjectProvider value={spaceProject}>
                            <PlaceTransportProvider value={localTransport}>
                                <AgentList
                                    selection={{ chat: undefined, run: undefined, draft: ui.draft }}
                                    isCovered={false}
                                    bindings={bindings}
                                />
                                {root.ui.settingsOpen && <SettingsWindow />}
                            </PlaceTransportProvider>
                        </ProjectProvider>
                    </ProjectUiProvider>
                </RootStoreProvider>
            );
        });

        await act(async () => reactRoot.render(<ObservedList />));
        return { ui, bridge };
    }

    function deviceHeader(daemonId = 'enrolled:team:machine_build') {
        const header = container.querySelector<HTMLElement>(`[data-device-header="${daemonId}"]`);
        expect(header).not.toBeNull();
        return header!;
    }

    function menuItem(label: string) {
        return (
            named(document.body, '[role="menuitem"]', label) ??
            [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
                el => el.textContent?.trim() === label
            ) ??
            null
        );
    }

    function menuItemByKey(key: string) {
        return document.body.querySelector<HTMLElement>(`[role="menuitem"][data-key="${key}"]`);
    }

    it('offers direct SSH actions signed out and targets that device for chats and Settings', async () => {
        const ssh = mockBridge({
            environments: [BUILD],
            statuses: { [BUILD.id]: { state: 'connected', serverVersion: '1', protocol: 1 } },
        });
        const started = remoteEnvironments.start(ssh);
        stopRemote = started.stop;
        await started.loaded;
        root = new RootStore(localTransport);
        await root.load();
        root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
        const project = root.selectedProject!;
        const ui = root.ui.forProject(project.id);
        const daemonId = `ssh:${BUILD.id}`;
        const view = () => (
            <RootStoreProvider value={root}>
                <ProjectUiProvider value={ui}>
                    <ProjectProvider value={project}>
                        <DeviceMenu
                            daemonId={daemonId}
                            machineName={BUILD.name}
                            status="connected"
                            project={project}
                            deviceState={project}
                            onClose={() => undefined}
                        />
                    </ProjectProvider>
                </ProjectUiProvider>
            </RootStoreProvider>
        );
        await act(async () => reactRoot.render(view()));
        await settle();
        expect(menuItemByKey('rename')).not.toBeNull();
        expect(menuItemByKey('disconnect')).not.toBeNull();
        expect(menuItemByKey('legacy-update')).not.toBeNull();
        await press(menuItemByKey('new-chat')!);
        expect(ui.draftDaemonId).toBe(daemonId);
        await press(menuItemByKey('disconnect')!);
        expect(ssh.disconnect).toHaveBeenCalledWith(BUILD.id);
        await press(menuItemByKey('settings')!);
        expect(root.ui.settingsJumpRequest?.targetId).toBe(`machines.ssh.${BUILD.id}`);

        await press(menuItemByKey('rename')!);
        await settle();
        const name = document.body.querySelector<HTMLInputElement>('input[aria-label="Name"]')!;
        expect(name).not.toBeNull();
        await type(name, 'Renamed SSH');
        await press(buttonNamed(document.body, 'Save')!);
        await settle();
        expect(ssh.save).toHaveBeenCalledWith(expect.objectContaining({ id: BUILD.id, name: 'Renamed SSH' }));
    });

    it('opens from the hover actions button and right-click context menu without collapsing, keeps data-open, and starts New chat on that device', async () => {
        const { ui } = await mountSidebar();
        // Start on a local draft so New chat from the remote device header proves it overrides the active draft device.
        act(() => {
            ui.openDraft([], null, null, null, root.daemons.primaryId);
        });
        await settle();

        const header = deviceHeader();
        const more = header.querySelector<HTMLButtonElement>(
            `button[aria-label="Build box ${m.desktop_connections_device_actions()}"]`
        )!;
        expect(more).not.toBeNull();

        await press(more);
        await settle();
        expect(header.hasAttribute('data-open')).toBe(true);
        expect(header.getAttribute('data-collapsed')).toBeNull();
        expect(menuItemByKey('new-chat')).not.toBeNull();
        expect(menuItemByKey('settings')).not.toBeNull();

        // Dismiss the button popover before opening via right-click context menu.
        await press(more);
        await settle();

        await act(async () => {
            header.dispatchEvent(
                new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 20 })
            );
        });
        await settle();
        expect(header.hasAttribute('data-open')).toBe(true);

        await press(menuItemByKey('new-chat')!);
        await settle();

        expect(ui.draft).toBe(true);
        const activeDraft = ui.draftId ? ui.newChatDrafts.get(ui.draftId) : undefined;
        expect(activeDraft?.daemonId).toBe('enrolled:team:machine_build');
        expect(ui.draftWorkspace).toEqual({ mode: 'new' });

        // Respects Folder checkout when explicitly configured.
        const previous = newChatDefaults.worktree;
        try {
            newChatDefaults.setWorktree('main');
            await press(more);
            await settle();
            await press(menuItemByKey('new-chat')!);
            await settle();
            expect(ui.draftWorkspace).toBeNull();
        } finally {
            newChatDefaults.setWorktree(previous);
        }
    });

    it('shows why a Cloud server update was blocked by active runs and can still rename the device', async () => {
        const appliedVersions: number[] = [];
        const renamed: string[] = [];
        await mountSidebar({
            onApplyCloudUpdate: version => appliedVersions.push(version),
            cloudUpdateStatus: () => ({
                supported: true,
                installedVersion: 100,
                availableVersion: 101,
                operation: appliedVersions.length
                    ? {
                          id: 'op_1',
                          version: 101,
                          startedAt: Date.now(),
                          status: 'busy',
                          output: 'clowdy-server: upgrade refused: 2 run(s) are active',
                      }
                    : null,
            }),
            onRenameBackend: name => renamed.push(name),
        });

        const more = deviceHeader().querySelector<HTMLButtonElement>(
            `button[aria-label="Build box ${m.desktop_connections_device_actions()}"]`
        )!;
        await press(more);
        await settle();

        await vi.waitFor(() =>
            expect(menuItemByKey('server-update')?.textContent).toContain(
                m.desktop_connections_server_update_to({ version: 101 })
            )
        );
        expect(menuItemByKey('server-update')?.getAttribute('title')).toBeNull();
        await press(menuItemByKey('server-update')!);
        await settle();
        expect(appliedVersions).toEqual([101]);
        expect(document.body.querySelector('[role="menu"]')).toBeNull();
        expect(deviceHeader().hasAttribute('data-open')).toBe(false);
        const updateDialog = Array.from(document.body.querySelectorAll('[role="dialog"]')).find(element =>
            element
                .querySelector('[role="status"]')
                ?.textContent?.includes(m.desktop_connections_server_update_active_chats())
        )!;
        const updateOverlay = updateDialog.closest<HTMLElement>('[data-modal-overlay]');
        expect(Number(updateOverlay?.style.zIndex)).toBe(Z_INDEX.confirm);
        expect(updateDialog.textContent).toContain(m.desktop_connections_server_update_active_chats());
        expect(updateDialog.textContent).not.toContain('2 run(s) are active');

        await press(buttonNamed(updateDialog, m.desktop_workspace_details())!);
        expect(updateDialog.textContent).toContain('2 run(s) are active');

        await press(buttonNamed(updateDialog, m.common_close())!);
        await settle();

        // Opening via right-click context menu also closes when launching the update dialog.
        await act(async () => {
            deviceHeader().dispatchEvent(
                new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 20 })
            );
        });
        await settle();
        await vi.waitFor(() =>
            expect(menuItemByKey('server-update')?.textContent).toContain(
                m.desktop_connections_server_update_to({ version: 101 })
            )
        );
        expect(menuItemByKey('server-update')?.getAttribute('title')).toBe(
            m.desktop_connections_server_operation({ status: 'busy', version: 101 })
        );
        await press(menuItemByKey('server-update')!);
        await settle();
        expect(document.body.querySelector('[role="menu"]')).toBeNull();
        expect(deviceHeader().hasAttribute('data-open')).toBe(false);
        const contextUpdateDialog = Array.from(document.body.querySelectorAll('[role="dialog"]')).find(element =>
            element
                .querySelector('[role="status"]')
                ?.textContent?.includes(m.desktop_connections_server_update_active_chats())
        )!;
        await press(buttonNamed(contextUpdateDialog, m.common_close())!);
        await settle();

        await press(more);
        await settle();
        await press(menuItemByKey('rename')!);
        await settle();
        const input = document.body.querySelector<HTMLInputElement>('[role="dialog"] input')!;
        expect(input).not.toBeNull();
        type(input, 'Build box v2');
        await press(buttonNamed(document.body, m.common_save())!);
        await settle();
        expect(renamed).toEqual(['Build box v2']);
    });

    it('shows up-to-date status with version on a second line without a redundant tooltip and shows feedback while re-checking', async () => {
        let resolveRecheck: (() => void) | undefined;
        let checks = 0;
        const upToDateStatus: ServerUpdateStatus = {
            supported: true,
            installedVersion: 6506,
            availableVersion: null,
            operation: {
                id: 'op_prev',
                version: 6506,
                startedAt: Date.now() - 10_000,
                status: 'successful',
            },
        };
        const { bridge } = await mountSidebar({ cloudUpdateStatus: upToDateStatus });
        const origRequest = bridge.request;
        bridge.request = (async request => {
            if (
                request.method === 'GET' &&
                request.path.split('?')[0] === `/v1/machines/machine_build/daemon${ROUTES.serverUpdate}`
            ) {
                checks += 1;
                if (checks >= 2) {
                    await new Promise<void>(resolve => {
                        resolveRecheck = resolve;
                    });
                }
                return { ok: true, status: 200, body: upToDateStatus };
            }
            return origRequest(request);
        }) as BackendsBridge['request'];

        const more = deviceHeader().querySelector<HTMLButtonElement>(
            `button[aria-label="Build box ${m.desktop_connections_device_actions()}"]`
        )!;
        await press(more);
        await settle();

        await vi.waitFor(() =>
            expect(menuItemByKey('server-update')?.textContent).toContain(
                m.desktop_connections_server_up_to_date({ version: 6506 })
            )
        );
        const item = menuItemByKey('server-update')!;
        expect(item.textContent).toContain(m.desktop_connections_check_for_server_updates());
        expect(item.getAttribute('title')).toBeNull();
        expect(item.querySelector('[role="status"]')).toBeNull();

        await press(item);
        await settle();
        expect(document.body.querySelector('[role="menu"]')).not.toBeNull();
        expect(menuItemByKey('server-update')?.querySelector('[role="status"]')).not.toBeNull();
        expect(menuItemByKey('server-update')?.textContent).toContain(m.desktop_connections_server_checking_updates());

        await act(async () => resolveRecheck?.());
        await settle();
        expect(menuItemByKey('server-update')?.querySelector('[role="status"]')).toBeNull();
        expect(menuItemByKey('server-update')?.textContent).toContain(
            m.desktop_connections_server_up_to_date({ version: 6506 })
        );
    });

    it('offers Connect, Disconnect, and Reconnect across SSH and Cloud offline states', async () => {
        const ssh = mockBridge({
            environments: [{ ...BUILD, remoteMachineIds: { backend_team: 'machine_build' } }],
            statuses: { [BUILD.id]: { state: 'connected', serverVersion: '1', protocol: 1 } },
        });
        await mountSidebar({ sshBridge: ssh });

        const openMenu = async () => {
            const more = deviceHeader().querySelector<HTMLButtonElement>(
                `button[aria-label="Build box ${m.desktop_connections_device_actions()}"]`
            )!;
            await press(more);
            await settle();
        };

        await openMenu();
        const disconnectItem = menuItemByKey('disconnect');
        expect(disconnectItem).not.toBeNull();
        await press(disconnectItem!);
        await settle();
        expect(ssh.disconnect).toHaveBeenCalledWith(BUILD.id);

        act(() =>
            remoteEnvironments.apply({
                environments: [{ ...BUILD, remoteMachineIds: { backend_team: 'machine_build' } }],
                statuses: { [BUILD.id]: { state: 'idle' } },
            })
        );
        await openMenu();
        const connectItem = menuItemByKey('connect');
        expect(connectItem).not.toBeNull();
        await press(connectItem!);
        await settle();
        expect(ssh.connect).toHaveBeenCalledWith(BUILD.id);

        const retrySpy = vi.spyOn(root, 'retryEnrolledDaemon').mockResolvedValue();
        act(() => root.applyWorkspaceStatus({ daemonId: 'enrolled:team:machine_build', status: 'offline' }));
        await openMenu();
        const reconnectItem = menuItemByKey('reconnect');
        expect(reconnectItem).not.toBeNull();
        await press(reconnectItem!);
        await settle();
        expect(retrySpy).toHaveBeenCalledWith('enrolled:team:machine_build', FIXTURE_PROJECT_ID);
    });

    it('hides owner-only actions on shared team devices and jumps to the owned device card in Device settings', async () => {
        await mountSidebar({ ownerUserId: 'someone_else' });

        const sharedMore = deviceHeader().querySelector<HTMLButtonElement>(
            `button[aria-label="Build box ${m.desktop_connections_device_actions()}"]`
        )!;
        await press(sharedMore);
        await settle();

        expect(menuItemByKey('rename')).toBeNull();
        expect(menuItemByKey('server-update')).toBeNull();
        expect(menuItem(m.desktop_settings_device_section())).not.toBeNull();

        await act(async () => reactRoot.unmount());
        reactRoot = createRoot(container);
        root.dispose();
        stopBackends?.();
        stopRemote?.();

        await mountSidebar({ ownerUserId: 'user_max', controllerRequired: true });
        const ownedMore = deviceHeader().querySelector<HTMLButtonElement>(
            `button[aria-label="Build box ${m.desktop_connections_device_actions()}"]`
        )!;
        await press(ownedMore);
        await settle();

        await press(menuItemByKey('settings')!);
        await settle();

        expect(root.ui.settingsOpen).toBe(true);
        expect(root.ui.settingsPage).toBe('machines');
        await vi.waitFor(() =>
            expect(
                document.body
                    .querySelector('[data-settings-search-id="machines.machine.machine_build"]')
                    ?.hasAttribute('data-settings-search-highlight')
            ).toBe(true)
        );
        expect(root.ui.settingsJumpRequest).toBeNull();

        // Closing and reopening Settings does not replay the previous device jump highlight.
        act(() => root.ui.closeSettings());
        await settle();
        act(() => root.ui.openSettings('machines'));
        await settle();
        expect(
            document.body
                .querySelector('[data-settings-search-id="machines.machine.machine_build"]')
                ?.hasAttribute('data-settings-search-highlight')
        ).toBe(false);
    });

    it('collapses on header label click, ignores portaled contextmenu bubbling, and supports local device headers', async () => {
        const { ui } = await mountSidebar();
        const header = deviceHeader();
        const more = header.querySelector<HTMLButtonElement>(
            `button[aria-label="Build box ${m.desktop_connections_device_actions()}"]`
        )!;

        // Right-clicking inside an already-open portaled menu must not re-open the header context menu.
        await press(more);
        await settle();
        const settingsItem = menuItemByKey('settings')!;
        await act(async () => {
            settingsItem.dispatchEvent(
                new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })
            );
        });
        await settle();
        expect(document.body.querySelectorAll('[role="menu"]')).toHaveLength(1);
        await act(async () => {
            document.body
                .querySelector('[role="menu"]')!
                .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });
        await settle();
        expect(document.body.querySelectorAll('[role="menu"]')).toHaveLength(0);

        // Clicking the header name toggles collapse cleanly.
        const section = container.querySelector('[data-device-section="enrolled:team:machine_build"]')!;
        const nameSpan = [...header.querySelectorAll('span')].find(el => el.textContent === 'Build box')!;
        await act(async () => nameSpan.click());
        await settle();
        expect(section.hasAttribute('data-collapsed')).toBe(true);

        // Local DeviceMenu: New chat + Rename + Device settings (targets machines.this-device when !cloudOnly), no Connect/Disconnect/Update server.
        runInAction(() => {
            backends.worker = {
                memberships: [
                    {
                        backendId: 'backend_team',
                        machineId: 'machine_local',
                        url: 'https://backend.example:8443',
                        pinnedCa: false,
                    },
                ],
                links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
            };
            const dir = backends.directories.get('team')!;
            backends.directories.set('team', {
                ...dir,
                machines: [
                    ...dir.machines,
                    {
                        id: 'machine_local',
                        name: 'Studio Mac',
                        ownerUserId: 'user_max',
                        platform: 'darwin',
                        arch: 'arm64',
                        capabilities: null,
                        online: true,
                        lastSeenAt: Date.now(),
                        workspace: { access: 'owner' },
                    },
                ],
            });
        });

        const LocalView = observer(() => (
            <RootStoreProvider value={root}>
                <ProjectUiProvider value={ui}>
                    <ProjectProvider value={root.selectedProject!}>
                        <DeviceMenu
                            daemonId={root.daemons.primaryId}
                            machineName="Studio Mac"
                            status="connected"
                            project={root.selectedProject!}
                            deviceState={root.selectedProject!}
                            onClose={() => undefined}
                        />
                        {root.ui.settingsOpen && <SettingsWindow />}
                    </ProjectProvider>
                </ProjectUiProvider>
            </RootStoreProvider>
        ));
        await act(async () => reactRoot.render(<LocalView />));
        await settle();
        expect(menuItemByKey('new-chat')).not.toBeNull();
        expect(menuItemByKey('rename')).not.toBeNull();
        expect(menuItemByKey('connect')).toBeNull();
        expect(menuItemByKey('disconnect')).toBeNull();
        expect(menuItemByKey('reconnect')).toBeNull();
        expect(menuItemByKey('server-update')).toBeNull();

        await press(menuItemByKey('settings')!);
        await settle();
        await vi.waitFor(() =>
            expect(document.body.querySelector('[data-settings-search-id="machines.this-device"]')).not.toBeNull()
        );
    });

    it('handles legacy SSH update rejections without overlap, respects remoteDevicesPaused, and omits reconnect on host-key-changed', async () => {
        const ssh = mockBridge({
            environments: [{ ...BUILD, remoteMachineIds: { backend_team: 'machine_build' } }],
            statuses: { [BUILD.id]: { state: 'connected', serverVersion: '1', protocol: 1 } },
        });
        ssh.checkUpdate = vi.fn().mockResolvedValue({ version: 2, available: true });
        ssh.update = vi.fn().mockRejectedValue(new Error('Update failed on host'));
        const closeOrder: string[] = [];
        const progressSpy = vi.spyOn(toast, 'progress').mockImplementation(opts => {
            closeOrder.push(`open:${opts.title}`);
            return {
                update: vi.fn(),
                close: () => closeOrder.push(`close:${opts.title}`),
            } as unknown as ReturnType<typeof toast.progress>;
        });
        const errorSpy = vi.spyOn(toast, 'error').mockImplementation(() => '');

        // Without Cloud ownership, connected SSH falls back to legacy checkUpdate/update cleanly.
        await mountSidebar({ ownerUserId: 'someone_else', sshBridge: ssh });

        const openMenu = async () => {
            const more = deviceHeader().querySelector<HTMLButtonElement>(
                `button[aria-label="Build box ${m.desktop_connections_device_actions()}"]`
            )!;
            await press(more);
            await settle();
        };

        const closeMenu = async () => {
            await act(async () => {
                document.body
                    .querySelector('[role="menu"]')
                    ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            });
            await settle();
        };

        await openMenu();
        const legacyItem = menuItemByKey('legacy-update');
        expect(legacyItem).not.toBeNull();
        await press(legacyItem!);
        await vi.waitFor(() => expect(errorSpy).toHaveBeenCalledWith({ message: 'Update failed on host' }));
        expect(closeOrder).toEqual([
            `open:${m.desktop_connections_check_for_server_updates()}`,
            `close:${m.desktop_connections_check_for_server_updates()}`,
            `open:${m.desktop_connections_updating_server()}`,
            `close:${m.desktop_connections_updating_server()}`,
        ]);
        progressSpy.mockRestore();
        errorSpy.mockRestore();

        // remoteDevicesPaused disables SSH connect and hides SSH managed updates.
        ssh.checkServerUpdate = vi.fn();
        ssh.applyServerUpdate = vi.fn();
        act(() => {
            runInAction(() => {
                root.remoteDevicesPaused = true;
            });
            remoteEnvironments.apply({
                environments: [{ ...BUILD, remoteMachineIds: { backend_team: 'machine_build' } }],
                statuses: { [BUILD.id]: { state: 'connected', serverVersion: '1', protocol: 1 } },
            });
        });
        await openMenu();
        expect(menuItemByKey('server-update')).toBeNull();
        await closeMenu();

        act(() =>
            remoteEnvironments.apply({
                environments: [{ ...BUILD, remoteMachineIds: { backend_team: 'machine_build' } }],
                statuses: { [BUILD.id]: { state: 'idle' } },
            })
        );
        await openMenu();
        expect(menuItemByKey('connect')?.getAttribute('aria-disabled')).toBe('true');
        await closeMenu();

        // host-key-changed is non-retryable and omits Reconnect when the daemon is connected/healthy or failed.
        act(() => {
            runInAction(() => {
                root.remoteDevicesPaused = false;
            });
            remoteEnvironments.apply({
                environments: [{ ...BUILD, remoteMachineIds: { backend_team: 'machine_build' } }],
                statuses: { [BUILD.id]: { state: 'failed', failure: 'host-key-changed', message: 'Key changed' } },
            });
        });
        await openMenu();
        expect(menuItemByKey('reconnect')).toBeNull();
    });

    it('hides a remote device in this Space with undo, and disables hiding while a chat is running', async () => {
        const infoSpy = vi.spyOn(toast, 'info');
        await mountSidebar();

        const remoteBinding = root
            .projectBindings(FIXTURE_PROJECT_ID)
            .find(binding => binding.daemonId === 'enrolled:team:machine_build')!;
        const remoteState = remoteBinding.state!;

        // Make sure all runs on the remote device in this Space are terminal first -> Hide device is enabled.
        act(() => {
            runInAction(() => {
                for (const run of remoteState.runs.values()) {
                    remoteState.runs.set(run.id, { ...run, status: 'succeeded' });
                }
            });
        });

        const openMenu = async () => {
            const more = deviceHeader().querySelector<HTMLButtonElement>(
                `button[aria-label="Build box ${m.desktop_connections_device_actions()}"]`
            )!;
            await press(more);
            await settle();
        };

        await openMenu();
        const hideItem = menuItemByKey('hide');
        expect(hideItem).not.toBeNull();
        expect(hideItem?.getAttribute('aria-disabled')).toBeNull();

        await press(hideItem!);
        await settle();

        expect(root.isDeviceHidden(FIXTURE_PROJECT_ID, 'enrolled:team:machine_build')).toBe(true);
        expect(container.querySelector('[data-device-header="enrolled:team:machine_build"]')).toBeNull();
        expect(infoSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                message: m.desktop_space_device_hidden_notice({ name: 'Build box' }),
            })
        );

        // Undo from the toast brings the device back to the sidebar.
        const undoAction = infoSpy.mock.calls.at(-1)?.[0]?.action;
        act(() => undoAction?.onPress());
        await settle();
        expect(root.isDeviceHidden(FIXTURE_PROJECT_ID, 'enrolled:team:machine_build')).toBe(false);
        expect(container.querySelector('[data-device-header="enrolled:team:machine_build"]')).not.toBeNull();

        // Mark a non-archived chat's run as running -> Hide device becomes disabled with an explanation.
        const firstChat = [...remoteState.chats.values()].find(chat => chat.archivedAt === undefined)!;
        act(() => {
            runInAction(() => {
                remoteState.runs.set('run_active_test', {
                    id: 'run_active_test',
                    rootRunId: 'run_active_test',
                    chatId: firstChat.id,
                    projectId: remoteState.id,
                    role: 'orchestrator',
                    name: 'Orchestrator',
                    summary: 'Working',
                    engine: 'claude',
                    status: 'running',
                    createdAt: 1000,
                    startedAt: 1000,
                });
                remoteState.chats.set(firstChat.id, { ...firstChat, orchestratorRunId: 'run_active_test' });
            });
        });

        await openMenu();
        const disabledHide = menuItemByKey('hide');
        expect(disabledHide).not.toBeNull();
        expect(disabledHide?.getAttribute('aria-disabled')).toBe('true');
        expect(disabledHide?.getAttribute('title')).toBe(m.desktop_space_device_hide_active_chats());
        infoSpy.mockRestore();
    });
});
