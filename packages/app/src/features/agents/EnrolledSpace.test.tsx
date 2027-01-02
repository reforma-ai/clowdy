// @vitest-environment happy-dom
import { GridList } from '@clowdy/components/List';
import { Modal } from '@clowdy/components/Modal';
import { plainTextToDoc } from '@clowdy/components/RichInput';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { classifyBackendWorkspaceRoute, ROUTES } from '@clowdy/protocol';
import { runInAction } from 'mobx';
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createUnavailableTransport } from '../../daemon/config';
import {
    createFixtureData,
    FIXTURE_PROJECT_ID,
    FIXTURE_WORKSPACE_CHAT_ID,
    withFixtureWorkspace,
} from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { TransportError } from '../../daemon/transport';
import { PlaceTransportProvider, useOptionalPlaceTransport } from '../../daemon/usePlaceTransport';
import { DeviceStatusToast } from '../../shell/DeviceStatusToast';
import { deviceStatusBecomes, deviceStatusText } from '../../shell/deviceStatusText.testing';
import { Shell } from '../../shell/Shell';
import { ProjectProvider, ProjectUiProvider, RootStore, RootStoreProvider } from '../../stores';
import { BANNER_DELAY_MS, ENROLLED_OFFLINE_STALE_MS } from '../../stores/RootStore';
import { Backends } from '../backends/backendsStore';
import { fixtureBackends } from '../backends/fixtureBackends';
import { newChatDraftKey } from '../chats/composerDrafts';
import { setFiles } from '../chats/composerFiles';
import { projectsInfoOf, refreshFolderGit, useFolderGit } from '../openWith';
import { thisComputerName } from '../remote/remoteView';
import { buttonNamed, press, type as typeText } from '../remote/testing';
import { named } from '../settings/accessibleName';
import { addFolders } from '../settings/projects/projectActions';
import { useProjectsInfo } from '../settings/projects/useProjectsInfo';
import { SettingsWindow } from '../settings/SettingsWindow';
import { terminalsStoreOf } from '../terminal/useTerminalsStore';
import { AgentList } from './AgentList';
import { DraftChat } from './DraftChat';
import { DraftFolderSelect } from './DraftFolderSelect';
import { DraftMachineSelect } from './DraftMachineSelect';
import { Screen } from './Screen';
import { type SpaceBindingsData, useSpaceBindingsData } from './useSpaceBindingsData';
import { WorktreeCardHeader } from './WorktreeCardHeader';
import { worktreeKey } from './worktreeCards';

import type { BackendMachineView, Project, RootSnapshot, WorkerSpaceFolderAttachRequest } from '@clowdy/protocol';
import type { BackendConnection, BackendsBridge, BackendWorkspaceBinding } from '../../bridge/backends';
import type { FixtureData } from '../../daemon/fixtureData';
import type { KeyValueStorage } from '../../stores/storage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeRemoteSnapshot(project: Project, home = '/home/build'): RootSnapshot {
    return {
        home,
        projects: [project],
        spaceLinks: [{ projectId: project.id, backendId: 'backend_team', spaceId: 'space_site' }],
        cursor: 1,
    };
}

describe('Enrolled machines in one Space', () => {
    let container: HTMLDivElement;
    let reactRoot: Root;
    let localTransport: FixtureTransport;
    let remoteTransport: FixtureTransport;
    let remoteData: FixtureData;
    let ensureCalls: string[];

    beforeEach(() => {
        localStorage.clear();
        container = document.createElement('div');
        document.body.append(container);
        reactRoot = createRoot(container);
        ensureCalls = [];
        localTransport = new FixtureTransport({ data: createFixtureData() });
        remoteData = createFixtureData();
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

    afterEach(() => {
        act(() => reactRoot.unmount());
        container.remove();
        vi.restoreAllMocks();
    });

    function createMultiMachineSetup(opts?: {
        prelinked?: boolean;
        snapshot?: Partial<RootSnapshot>;
        cloudOnly?: boolean;
        storage?: KeyValueStorage;
    }) {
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
            ownerUserId: 'user_max',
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
            request: (async ({ method, path }) => {
                if (method === 'GET' && path === '/v1/machines') {
                    return { ok: true, status: 200, body: [remoteMachine] };
                }
                if (method === 'GET' && path === '/v1/spaces/space_site/folders') {
                    return {
                        ok: true,
                        status: 200,
                        body: [
                            {
                                id: 'bf_1',
                                spaceId: 'space_site',
                                name: 'car-rental',
                                git: { url: 'git@github.com:acme/car-rental.git' },
                            },
                        ],
                    };
                }
                if (method === 'GET' && path === '/v1/teams') {
                    return { ok: true, status: 200, body: [{ id: 'team_design', name: 'Design team' }] };
                }
                if (opts?.cloudOnly && method === 'GET' && path === '/v1/spaces') {
                    return {
                        ok: true,
                        status: 200,
                        body: [{ id: 'space_site', name: 'Site', teamId: 'team_design', createdAt: 10 }],
                    };
                }
                if (method === 'POST' && path === '/v1/machines/machine_build/spaces/space_site/ensure') {
                    ensureCalls.push(path);
                    return {
                        ok: true,
                        status: 200,
                        body: {
                            projectId: 'prj_remote',
                            folders: [{ id: 'fld_remote', backendFolderId: 'bf_1', name: 'site' }],
                        },
                    };
                }
                return { ok: false, status: 404, error: { code: 'not_found', message: 'Not found' } };
            }) as BackendsBridge['request'],
        };

        const backends = new Backends();
        const remoteWrapped = overrideTransport(remoteTransport, {
            isLocal: false,
            getRootSnapshot: async () =>
                Object.assign(
                    makeRemoteSnapshot({
                        id: 'prj_remote',
                        name: 'Remote Site',
                        folders: [{ id: 'fld_remote', path: '/home/build/site' }],
                        taskPrefix: 'REM',
                        settings: {},
                        createdAt: 100,
                        position: 0,
                    }),
                    opts?.snapshot
                ),
        });

        const root = new RootStore(localTransport, {
            backends,
            cloudOnly: opts?.cloudOnly,
            storage: opts?.storage,
            ensureWorkspace: async ({ connectionId, machineId }): Promise<BackendWorkspaceBinding> => ({
                daemonId: `enrolled:${connectionId}:${machineId}`,
                url: 'http://127.0.0.1:49999',
                token: 'tok',
                status: 'connected',
            }),
            createEnrolledTransport: () => remoteWrapped,
        });
        if (!opts?.prelinked) {
            backends.worker = {
                memberships: [
                    {
                        backendId: 'backend_team',
                        machineId: 'machine_mac',
                        url: 'https://backend.example:8443',
                        pinnedCa: false,
                    },
                ],
                links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
            };
        }
        return { root, backends, bridge, remoteWrapped };
    }

    it('opens a desktop cloud Space with an online unprepared device without approving any clone', async () => {
        const { backends, bridge, remoteWrapped } = createMultiMachineSetup();
        const snapshot = await remoteWrapped.getRootSnapshot();
        const root = new RootStore(localTransport, {
            backends,
            ensureWorkspace: async ({ connectionId, machineId }) => ({
                daemonId: `enrolled:${connectionId}:${machineId}`,
                url: 'http://127.0.0.1:49999',
                token: 'tok',
                status: 'connected',
            }),
            createEnrolledTransport: () =>
                overrideTransport(remoteWrapped, {
                    getRootSnapshot: async () => ({ ...snapshot, projects: [], spaceLinks: [] }),
                }),
        });
        const request = vi.spyOn(bridge, 'request');
        const ObservedScreen = observer(Screen);
        const started = backends.start(bridge);
        try {
            await started.loaded;
            await backends.refreshDirectory(backends.connectionOf('team')!);
            await root.load();
            runInAction(() => {
                root.sharedSpaces = [
                    {
                        connection: backends.connectionOf('team')!,
                        space: {
                            id: 'space_site',
                            name: 'Remote Site',
                            teamId: 'team_design',
                        },
                    },
                ];
            });
            const project = root.navigationProjects.find(
                project => root.spaceForUiProject(project.id)?.spaceId === 'space_site'
            )!;
            root.selectProject(project.id, { instant: true });
            await act(async () =>
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <ObservedScreen />
                    </RootStoreProvider>
                )
            );
            await vi.waitFor(() =>
                expect(root.spaceMachineChoices(project.id).some(choice => choice.online)).toBe(true)
            );
            expect({
                backendOnly: root.selectedProject?.backendOnly,
                cloneApprovals: request.mock.calls.filter(
                    ([input]) => input.method === 'POST' && input.path.endsWith('/ensure')
                ),
            }).toEqual({ backendOnly: true, cloneApprovals: [] });
        } finally {
            root.dispose();
            started.stop();
        }
    });

    it('lists local and granted remote machines, ensures Space on selection, and routes active/panel bindings', async () => {
        const { root, backends, bridge } = createMultiMachineSetup();
        await backends.start(bridge).loaded;
        await backends.refreshDirectory(backends.connectionOf('team')!);
        runInAction(() => {
            backends.worker = {
                memberships: [],
                links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
            };
        });
        await root.load();
        root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
        await vi.waitFor(() => expect(root.enrolled.has('enrolled:team:machine_build')).toBe(true));

        const choices = root.spaceMachineChoices(FIXTURE_PROJECT_ID);
        expect(choices.map(choice => [choice.name, choice.isLocal, choice.linked])).toEqual([
            ['This Mac', true, true],
            ['Build box', false, true],
        ]);

        const ensured = await root.ensureEnrolledSpace({
            connectionId: 'team',
            machineId: 'machine_build',
            backendId: 'backend_team',
            spaceId: 'space_site',
        });
        expect(ensureCalls).toEqual(['/v1/machines/machine_build/spaces/space_site/ensure']);
        expect(ensured.project.id).toBe('prj_remote');

        const ui = root.ui.forProject(FIXTURE_PROJECT_ID);
        ui.openChat('cht_remote_1');
        expect(root.activePlaceBinding(FIXTURE_PROJECT_ID)?.daemonId).toBe('enrolled:team:machine_build');
        expect(root.panelPlaceBinding(FIXTURE_PROJECT_ID)?.project.id).toBe('prj_remote');
        expect(root.projectUi('prj_remote')).toBe(ui);

        ui.openRun('r-na-02');
        root.history.back();
        root.history.forward();
        expect({ runId: ui.runId, daemonId: root.activePlaceBinding(FIXTURE_PROJECT_ID)?.daemonId }).toEqual({
            runId: 'r-na-02',
            daemonId: 'local',
        });
        root.history.back();

        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <Screen />
                </RootStoreProvider>
            );
        });
        expect(named(container, '[role="img"]', m.desktop_runs_on_name({ name: 'Build box' }))?.textContent).toBe(
            'Build box'
        );

        // Fails closed when enrolled peer is revoked or goes offline — never falls back to local.
        root.applyWorkspaceStatus({ daemonId: 'enrolled:team:machine_build', status: 'revoked' });
        const revokedBinding = root.activePlaceBinding(FIXTURE_PROJECT_ID);
        expect(revokedBinding?.status).toBe('revoked');
        expect(revokedBinding?.transport.isLocal).toBe(false);
        await expect(revokedBinding?.transport.getRootSnapshot()).rejects.toThrow();

        root.dispose();
    });

    it('goes back to a remote draft and forward to a chat on the same device', async () => {
        const { root, backends, bridge } = createMultiMachineSetup();
        const started = backends.start(bridge);
        const daemonId = 'enrolled:team:machine_build';
        try {
            await started.loaded;
            await backends.refreshDirectory(backends.connectionOf('team')!);
            runInAction(() => {
                backends.worker = {
                    memberships: [],
                    links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
                };
            });
            await root.load();
            root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
            await vi.waitFor(() =>
                expect(root.projectBindings(FIXTURE_PROJECT_ID).map(binding => binding.state?.status)).toEqual([
                    'ready',
                    'ready',
                ])
            );
            const ui = root.ui.forProject(FIXTURE_PROJECT_ID);
            ui.openDraft([], null, null, null, daemonId);
            const draftId = ui.draftId;

            await act(async () =>
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <Shell />
                    </RootStoreProvider>
                )
            );
            await press(container.querySelector('[role="row"][data-key="cht_remote_1"]'));
            expect(ui.chatId).toBe('cht_remote_1');

            await press(buttonNamed(container, m.desktop_settings_copy_back()));
            const forward = buttonNamed(container, m.desktop_settings_copy_forward())!;
            expect({ draftId: ui.draftId, daemonId: ui.draftDaemonId, forwardDisabled: forward.disabled }).toEqual({
                draftId,
                daemonId,
                forwardDisabled: false,
            });

            await press(forward);
            expect({ chatId: ui.chatId, draft: ui.draft }).toEqual({ chatId: 'cht_remote_1', draft: false });
        } finally {
            root.dispose();
            started.stop();
        }
    });

    it('opens Worktrees settings on the active enrolled checkout and asks that machine for folder setup', async () => {
        const { root, backends, bridge, remoteWrapped } = createMultiMachineSetup();
        try {
            await backends.start(bridge).loaded;
            await backends.refreshDirectory(backends.connectionOf('team')!);
            runInAction(() => {
                backends.worker = {
                    memberships: [],
                    links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
                };
            });
            await root.load();
            root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
            await vi.waitFor(() => expect(root.projectState('prj_remote')?.status).toBe('ready'));
            root.ui.forProject(FIXTURE_PROJECT_ID).openChat('cht_remote_1');
            root.ui.openSettings('worktrees');

            const read = vi.spyOn(remoteWrapped, 'getFolderGit');
            await act(async () =>
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <SettingsWindow />
                    </RootStoreProvider>
                )
            );

            expect(container.querySelector('button[aria-label="Space"]')?.textContent).toBe('Remote Site (Build box)');
            const edit = await vi.waitFor(() => {
                const button = named(container, 'button', 'Worktree settings for site');
                expect(button).toBeDefined();
                return button as HTMLButtonElement;
            });
            await act(async () => edit.click());
            expect(read).toHaveBeenCalledWith('prj_remote', 'fld_remote');
        } finally {
            for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
            root.dispose();
        }
    });

    it('renders WorktreeCardHeader without per-card machine badges and shows machine picker in DraftChat', async () => {
        const { root, backends, bridge, remoteWrapped } = createMultiMachineSetup();
        await backends.start(bridge).loaded;
        await backends.refreshDirectory(backends.connectionOf('team')!);
        runInAction(() => {
            backends.worker = {
                memberships: [
                    {
                        backendId: 'backend_team',
                        machineId: 'machine_mac',
                        url: 'https://backend.example:8443',
                        pinnedCa: false,
                    },
                ],
                links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
            };
        });
        await root.load();
        root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
        await vi.waitFor(() => expect(root.enrolled.has('enrolled:team:machine_build')).toBe(true));

        const ui = root.ui.forProject(FIXTURE_PROJECT_ID);
        const choices = root.spaceMachineChoices(FIXTURE_PROJECT_ID);
        const localFolder = root.selectedProject!.project.folders[0];

        await act(async () =>
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <ProjectUiProvider value={ui}>
                        <ProjectProvider value={root.selectedProject!}>
                            <div>
                                <GridList aria-label="Worktrees">
                                    <WorktreeCardHeader
                                        card={{
                                            key: 'local-main',
                                            main: true,
                                            folder: localFolder,
                                            folderName: 'car-rental',
                                            path: localFolder.path,
                                            missing: false,
                                            pending: false,
                                            used: true,
                                            roots: [],
                                            linkedChats: [],
                                            daemonId: 'local',
                                            isLocal: true,
                                            machineName: 'This computer',
                                        }}
                                        collapsed={false}
                                        onToggle={() => {}}
                                        archivedChats={[]}
                                    />
                                    <WorktreeCardHeader
                                        card={{
                                            key: 'remote-main',
                                            main: true,
                                            folder: { id: 'fld_remote', path: '/home/build/site' },
                                            folderName: 'site',
                                            path: '/home/build/site',
                                            missing: false,
                                            pending: false,
                                            used: true,
                                            roots: [],
                                            linkedChats: [],
                                            daemonId: 'enrolled:team:machine_build',
                                            isLocal: false,
                                            machineName: 'Build box',
                                            daemonStatus: 'connected',
                                            transport: remoteWrapped,
                                        }}
                                        collapsed={false}
                                        onToggle={() => {}}
                                        archivedChats={[]}
                                    />
                                </GridList>
                                <PlaceTransportProvider value={localTransport}>
                                    <DraftMachineSelect
                                        choices={choices}
                                        selectedDaemonId="enrolled:team:machine_build"
                                        onPick={() => {}}
                                    />
                                </PlaceTransportProvider>
                                <DraftChat
                                    missing={new Set()}
                                    machineChoices={choices}
                                    selectedDaemonId="local"
                                    onPickMachine={() => {}}
                                />
                            </div>
                        </ProjectProvider>
                    </ProjectUiProvider>
                </RootStoreProvider>
            )
        );

        expect(container.querySelector('[data-machine-badge]')).toBeNull();
        expect(container.querySelector('[aria-label="Machine: Build box"]'), 'device chip').not.toBeNull();

        root.dispose();
    });

    it('renames one device’s worktree in the sidebar and shows its current branch again when cleared', async () => {
        const root = new RootStore(localTransport, { storage: { getItem: () => null, setItem: () => {} } });
        await root.load();
        root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
        const project = root.selectedProject!;
        const folder = project.project.folders[0];
        const path = `${folder.path}-dev`;
        vi.spyOn(root, 'spaceForUiProject').mockReturnValue({ backendId: 'backend_team', spaceId: 'space_site' });
        const card = {
            key: worktreeKey(folder.id, path),
            folder,
            folderName: 'car-rental',
            path,
            missing: false,
            pending: false,
            used: true,
            roots: [],
            linkedChats: [],
        };
        const draw = (branch: string, canonicalPath?: string) =>
            act(async () =>
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <ProjectUiProvider value={root.ui.forProject(canonicalPath ? FIXTURE_PROJECT_ID : 'shared-ui')}>
                            <ProjectProvider value={project}>
                                <GridList aria-label="Worktrees">
                                    <WorktreeCardHeader
                                        id="local-worktree"
                                        card={{ ...card, branch: 'dev', daemonId: 'local', isLocal: true }}
                                        collapsed={false}
                                        onToggle={() => {}}
                                        archivedChats={[]}
                                    />
                                    <WorktreeCardHeader
                                        id="remote-worktree"
                                        card={{
                                            ...card,
                                            branch,
                                            daemonId: canonicalPath
                                                ? 'enrolled:team_readded:machine_build'
                                                : 'enrolled:team:machine_build',
                                            isLocal: false,
                                            ...(canonicalPath && {
                                                key: worktreeKey(folder.id, canonicalPath),
                                                path: canonicalPath,
                                                orderAliases: [card.key],
                                            }),
                                        }}
                                        collapsed={false}
                                        onToggle={() => {}}
                                        archivedChats={[]}
                                    />
                                </GridList>
                            </ProjectProvider>
                        </ProjectUiProvider>
                    </RootStoreProvider>
                )
            );
        const local = () => container.querySelector('[data-key="local-worktree"]')!;
        const remote = () => container.querySelector('[data-key="remote-worktree"]')!;
        const rename = async (name: string) => {
            await act(async () => {
                remote().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
            });
            await press(
                [...document.body.querySelectorAll('[role="menuitem"]')].find(
                    item => item.textContent === m.common_rename()
                )
            );
            const dialog = await vi.waitFor(() => {
                const dialog = named(document.body, '[role="dialog"]', m.desktop_worktree_rename());
                expect(dialog).not.toBeNull();
                return dialog!;
            });
            await typeText(named<HTMLInputElement>(dialog, 'input', m.desktop_workspace_worktree_name())!, name);
            await press(buttonNamed(dialog, m.common_save()));
            await vi.waitFor(() => expect(dialog.isConnected).toBe(false));
        };

        try {
            await draw('dev');
            expect(remote().textContent).toContain('dev');
            await rename('Remote devices');
            expect(remote().textContent).toContain('Remote devices');
            expect(local().textContent).toContain('dev');

            await draw('dev-next', `/private${path}`);
            expect(remote().textContent).toContain('Remote devices');
            await rename('');
            expect(remote().textContent).toContain('dev-next');
        } finally {
            for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
            root.dispose();
        }
    });

    it('shows explicitly saved worktree names in the web header without copying old local names', async () => {
        const nativeId = 'prj_remote';
        const daemonId = 'enrolled:team:machine_build';
        const path = '/home/build/site-dev';
        const key = worktreeKey('fld_remote', path);
        const localScope = JSON.stringify([nativeId, 'local']);
        const webScope = JSON.stringify(['backend_team', 'space_site', 'machine_build']);
        const storage = (scope: string, name: string): KeyValueStorage => {
            const names = [{ name, keys: [key] }];
            const data = new Map([[`clowdy:worktree-names:${scope}`, JSON.stringify(names)]]);
            return { getItem: key => data.get(key) ?? null, setItem: (key, value) => void data.set(key, value) };
        };
        const {
            root: web,
            backends,
            bridge,
        } = createMultiMachineSetup({
            prelinked: true,
            cloudOnly: true,
            storage: storage(webScope, 'Old browser name'),
        });
        const desktop = new RootStore(overrideTransport(remoteTransport, { isLocal: true }), {
            storage: storage(localScope, 'Old desktop name'),
        });
        const started = backends.start(bridge);
        try {
            await started.loaded;
            await backends.refreshDirectory(backends.connectionOf('team')!);
            await web.load();
            await web.refreshSharedSpaces(true);
            const uiId = web.sharedProject(web.allSharedSpaces[0]!).id;
            web.selectProject(uiId, { instant: true });
            await web.ensureEnrolledSpace({
                connectionId: 'team',
                machineId: 'machine_build',
                backendId: 'backend_team',
                spaceId: 'space_site',
            });
            const binding = await vi.waitFor(() => {
                const binding = web.projectBindings(uiId).find(binding => binding.daemonId === daemonId);
                expect(binding?.state).toBeDefined();
                return binding!;
            });
            const project = binding.state!;
            await project.load();
            const folder = project.project.folders[0];
            await act(async () =>
                reactRoot.render(
                    <RootStoreProvider value={web}>
                        <ProjectUiProvider value={web.ui.forProject(uiId)}>
                            <ProjectProvider value={project}>
                                <GridList aria-label="Worktrees">
                                    <WorktreeCardHeader
                                        card={{
                                            key,
                                            path,
                                            branch: 'kachurun/dev',
                                            folder,
                                            folderName: 'site',
                                            daemonId,
                                            isLocal: false,
                                            missing: false,
                                            pending: false,
                                            used: true,
                                            roots: [],
                                            linkedChats: [],
                                        }}
                                        collapsed={false}
                                        onToggle={() => {}}
                                        archivedChats={[]}
                                    />
                                </GridList>
                            </ProjectProvider>
                        </ProjectUiProvider>
                    </RootStoreProvider>
                )
            );
            const row = () => container.querySelector('[data-chat-move-place]');
            expect(row()?.textContent).toContain('kachurun/dev');

            await act(async () => {
                await desktop.load();
                await desktop.projectState(nativeId)?.load();
            });
            expect(desktop.ui.worktreeNames.find(localScope, [key])).toBeUndefined();
            expect(row()?.textContent).toContain('kachurun/dev');

            await act(async () => desktop.ui.worktreeNames.save(localScope, [key], 'Dev'));
            await vi.waitFor(() => expect(row()?.textContent).toContain('Dev'));
            expect(row()?.querySelector('[title="Dev"]')).toBeNull();

            await act(async () => desktop.ui.worktreeNames.save(localScope, Array<string>(20).fill(key), ''));
            await vi.waitFor(() => expect(row()?.textContent).toContain('kachurun/dev'));
        } finally {
            desktop.dispose();
            web.dispose();
            started.stop();
        }
    });

    it.each([false, true])(
        'waits for the card device to connect before observing terminals (local: %s)',
        async isLocal => {
            const { root, remoteWrapped } = createMultiMachineSetup();
            await root.load();
            root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
            const ui = root.ui.forProject(FIXTURE_PROJECT_ID);
            const cardTransport = isLocal ? localTransport : remoteWrapped;
            const list = vi.spyOn(cardTransport, 'listTerminals');
            const renderCard = (daemonStatus: 'connecting' | 'connected') =>
                act(async () =>
                    reactRoot.render(
                        <RootStoreProvider value={root}>
                            <ProjectUiProvider value={ui}>
                                <ProjectProvider value={root.selectedProject!}>
                                    <GridList aria-label="Worktrees">
                                        <WorktreeCardHeader
                                            card={{
                                                key: 'remote-main',
                                                main: true,
                                                folder: { id: 'fld_remote', path: '/home/build/site' },
                                                folderName: 'site',
                                                path: '/home/build/site',
                                                missing: false,
                                                pending: false,
                                                used: true,
                                                roots: [],
                                                linkedChats: [],
                                                daemonId: 'enrolled:team:machine_build',
                                                isLocal,
                                                machineName: 'Build box',
                                                daemonStatus,
                                                transport: cardTransport,
                                            }}
                                            collapsed={false}
                                            onToggle={() => {}}
                                            archivedChats={[]}
                                        />
                                    </GridList>
                                </ProjectProvider>
                            </ProjectUiProvider>
                        </RootStoreProvider>
                    )
                );

            await renderCard('connecting');
            expect(list).not.toHaveBeenCalled();

            await renderCard('connected');
            expect(list).toHaveBeenCalledWith(FIXTURE_PROJECT_ID);

            root.dispose();
        }
    );

    it('opens the other device’s worktree overview with its running terminal', async () => {
        localTransport = new FixtureTransport({ data: withFixtureWorkspace(createFixtureData()) });
        const remoteChat = remoteData.chats[0]!;
        const workspace = {
            id: 'ws_remote',
            folderId: 'fld_remote',
            path: '/home/build/site-preview',
            branch: 'preview',
            managed: true,
            ready: true,
        };
        remoteChat.workspace = workspace;
        remoteData.git['/home/build/site'] = { branch: 'main' };
        remoteData.worktrees = {
            '/home/build/site': [{ path: workspace.path, branch: 'preview', head: 'abcdef1' }],
        };
        remoteTransport = new FixtureTransport({ data: remoteData });
        const { root, backends, bridge, remoteWrapped } = createMultiMachineSetup();
        const daemonId = 'enrolled:team:machine_build';
        const started = backends.start(bridge);
        const ObservedScreen = observer(Screen);
        try {
            await started.loaded;
            await backends.refreshDirectory(backends.connectionOf('team')!);
            runInAction(() => {
                backends.worker = {
                    memberships: [],
                    links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
                };
            });
            await root.load();
            root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
            await vi.waitFor(() => expect(root.projectState(remoteChat.projectId)?.status).toBe('ready'));
            const ui = root.projectUi(FIXTURE_PROJECT_ID);
            await act(async () => {
                ui.setGroupByWorktree(true);
                ui.openChat(FIXTURE_WORKSPACE_CHAT_ID);
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <ObservedScreen />
                    </RootStoreProvider>
                );
            });
            expect(root.activePlaceBinding()?.transport).toBe(localTransport);

            const terminals = terminalsStoreOf(remoteWrapped);
            const startTerminal = () =>
                terminals.start(remoteChat.projectId, workspace.folderId, undefined, workspace.id);
            let busyTerminalId: string | undefined;
            await act(async () => {
                const session = (await startTerminal())!;
                session.update({ busy: true });
                busyTerminalId = session.info.id;
                await startTerminal();
            });
            const button = await vi.waitFor(() => {
                const target = container.querySelector<HTMLButtonElement>(
                    `[data-device-section="${daemonId}"] button[aria-label^="${m.desktop_terminal_running_commands({ count: 1 })}"]`
                );
                expect(target).not.toBeNull();
                return target!;
            });
            await press(button);

            expect(ui.chatId).toBeNull();
            expect(ui.checkout).toMatchObject({ daemonId, workspace });
            expect(ui.sidePanelPlace).toBeNull();
            expect(ui.sidePanelOpen).toBe(true);
            expect(ui.sidePanelTab).toBe('terminal');
            expect(root.panelPlaceBinding()?.transport).toBe(remoteWrapped);
            expect(terminals.activeOf(remoteChat.projectId, workspace.folderId, workspace.id)?.info.id).toBe(
                busyTerminalId
            );
            expect(
                container.querySelector(`[aria-label="${m.desktop_conversation_checkout_overview()}"]`)?.textContent
            ).toContain('preview');

            await act(async () => root.applyWorkspaceStatus({ daemonId, status: 'offline', error: 'Connection lost' }));
            expect(ui.checkout).toMatchObject({ daemonId, workspace });
            const overview = container.querySelector(`[aria-label="${m.desktop_conversation_checkout_overview()}"]`)!;
            expect(overview.textContent).toContain(m.desktop_conversation_device_offline({ name: 'Build box' }));
            expect(overview.textContent).toContain('preview');
            expect(overview.querySelector<HTMLButtonElement>('header > button')?.disabled).toBe(true);
            expect(overview.querySelector('[role="grid"]')).toBeNull();
        } finally {
            root.dispose();
            started.stop();
        }
    });

    it('opens folder placement when this computer has no copy of the Space', async () => {
        const { root, backends, bridge } = createMultiMachineSetup();
        const started = backends.start(bridge);
        await started.loaded;
        await backends.refreshDirectory(backends.connectionOf('team')!);
        await root.load();
        runInAction(() => {
            root.sharedSpaces = [
                {
                    connection: backends.connectionOf('team')!,
                    space: { id: 'space_site', name: 'Remote Site', teamId: 'team_design' },
                },
            ];
        });
        const project = root.navigationProjects.find(
            project => root.spaceForUiProject(project.id)?.spaceId === 'space_site'
        )!;
        root.selectProject(project.id, { instant: true });
        const daemonId = 'enrolled:team:machine_build';
        await vi.waitFor(() =>
            expect(root.projectBindings(project.id).find(binding => binding.daemonId === daemonId)?.state).toBeDefined()
        );
        await root
            .projectBindings(project.id)
            .find(binding => binding.daemonId === daemonId)!
            .state!.load();
        act(() => root.projectUi(project.id).openDraft([], null, null, null, daemonId));
        const ObservedScreen = observer(Screen);
        try {
            await act(async () =>
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <ObservedScreen />
                    </RootStoreProvider>
                )
            );
            await press(container.querySelector('[aria-label="Machine: Build box"]')!);
            await press(document.querySelector('[role="menuitemradio"][data-key="local"]')!);
            await vi.waitFor(() => expect(Modal.opened.at(-1)?.windowEl).toBeDefined());
            expect(Modal.opened.at(-1)!.windowEl!.textContent).toContain(thisComputerName());
            expect(ensureCalls).toEqual([]);
        } finally {
            for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
            root.dispose();
            started.stop();
        }
    });

    it('uses the draft device worktree start setting', async () => {
        await localTransport.command({ type: 'settings.setWorktreeStart', value: 'base' });
        const { root, backends, bridge, remoteWrapped } = createMultiMachineSetup({
            snapshot: { worktreeStart: 'checkout' },
        });
        const repository = await localTransport.getFolderGit(FIXTURE_PROJECT_ID, 'fld_car_rental');
        vi.spyOn(remoteWrapped, 'getFolderGit').mockResolvedValue(repository);
        vi.spyOn(remoteWrapped, 'getGitHead').mockResolvedValue({ branch: 'device-branch' });
        await backends.start(bridge).loaded;
        await backends.refreshDirectory(backends.connectionOf('team')!);
        runInAction(() => {
            backends.worker = {
                memberships: [],
                links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
            };
        });
        await root.load();
        root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
        const daemonId = 'enrolled:team:machine_build';
        await vi.waitFor(() =>
            expect(
                root.projectBindings(FIXTURE_PROJECT_ID).find(binding => binding.daemonId === daemonId)?.state
            ).toBeDefined()
        );
        await root
            .projectBindings(FIXTURE_PROJECT_ID)
            .find(binding => binding.daemonId === daemonId)!
            .state!.load();
        expect(root.sessionForTransport(remoteWrapped)?.worktreeStart).toBe('checkout');
        act(() => root.projectUi(FIXTURE_PROJECT_ID).openDraft([], null, { mode: 'new' }, null, daemonId));
        const ObservedScreen = observer(Screen);
        try {
            await act(async () =>
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <ObservedScreen />
                    </RootStoreProvider>
                )
            );
            await vi.waitFor(() =>
                expect(container.querySelector('[aria-label^="Where it runs:"]')?.getAttribute('aria-label')).toBe(
                    'Where it runs: New worktree from device-branch'
                )
            );
        } finally {
            root.dispose();
        }
    });

    it.each(['loading', 'failed'] as const)('keeps another device usable while this computer is %s', async status => {
        const { root, backends, bridge } = createMultiMachineSetup();
        await backends.start(bridge).loaded;
        await backends.refreshDirectory(backends.connectionOf('team')!);
        runInAction(() => {
            backends.worker = {
                memberships: [],
                links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
            };
        });
        await root.load();
        root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
        await vi.waitFor(() => expect(root.enrolled.has('enrolled:team:machine_build')).toBe(true));
        const local = root.selectedProject!;
        await local.load();
        const remote = root.projectBindings(FIXTURE_PROJECT_ID).find(binding => !binding.isLocal)!;
        await remote.state!.load();
        act(() => {
            root.projectUi(FIXTURE_PROJECT_ID).openChat('cht_remote_1');
            runInAction(() => {
                local.status = status;
                local.error = 'Local snapshot failed';
            });
        });
        try {
            await act(async () =>
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <Shell />
                    </RootStoreProvider>
                )
            );
            await vi.waitFor(() =>
                expect(container.querySelector('[data-device-section="enrolled:team:machine_build"]')).not.toBeNull()
            );
            expect(container.textContent).toContain('Remote deploy check');
            expect(container.querySelector('[data-device-section="local"]')).toBeNull();
            expect(root.projectUi(FIXTURE_PROJECT_ID).chatId).toBe('cht_remote_1');
        } finally {
            root.dispose();
        }
    });

    it.each(['footer', 'menu'] as const)('shows archives of all loaded devices from the %s', async entry => {
        const { root, backends, bridge } = createMultiMachineSetup();
        await backends.start(bridge).loaded;
        await backends.refreshDirectory(backends.connectionOf('team')!);
        runInAction(() => {
            backends.worker = {
                memberships: [],
                links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
            };
        });
        await root.load();
        root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
        const daemonId = 'enrolled:team:machine_build';
        await vi.waitFor(() =>
            expect(root.projectBindings(FIXTURE_PROJECT_ID).find(b => b.daemonId === daemonId)?.state).toBeDefined()
        );
        const binding = root.projectBindings(FIXTURE_PROJECT_ID).find(b => b.daemonId === daemonId)!;
        await binding.state!.load();
        await root.command({ type: 'chat.setArchived', chatId: 'cht_remote_1', archived: true });
        const ObservedScreen = observer(Screen);
        try {
            await act(async () =>
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <ObservedScreen />
                    </RootStoreProvider>
                )
            );
            if (entry === 'menu') {
                await press(buttonNamed(container, m.desktop_conversation_space_menu()));
                await press(
                    [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
                        item => item.dataset.key === 'archive'
                    )!
                );
            } else {
                await press(container.querySelector('[data-archived-chats-trigger]')!);
            }
            const row = () =>
                document.querySelector<HTMLElement>('[aria-label="Archived chats"] [data-key="cht_remote_1"]');
            await vi.waitFor(() => expect(row()).not.toBeNull());
            await press(row()!);
            await vi.waitFor(() => expect(root.projectUi(FIXTURE_PROJECT_ID).chatId).toBe('cht_remote_1'));
            expect(binding.state!.chats.get('cht_remote_1')?.archivedAt).toBeUndefined();
        } finally {
            root.dispose();
        }
    });

    it.each([false, true])('shows folder setup on a device while cloning: %s', async cloning => {
        const { root, backends, bridge, remoteWrapped } = createMultiMachineSetup();
        await backends.start(bridge).loaded;
        await backends.refreshDirectory(backends.connectionOf('team')!);
        runInAction(() => {
            backends.worker = {
                memberships: [],
                links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
            };
        });
        await root.load();
        root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
        const daemonId = 'enrolled:team:machine_build';
        await vi.waitFor(() =>
            expect(root.projectBindings(FIXTURE_PROJECT_ID).find(b => b.daemonId === daemonId)?.state).toBeDefined()
        );
        const binding = root.projectBindings(FIXTURE_PROJECT_ID).find(b => b.daemonId === daemonId)!;
        await binding.state!.load();
        const info = {
            projectId: binding.project.id,
            chats: 1,
            tasks: 0,
            activeRuns: 0,
            folders: [
                {
                    folderId: 'fld_remote',
                    exists: false,
                    chats: 1,
                    setup: { cloneUrl: 'https://example.com/site.git', ...(cloning && { cloning: true as const }) },
                },
            ],
        };
        vi.spyOn(remoteWrapped, 'getProjectsInfo').mockResolvedValue([info]);
        await projectsInfoOf(remoteWrapped).refreshProject(binding.project.id);
        const ui = root.projectUi(FIXTURE_PROJECT_ID);
        try {
            for (const layout of ['worktree', 'folder', 'simple'] as const) {
                act(() => ui.setChatListLayout(layout));
                await act(async () =>
                    reactRoot.render(
                        <RootStoreProvider value={root}>
                            <AgentList
                                selection={{ draft: false, chat: undefined, run: undefined }}
                                isCovered={false}
                                bindings={root.projectBindings(FIXTURE_PROJECT_ID)}
                                dataOf={id => ({ info: id === daemonId ? info : undefined, missing: new Set() })}
                            />
                        </RootStoreProvider>
                    )
                );
                const device = container.querySelector(`[data-device-section="${daemonId}"]`)!;
                expect(
                    device.querySelector(layout === 'simple' ? '[data-key^="@setup:"]' : '[data-setup]')
                ).not.toBeNull();
            }
        } finally {
            root.dispose();
        }
    });

    it.each([false, true])(
        'folds folders that were never set up on a device when another device has the Space, with other files in them: %s',
        async hasFiles => {
            const { root, backends, bridge, remoteWrapped } = createMultiMachineSetup();
            await backends.start(bridge).loaded;
            await backends.refreshDirectory(backends.connectionOf('team')!);
            runInAction(() => {
                backends.worker = {
                    memberships: [],
                    links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
                };
            });
            await root.load();
            root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
            const daemonId = 'enrolled:team:machine_build';
            await vi.waitFor(() =>
                expect(root.projectBindings(FIXTURE_PROJECT_ID).find(b => b.daemonId === daemonId)?.state).toBeDefined()
            );
            const binding = root.projectBindings(FIXTURE_PROJECT_ID).find(b => b.daemonId === daemonId)!;
            await binding.state!.load();
            await root.command({ type: 'chat.setArchived', chatId: 'cht_remote_1', archived: true });
            const info = {
                projectId: binding.project.id,
                chats: 1,
                tasks: 0,
                activeRuns: 0,
                folders: [
                    {
                        folderId: 'fld_remote',
                        exists: false,
                        chats: 1,
                        setup: {
                            cloneUrl: 'https://example.com/site.git',
                            ...(hasFiles && { hasFiles: true as const }),
                        },
                    },
                ],
            };
            vi.spyOn(remoteWrapped, 'getProjectsInfo').mockResolvedValue([info]);
            await projectsInfoOf(remoteWrapped).refreshProject(binding.project.id);
            const ui = root.projectUi(FIXTURE_PROJECT_ID);
            try {
                for (const layout of ['worktree', 'folder', 'simple'] as const) {
                    act(() => ui.setChatListLayout(layout));
                    await act(async () =>
                        reactRoot.render(
                            <RootStoreProvider value={root}>
                                <AgentList
                                    selection={{ draft: false, chat: undefined, run: undefined }}
                                    isCovered={false}
                                    bindings={root.projectBindings(FIXTURE_PROJECT_ID)}
                                    dataOf={id => ({ info: id === daemonId ? info : undefined, missing: new Set() })}
                                />
                            </RootStoreProvider>
                        )
                    );
                    const device = container.querySelector(`[data-device-section="${daemonId}"]`)!;
                    const own = device.querySelector('[data-setup], [data-key^="@setup:"]');
                    const folded = device.querySelector('[data-key^="@away:"]');
                    expect(Boolean(own)).toBe(hasFiles);
                    expect(folded?.textContent).toBe(hasFiles ? undefined : m.desktop_space_folders_away({ count: 1 }));
                }
            } finally {
                root.dispose();
            }
        }
    );

    it('starts the new chat even when the folders of a device cannot be read', async () => {
        const { root, backends, bridge, remoteWrapped } = createMultiMachineSetup();
        vi.spyOn(remoteWrapped, 'getProjectsInfo').mockRejectedValue(new Error('offline'));
        const ObservedScreen = observer(Screen);
        try {
            await backends.start(bridge).loaded;
            await backends.refreshDirectory(backends.connectionOf('team')!);
            runInAction(() => {
                backends.worker = {
                    memberships: [],
                    links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
                };
            });
            await root.load();
            root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
            await vi.waitFor(() =>
                expect(root.projectBindings(FIXTURE_PROJECT_ID).map(({ state }) => state?.status)).toEqual([
                    'ready',
                    'ready',
                ])
            );
            runInAction(() => root.projectBindings(FIXTURE_PROJECT_ID).forEach(({ state }) => state!.chats.clear()));
            const ui = root.ui.forProject(FIXTURE_PROJECT_ID);
            await act(async () =>
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <ObservedScreen />
                    </RootStoreProvider>
                )
            );
            expect(ui.draft).toBe(false);
            await vi.waitFor(() => expect(ui.draft).toBe(true), { timeout: 4000 });
        } finally {
            root.dispose();
        }
    });

    it('groups sidebar devices under muted headers in desktop multi-machine and single-device web modes without card badges', async () => {
        const { root, backends, bridge } = createMultiMachineSetup();
        await backends.start(bridge).loaded;
        await backends.refreshDirectory(backends.connectionOf('team')!);
        runInAction(() => {
            backends.worker = {
                memberships: [
                    {
                        backendId: 'backend_team',
                        machineId: 'machine_mac',
                        url: 'https://backend.example:8443',
                        pinnedCa: false,
                    },
                ],
                links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
            };
        });
        await root.load();
        root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
        await vi.waitFor(() => expect(root.enrolled.has('enrolled:team:machine_build')).toBe(true));

        const ui = root.ui.forProject(FIXTURE_PROJECT_ID);
        const spaceProject = root.selectedProject!;
        const remoteState = root
            .projectBindings(FIXTURE_PROJECT_ID)
            .find(binding => binding.daemonId === 'enrolled:team:machine_build')!.state!;
        await remoteState.load();

        const renderList = async () => {
            const bindings = root.projectBindings(FIXTURE_PROJECT_ID);
            await act(async () =>
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <DeviceStatusToast />
                        <ProjectUiProvider value={ui}>
                            <ProjectProvider value={spaceProject}>
                                <PlaceTransportProvider value={localTransport}>
                                    <AgentList
                                        selection={{ chat: undefined, run: undefined, draft: false }}
                                        isCovered={false}
                                        bindings={bindings}
                                    />
                                </PlaceTransportProvider>
                            </ProjectProvider>
                        </ProjectUiProvider>
                    </RootStoreProvider>
                )
            );
        };

        const remoteChat = remoteState.chats.get('cht_remote_1')!;
        runInAction(() => remoteState.chats.delete(remoteChat.id));
        for (const layout of ['worktree', 'folder', 'simple'] as const) {
            act(() => ui.setChatListLayout(layout));
            await renderList();
            const remote = container.querySelector('[data-device-section="enrolled:team:machine_build"]');
            expect(Boolean(remote?.querySelector('[data-chat-move-place]'))).toBe(layout !== 'simple');
        }

        runInAction(() => remoteState.chats.set(remoteChat.id, { ...remoteChat, archivedAt: 300 }));
        await renderList();
        expect(container.querySelector('[data-device-section="enrolled:team:machine_build"]')).toBeNull();

        // A loaded device that starts reconnecting shows in the toast only once that lasts.
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            act(() => root.applyWorkspaceStatus({ daemonId: 'enrolled:team:machine_build', status: 'connecting' }));
            await renderList();
            expect(deviceStatusText()).toBeUndefined();
            act(() => {
                vi.advanceTimersByTime(BANNER_DELAY_MS);
            });
            expect(deviceStatusText()).toBe(m.desktop_reconnecting_name({ name: 'Build box' }));
        } finally {
            vi.useRealTimers();
        }
        act(() => root.applyWorkspaceStatus({ daemonId: 'enrolled:team:machine_build', status: 'connected' }));

        act(() => ui.setChatListLayout('folder'));
        await renderList();
        expect(
            container.querySelector('[data-device-section="enrolled:team:machine_build"] [data-key^="@archive:"]')
        ).not.toBeNull();

        runInAction(() => remoteState.chats.delete(remoteChat.id));
        act(() => {
            ui.setChatListLayout('simple');
            ui.openDraft([], null, null, null, 'enrolled:team:machine_build');
        });
        await renderList();
        expect(
            container.querySelector('[data-device-section="enrolled:team:machine_build"] [data-key^="@draft:"]')
        ).not.toBeNull();

        runInAction(() => remoteState.chats.set(remoteChat.id, remoteChat));

        // 1. Desktop worktree, folder, and simple modes: local unlabelled at top, remote under muted header.
        for (const layout of ['worktree', 'folder', 'simple'] as const) {
            act(() => ui.setChatListLayout(layout));
            await renderList();

            expect(container.querySelector('[data-machine-badge]')).toBeNull();
            expect(container.querySelector('[data-device-header="local"]')).toBeNull();
            const remoteHeader = container.querySelector('[data-device-header="enrolled:team:machine_build"]');
            expect(remoteHeader?.textContent).toContain('Build box');
            expect(remoteHeader?.querySelector('svg')?.getAttribute('viewBox')).toBe('80 32 352 416');
            if (layout === 'simple') {
                const remoteSection = () =>
                    container.querySelector('[data-device-section="enrolled:team:machine_build"]')!;
                const toggle = () =>
                    container
                        .querySelector('[data-device-header="enrolled:team:machine_build"]')!
                        .querySelector<HTMLButtonElement>('button[aria-expanded]')!;
                expect(remoteSection().textContent).toContain('Remote deploy check');
                expect(toggle().getAttribute('aria-expanded')).toBe('true');

                act(() => toggle().click());
                await renderList();
                expect(toggle().getAttribute('aria-expanded')).toBe('false');
                expect(remoteSection().hasAttribute('data-collapsed')).toBe(true);
                expect(remoteSection().textContent).not.toContain('Remote deploy check');

                act(() => toggle().click());
                await renderList();
                expect(toggle().getAttribute('aria-expanded')).toBe('true');
                expect(remoteSection().hasAttribute('data-collapsed')).toBe(false);
                expect(remoteSection().textContent).toContain('Remote deploy check');
            } else {
                const firstRemoteHeader = container.querySelector(
                    '[data-device-section="enrolled:team:machine_build"] [data-folder-boundary]'
                );
                expect(firstRemoteHeader).toBeNull();
            }
        }

        // 2. Offline and revoked device status render inline on the device header.
        act(() => root.applyWorkspaceStatus({ daemonId: 'enrolled:team:machine_build', status: 'offline' }));
        await renderList();
        expect(
            container.querySelector('[data-device-header="enrolled:team:machine_build"] [data-status="offline"]')
                ?.textContent
        ).toBe('Offline');

        act(() => root.applyWorkspaceStatus({ daemonId: 'enrolled:team:machine_build', status: 'revoked' }));
        await renderList();
        expect(
            container.querySelector('[data-device-header="enrolled:team:machine_build"] [data-status="revoked"]')
                ?.textContent
        ).toBe('Workspace access was revoked');

        // A revoked device that the cloud no longer lists was removed: it leaves the sidebar and the device choices.
        const offersBuildBox = () =>
            root.spaceMachineChoices(FIXTURE_PROJECT_ID).some(c => c.daemonId === 'enrolled:team:machine_build');
        expect(offersBuildBox()).toBe(true);
        const directory = backends.directories.get('team')!;
        // A failed read of the machine list proves nothing: the device stays with its revoked header.
        runInAction(() =>
            backends.directories.set('team', { ...directory, machines: [], machinesError: 'Not reachable' })
        );
        await renderList();
        expect(container.querySelector('[data-device-header="enrolled:team:machine_build"]')).not.toBeNull();
        expect(offersBuildBox()).toBe(true);

        runInAction(() => backends.directories.set('team', { ...directory, machines: [] }));
        for (const layout of ['worktree', 'folder', 'simple'] as const) {
            act(() => ui.setChatListLayout(layout));
            await renderList();
            expect(container.querySelector('[data-device-section="enrolled:team:machine_build"]')).toBeNull();
        }
        expect(offersBuildBox()).toBe(false);
        runInAction(() => backends.directories.set('team', directory));

        // 3. Desktop with only local machine: no device headers in any layout.
        const localOnlyBindings = root.projectBindings(FIXTURE_PROJECT_ID).filter(binding => binding.isLocal);
        for (const layout of ['worktree', 'folder', 'simple'] as const) {
            act(() => ui.setChatListLayout(layout));
            await act(async () =>
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <ProjectUiProvider value={ui}>
                            <ProjectProvider value={spaceProject}>
                                <PlaceTransportProvider value={localTransport}>
                                    <AgentList
                                        selection={{ chat: undefined, run: undefined, draft: false }}
                                        isCovered={false}
                                        bindings={localOnlyBindings}
                                    />
                                </PlaceTransportProvider>
                            </ProjectProvider>
                        </ProjectUiProvider>
                    </RootStoreProvider>
                )
            );
            expect(container.querySelector('[data-device-header]')).toBeNull();
        }
        root.dispose();

        // 4. An empty connected machine still shows its folders in grouped layouts.
        const webBackends = new Backends();
        const remoteOnlyTransport = overrideTransport(remoteTransport, {
            isLocal: false,
            getRootSnapshot: async () =>
                makeRemoteSnapshot({
                    id: 'prj_remote',
                    name: 'Remote Site',
                    folders: [{ id: 'fld_remote', path: '/home/build/site' }],
                    taskPrefix: 'REM',
                    settings: {},
                    createdAt: 100,
                    position: 0,
                }),
        });
        const webRoot = new RootStore(createUnavailableTransport('Local daemon unavailable', false), {
            backends: webBackends,
            cloudOnly: true,
            ensureWorkspace: async ({ connectionId, machineId }): Promise<BackendWorkspaceBinding> => ({
                daemonId: `enrolled:${connectionId}:${machineId}`,
                url: 'http://127.0.0.1:49999',
                token: 'tok',
                status: 'connected',
            }),
            createEnrolledTransport: () => remoteOnlyTransport,
        });
        const webRootBridge: BackendsBridge = {
            ...bridge,
            request: (async req => {
                if (req.method === 'GET' && req.path === '/v1/spaces') {
                    return {
                        ok: true,
                        status: 200,
                        body: [{ id: 'space_site', name: 'Site', teamId: 'team_design', createdAt: 10 }],
                    };
                }
                return bridge.request(req);
            }) as BackendsBridge['request'],
        };
        await webBackends.start(webRootBridge).loaded;
        await webBackends.refreshDirectory(webBackends.connectionOf('team')!);
        await webRoot.load();
        await webRoot.refreshSharedSpaces(true);
        const spaceChoice = webRoot.allSharedSpaces[0]!;
        const webUiId = webRoot.sharedProject(spaceChoice).id;
        webRoot.selectProject(webUiId, { instant: true });
        await webRoot.ensureEnrolledSpace({
            connectionId: 'team',
            machineId: 'machine_build',
            backendId: 'backend_team',
            spaceId: 'space_site',
        });
        await vi.waitFor(() => expect(webRoot.projectBindings(webUiId).length).toBeGreaterThan(0));

        const webBindings = webRoot.projectBindings(webUiId);
        const webBinding = webBindings[0]!;
        await webBinding.state?.load();
        runInAction(() => webBinding.state!.chats.clear());
        const webUi = webRoot.ui.forProject(webUiId);
        const renderWebList = (bindings = webBindings) =>
            act(async () =>
                reactRoot.render(
                    <RootStoreProvider value={webRoot}>
                        <ProjectUiProvider value={webUi}>
                            <ProjectProvider value={webBinding.state!}>
                                <PlaceTransportProvider value={webBinding.transport}>
                                    <AgentList
                                        selection={{ chat: undefined, run: undefined, draft: false }}
                                        isCovered={false}
                                        bindings={bindings}
                                    />
                                </PlaceTransportProvider>
                            </ProjectProvider>
                        </ProjectUiProvider>
                    </RootStoreProvider>
                )
            );
        for (const layout of ['worktree', 'folder', 'simple'] as const) {
            act(() => webUi.setChatListLayout(layout));
            await renderWebList();
            const list = container.querySelector('[aria-label="Agents"]');
            if (layout === 'simple') expect(list?.textContent).toContain('No chats yet');
            else expect(list?.querySelector('[data-chat-move-place]')?.textContent).toContain('site');
            expect(container.querySelector('[aria-label="New chat"]')).not.toBeNull();
        }
        // Reconnecting hides the empty state at once.
        await renderWebList([{ ...webBinding, status: 'connecting' }]);
        expect(container.querySelector('[aria-label="Agents"]')?.textContent).not.toContain('No chats yet');
        webRoot.dispose();
    });

    it('keeps the header of a device that stays offline after its chats are dropped, until they are back', async () => {
        const daemonId = 'enrolled:team:machine_build';
        const { root, backends, bridge } = createMultiMachineSetup();
        const ObservedScreen = observer(Screen);
        const started = backends.start(bridge);
        try {
            await started.loaded;
            await backends.refreshDirectory(backends.connectionOf('team')!);
            runInAction(() => {
                backends.worker = {
                    memberships: [],
                    links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
                };
            });
            await root.load();
            root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
            await act(async () =>
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <ObservedScreen />
                    </RootStoreProvider>
                )
            );
            const section = () => container.querySelector(`[data-device-section="${daemonId}"]`);
            await vi.waitFor(() => expect(section()?.textContent).toContain('Remote deploy check'));

            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
            try {
                act(() => root.applyWorkspaceStatus({ daemonId, status: 'offline' }));
                expect(section()?.textContent).toContain('Remote deploy check');
                await act(async () => {
                    vi.advanceTimersByTime(ENROLLED_OFFLINE_STALE_MS);
                });
            } finally {
                vi.useRealTimers();
            }
            expect(root.projectBindings(FIXTURE_PROJECT_ID).find(b => b.daemonId === daemonId)?.state).toBeUndefined();
            expect(section()?.textContent).toContain('Build box');
            expect(section()?.querySelector('[data-status="offline"]')?.textContent).toBe('Offline');
            expect(section()?.textContent).not.toContain('Remote deploy check');
            expect(section()?.querySelector('button[aria-expanded="true"]')).toBeNull();

            // The cloud that stops answering too does not take the device away.
            await act(async () => backends.apply([{ ...backends.connectionOf('team')!, status: 'unreachable' }]));
            expect(section()?.querySelector('[data-status="offline"]')).not.toBeNull();
            await act(async () => backends.apply([{ ...backends.connectionOf('team')!, status: 'connected' }]));

            // Its place is kept while the chats load again.
            act(() => root.applyWorkspaceStatus({ daemonId, status: 'connected' }));
            expect(section()).not.toBeNull();
            await vi.waitFor(() => expect(section()?.textContent).toContain('Remote deploy check'));
            expect(section()?.querySelector('[data-status]')).toBeNull();
        } finally {
            root.dispose();
            started.stop();
        }
    });

    it('useOptionalPlaceTransport respects active draftDaemonId even while ui.chatId retains a local chat', async () => {
        const { root, backends, bridge, remoteWrapped } = createMultiMachineSetup();
        await backends.start(bridge).loaded;
        await backends.refreshDirectory(backends.connectionOf('team')!);
        runInAction(() => {
            backends.worker = {
                memberships: [],
                links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
            };
        });
        await root.load();
        root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
        await vi.waitFor(() => expect(root.enrolled.has('enrolled:team:machine_build')).toBe(true));

        const ui = root.ui.forProject(FIXTURE_PROJECT_ID);
        // Remember a local chat first, then open a draft targeting the enrolled peer (UiStore retains ui.chatId).
        const localChatId = [...root.selectedProject!.chats.keys()][0]!;
        ui.openChat(localChatId);
        ui.openDraft([], null, null, null, 'enrolled:team:machine_build');
        expect(ui.chatId).toBe(localChatId);
        expect(ui.draft).toBe(true);
        expect(ui.draftDaemonId).toBe('enrolled:team:machine_build');

        let observed: unknown;
        function Probe() {
            observed = useOptionalPlaceTransport();
            return null;
        }
        await act(async () =>
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <ProjectProvider value={root.selectedProject!}>
                        <Probe />
                    </ProjectProvider>
                </RootStoreProvider>
            )
        );
        expect(observed).toBe(remoteWrapped);

        // Switching the draft back to local resolves localTransport (not stale remote/local chatId or a peer sidePanelPlace).
        root.rememberWorkspaceDaemon('ws_remote_panel', 'enrolled:team:machine_build');
        await act(async () => {
            ui.setDraftDaemon(null);
            ui.setSidePanelPlace({
                folder: { id: 'fld_remote', path: '/home/build/site' },
                workspace: {
                    id: 'ws_remote_panel',
                    folderId: 'fld_remote',
                    path: '/home/build/site-wt',
                    branch: 'feat/remote',
                    managed: true,
                    ready: true,
                },
            });
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <ProjectProvider value={root.selectedProject!}>
                        <Probe />
                    </ProjectProvider>
                </RootStoreProvider>
            );
        });
        expect(observed).toBe(localTransport);

        root.dispose();
    });

    it('resolves allProjectIds and spaceTargetFor for enrolled peer projects even when unloaded', async () => {
        const { root, backends, bridge } = createMultiMachineSetup();
        await backends.start(bridge).loaded;
        await backends.refreshDirectory(backends.connectionOf('team')!);
        runInAction(() => {
            backends.workerStatus = 'ready';
            backends.worker = {
                memberships: [
                    {
                        backendId: 'backend_team',
                        machineId: 'machine_mac',
                        url: 'https://backend.example:8443',
                        pinnedCa: false,
                    },
                ],
                links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
            };
        });
        await root.load();
        await root.openEnrolledDaemon({
            connectionId: 'team',
            machineId: 'machine_build',
            backendId: 'backend_team',
        });
        const peer = root.enrolled.get('enrolled:team:machine_build')!;
        runInAction(() => {
            peer.states.delete('prj_remote');
        });
        expect(root.allProjectIds()).toContain('prj_remote');
        expect(root.spaceTargetFor({ projectId: 'prj_remote' })).toMatchObject({
            backendId: 'backend_team',
            spaceId: 'space_site',
            machineId: 'machine_build',
        });
        expect(root.projectState('prj_remote')).toBeUndefined();
        expect(root.projectById('prj_remote')?.id).toBe('prj_remote');
        root.dispose();
    });

    it('useProjectsInfo preserves cached ProjectInfo for a failed daemon during multi-daemon reload', async () => {
        const { root, backends, bridge, remoteWrapped } = createMultiMachineSetup();
        await backends.start(bridge).loaded;
        await backends.refreshDirectory(backends.connectionOf('team')!);
        runInAction(() => {
            backends.worker = {
                memberships: [],
                links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
            };
        });
        await root.load();
        root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
        await vi.waitFor(() => expect(root.enrolled.get('enrolled:team:machine_build')?.phase).toBe('ready'));

        let failRemote = false;
        const remoteInfoSpy = vi.spyOn(remoteWrapped, 'getProjectsInfo').mockImplementation(async () => {
            if (failRemote) throw new Error('peer timed out');
            return [
                {
                    projectId: 'prj_remote',
                    chats: 0,
                    tasks: 0,
                    activeRuns: 0,
                    folders: [{ folderId: 'fld_remote', exists: true, git: true, branch: 'main', chats: 0 }],
                    workspaces: [],
                },
            ];
        });

        let latest: { info: ReadonlyMap<string, unknown>; failed: boolean } = { info: new Map(), failed: false };
        function Probe({ reloadKey }: { reloadKey: string }) {
            latest = useProjectsInfo({ poll: false, reloadKey });
            return null;
        }

        await act(async () =>
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <Probe reloadKey="1" />
                </RootStoreProvider>
            )
        );
        await vi.waitFor(() => expect(latest.info.has('prj_remote')).toBe(true));
        expect(latest.failed).toBe(false);

        // Next full reload: local succeeds, remote fails -> cached remote ProjectInfo must stay intact and failed becomes true.
        failRemote = true;
        await act(async () =>
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <Probe reloadKey="2" />
                </RootStoreProvider>
            )
        );
        await vi.waitFor(() => expect(latest.failed).toBe(true));
        expect(latest.info.has('prj_remote')).toBe(true);
        expect(latest.info.has(FIXTURE_PROJECT_ID)).toBe(true);
        expect(remoteInfoSpy).toHaveBeenCalledTimes(2);
        root.dispose();
    });

    it('useSpaceBindingsData shares ProjectsInfoStore with useFolderGit and refreshes infoByDaemon on onFolderGitRefresh', async () => {
        const { root, backends, bridge, remoteWrapped } = createMultiMachineSetup();
        try {
            await backends.start(bridge).loaded;
            await backends.refreshDirectory(backends.connectionOf('team')!);
            runInAction(() => {
                backends.worker = {
                    memberships: [],
                    links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
                };
            });
            await root.load();
            root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
            await vi.waitFor(() => expect(root.enrolled.get('enrolled:team:machine_build')?.phase).toBe('ready'));

            let remoteBranch = 'main';
            vi.spyOn(remoteWrapped, 'getGitHead').mockImplementation(async () => ({ branch: remoteBranch }));
            const remoteInfoSpy = vi.spyOn(remoteWrapped, 'getProjectsInfo').mockImplementation(async () => [
                {
                    projectId: 'prj_remote',
                    chats: 0,
                    tasks: 0,
                    activeRuns: 0,
                    folders: [{ folderId: 'fld_remote', exists: true, git: true, branch: remoteBranch, chats: 0 }],
                    workspaces: [],
                },
            ]);

            let latestData: SpaceBindingsData | undefined;
            function Probe() {
                const bindings = root.projectBindings(FIXTURE_PROJECT_ID);
                latestData = useSpaceBindingsData(root, bindings, false, true);
                const git = useFolderGit('prj_remote', 'fld_remote');
                return (
                    <div>
                        <span data-daemon-branch>
                            {latestData.infoByDaemon.get('enrolled:team:machine_build')?.folders[0]?.branch ?? 'none'}
                        </span>
                        <span data-folder-branch>{git?.branch ?? 'none'}</span>
                    </div>
                );
            }

            await act(async () =>
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <PlaceTransportProvider value={remoteWrapped}>
                            <Probe />
                        </PlaceTransportProvider>
                    </RootStoreProvider>
                )
            );
            await vi.waitFor(() => expect(container.querySelector('[data-daemon-branch]')?.textContent).toBe('main'));
            expect(container.querySelector('[data-folder-branch]')?.textContent).toBe('main');

            // Refreshing via refreshFolderGit updates both infoByDaemon and useFolderGit via a single coalesced RPC.
            remoteInfoSpy.mockClear();
            remoteBranch = 'feat/remote-branch';
            await act(async () => {
                refreshFolderGit('prj_remote', 'fld_remote');
            });
            await vi.waitFor(() =>
                expect(container.querySelector('[data-daemon-branch]')?.textContent).toBe('feat/remote-branch')
            );
            expect(container.querySelector('[data-folder-branch]')?.textContent).toBe('feat/remote-branch');
            expect(remoteInfoSpy).toHaveBeenCalledTimes(1);
            expect(remoteInfoSpy).toHaveBeenCalledWith('prj_remote');
            expect(latestData?.infoByDaemon.get('enrolled:team:machine_build')).toBe(
                projectsInfoOf(remoteWrapped).get('prj_remote')
            );

            vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
            // Re-mount with the timer controlled, without a Git event or window focus.
            await act(async () => reactRoot.render(null));
            await act(async () =>
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <PlaceTransportProvider value={remoteWrapped}>
                            <Probe />
                        </PlaceTransportProvider>
                    </RootStoreProvider>
                )
            );
            remoteBranch = 'feat/polled-branch';
            await act(async () => {
                vi.advanceTimersByTime(60_000);
            });
            expect(container.querySelector('[data-daemon-branch]')?.textContent).toBe('feat/polled-branch');
            vi.useRealTimers();

            // Identical answer on focus preserves infoByDaemon Map identity.
            const infoMapBeforeFocus = latestData?.infoByDaemon;
            await act(async () => void window.dispatchEvent(new Event('focus')));
            expect(latestData?.infoByDaemon).toBe(infoMapBeforeFocus);
        } finally {
            vi.useRealTimers();
            root.dispose();
        }
    });

    it('creates a Space directly on an online remote machine and adds remote folders via projectById', async () => {
        const { root, backends, bridge, remoteWrapped } = createMultiMachineSetup();
        await backends.start(bridge).loaded;
        await backends.refreshDirectory(backends.connectionOf('team')!);
        await root.load();

        expect(root.availableCreateMachines().map(m => m.daemonId)).toEqual(['local', 'enrolled:team:machine_build']);

        const remoteRequest = vi.spyOn(bridge, 'request').mockImplementation(async req => {
            if (req.method === 'GET' && req.path === '/v1/teams') {
                return { ok: true, status: 200, body: [{ id: 'team_1', name: 'Team', role: 'owner' }] };
            }
            if (req.method === 'POST' && req.path === '/v1/spaces') {
                return { ok: true, status: 200, body: { id: 'space_new', name: 'GPU App' } };
            }
            return { ok: true, status: 200, body: [] };
        });

        let createdRemoteProject: Project = {
            id: 'prj_remote_new',
            name: 'GPU App',
            folders: [{ id: 'fld_remote_new', path: '/srv/gpu-app' }],
            taskPrefix: 'GPU',
            settings: {},
            createdAt: 10,
            position: 1,
        };
        const commandSpy = vi.spyOn(remoteWrapped, 'command').mockImplementation(async cmd => {
            if (cmd.type === 'project.add') {
                expect(cmd.backend).toEqual({ backendId: 'backend_team', spaceId: 'space_new' });
                expect(cmd.folders).toEqual(['/srv/gpu-app']);
                return { ok: true, requestId: 'r1', data: { project: createdRemoteProject } };
            }
            if (cmd.type === 'project.update') {
                createdRemoteProject = {
                    ...createdRemoteProject,
                    folders: [...createdRemoteProject.folders, { id: 'fld_remote_2', path: '/srv/gpu-data' }],
                };
                return { ok: true, requestId: 'r2', data: { project: createdRemoteProject } };
            }
            return { ok: true, requestId: 'r0', data: {} };
        });
        vi.spyOn(remoteWrapped, 'getRootSnapshot').mockImplementation(async () => ({
            ...makeRemoteSnapshot(createdRemoteProject),
            projects: [createdRemoteProject],
        }));

        const added = await root.addProject(
            { name: 'GPU App', folders: ['/srv/gpu-app'] },
            { daemonId: 'enrolled:team:machine_build' }
        );
        expect(added.ok).toBe(true);
        if (added.ok) expect(added.data.project.id).toBe('prj_remote_new');
        expect(remoteRequest).not.toHaveBeenCalledWith(
            expect.objectContaining({ method: 'POST', path: '/v1/machines/machine_build/spaces' })
        );

        await addFolders(root, root.daemons.transportOf('enrolled:team:machine_build'), createdRemoteProject, [
            '/srv/gpu-data',
        ]);
        expect(commandSpy).toHaveBeenCalledWith({
            type: 'project.update',
            projectId: 'prj_remote_new',
            folders: [{ id: 'fld_remote_new' }, { path: '/srv/gpu-data' }],
            expectedFolders: [{ id: 'fld_remote_new', path: '/srv/gpu-app' }],
        });
        root.dispose();
    });

    it('forwards selected folderIds on ensureEnrolledSpace and disables non-git folders/remotes in selectors', async () => {
        const ensureBodies: unknown[] = [];
        const { root, backends, bridge } = createMultiMachineSetup();
        const origRequest = bridge.request.bind(bridge);
        vi.spyOn(bridge, 'request').mockImplementation(async req => {
            if (req.method === 'POST' && req.path === '/v1/machines/machine_build/spaces/space_site/ensure') {
                ensureBodies.push(req.body);
            }
            return origRequest(req);
        });

        await backends.start(bridge).loaded;
        await backends.refreshDirectory(backends.connectionOf('team')!);
        await root.load();

        await root.ensureEnrolledSpace({
            connectionId: 'team',
            machineId: 'machine_build',
            backendId: 'backend_team',
            spaceId: 'space_site',
            folderIds: ['bf_only'],
        });
        expect(ensureBodies).toEqual([{ folderIds: ['bf_only'] }]);

        const host = document.createElement('div');
        document.body.append(host);
        const uiRoot = createRoot(host);
        const onPickMachine = vi.fn();
        const onPickFolder = vi.fn();
        act(() => {
            uiRoot.render(
                <>
                    <DraftMachineSelect
                        choices={[
                            {
                                daemonId: 'local',
                                name: thisComputerName(),
                                isLocal: true,
                                online: true,
                                linked: true,
                                status: 'connected',
                            },
                            {
                                daemonId: 'enrolled:team:machine_build',
                                name: 'Build box',
                                isLocal: false,
                                online: true,
                                linked: true,
                                status: 'connected',
                                connectionId: 'team',
                                machineId: 'machine_build',
                                backendId: 'backend_team',
                                spaceId: 'space_site',
                            },
                        ]}
                        selectedDaemonId="local"
                        disableRemoteReason="Needs a folder with a git remote"
                        onPick={onPickMachine}
                    />
                    <DraftFolderSelect
                        folders={[
                            { id: 'f_git', path: '/work/app' },
                            { id: 'f_notes', path: '/work/notes' },
                        ]}
                        selectedId="f_git"
                        missing={new Set()}
                        remoteNoGitIds={new Set(['f_notes'])}
                        onPick={onPickFolder}
                    />
                </>
            );
        });

        const machineTrigger = host.querySelector('[aria-label="Machine: This Mac"]') as HTMLButtonElement;
        act(() => machineTrigger.click());
        expect(document.body.textContent).toContain('Needs a folder with a git remote');

        const folderTrigger = host.querySelector('[aria-label="Folder: app"]') as HTMLButtonElement;
        act(() => folderTrigger.click());
        expect(document.body.textContent).toContain(m.desktop_conversation_folder_no_git_remote());

        act(() => uiRoot.unmount());
        host.remove();
        root.dispose();
    });

    it('never exposes unlinked remote projects in navigationProjects', async () => {
        const { root, backends, bridge, remoteWrapped } = createMultiMachineSetup();
        const remotePersonal: Project = {
            id: 'prj_remote_personal',
            name: 'Personal',
            personal: true,
            folders: [{ id: 'fld_remote_personal', path: '/home/build/Clowdy/Personal' }],
            taskPrefix: 'PER',
            settings: {},
            createdAt: 1,
            position: 0,
        };
        const baseSnapshot = await remoteWrapped.getRootSnapshot();
        vi.spyOn(remoteWrapped, 'getRootSnapshot').mockResolvedValue({
            ...baseSnapshot,
            projects: [remotePersonal, ...baseSnapshot.projects],
        });

        await backends.start(bridge).loaded;
        await backends.refreshDirectory(backends.connectionOf('team')!);
        runInAction(() => {
            backends.worker = {
                memberships: [],
                links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
            };
        });
        await root.load();
        root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
        await vi.waitFor(() => expect(root.enrolled.has('enrolled:team:machine_build')).toBe(true));

        expect(root.navigationProjects.some(p => p.id === 'prj_remote_personal')).toBe(false);
        expect(root.navigationProjects.some(p => p.id === 'prj_remote_unlinked')).toBe(false);
        root.dispose();
    });

    it('lists remote machines in a Space no backend knows and keeps them disabled with a sync explanation', async () => {
        const homeConn: BackendConnection = {
            id: 'home',
            kind: 'remote',
            name: 'Home server',
            url: 'https://home.example',
            backendId: 'backend_home',
            user: { id: 'user_home', name: 'Home' },
            ca: null,
            status: 'connected',
        };
        const cloudConn: BackendConnection = {
            id: 'cloud',
            kind: 'remote',
            name: 'Clowdy Cloud',
            url: 'https://cloud.clowdy.app',
            backendId: 'backend_cloud',
            user: { id: 'user_max', name: 'Max' },
            ca: null,
            status: 'connected',
        };
        const cloudBox: BackendMachineView = {
            id: 'machine_cloud',
            name: 'Mac Mini',
            ownerUserId: 'user_max',
            platform: 'darwin',
            arch: 'arm64',
            capabilities: null,
            online: true,
            lastSeenAt: Date.now(),
            workspace: { access: 'owner' },
        };
        const sshOnCloud: BackendMachineView = {
            id: 'machine_ssh_cloud',
            name: 'Docker 1',
            ownerUserId: 'user_max',
            platform: 'linux',
            arch: 'x64',
            capabilities: null,
            online: true,
            lastSeenAt: Date.now(),
            workspace: { access: 'owner' },
        };
        const sshOnHome: BackendMachineView = {
            id: 'machine_ssh_home',
            name: 'Docker 1',
            ownerUserId: 'user_home',
            platform: 'linux',
            arch: 'x64',
            capabilities: null,
            online: true,
            lastSeenAt: Date.now(),
            workspace: { access: 'owner' },
        };
        const sshOnlyHome: BackendMachineView = {
            id: 'machine_ssh_only',
            name: 'Homelab SSH',
            ownerUserId: 'user_home',
            platform: 'linux',
            arch: 'x64',
            capabilities: null,
            online: true,
            lastSeenAt: Date.now(),
            workspace: { access: 'owner' },
        };
        const ownMachine: BackendMachineView = {
            id: 'm_me',
            name: 'kachurun-macbook-pro',
            ownerUserId: 'user_home',
            platform: 'darwin',
            arch: 'arm64',
            capabilities: null,
            online: true,
            lastSeenAt: Date.now(),
            workspace: { access: 'owner' },
        };
        const bridge: BackendsBridge = {
            ...fixtureBackends(),
            list: async () => [cloudConn, homeConn],
            request: (async ({ connectionId, method, path }) => {
                if (method === 'GET' && path === '/v1/machines') {
                    return {
                        ok: true,
                        status: 200,
                        body: connectionId === 'cloud' ? [cloudBox, sshOnCloud] : [ownMachine, sshOnHome, sshOnlyHome],
                    };
                }
                if (method === 'GET' && path === '/v1/teams') {
                    return { ok: true, status: 200, body: [] };
                }
                return { ok: false, status: 404, error: { code: 'not_found', message: 'Not found' } };
            }) as BackendsBridge['request'],
        };

        const backends = new Backends();
        const root = new RootStore(localTransport, { backends });
        await backends.start(bridge).loaded;
        await backends.refreshDirectory(backends.connectionOf('home')!);
        await backends.refreshDirectory(backends.connectionOf('cloud')!);
        runInAction(() => {
            backends.worker = {
                memberships: [{ backendId: 'backend_home', url: homeConn.url, machineId: 'm_me', pinnedCa: false }],
                links: [],
            };
        });
        await root.load();

        const choices = root.spaceMachineChoices(FIXTURE_PROJECT_ID);
        expect(choices.map(c => c.name)).toEqual(['This Mac', 'Mac Mini', 'Docker 1', 'Docker 1', 'Homelab SSH']);
        expect(choices.map(c => c.machineId)).toEqual(
            expect.arrayContaining(['machine_ssh_cloud', 'machine_ssh_home'])
        );

        const host = document.createElement('div');
        document.body.append(host);
        const uiRoot = createRoot(host);
        const onPick = vi.fn();
        act(() => {
            uiRoot.render(
                <DraftMachineSelect
                    choices={choices}
                    selectedDaemonId="local"
                    disableRemoteReason="Sync this Space with Clowdy Cloud in Space settings so remote devices can track tasks"
                    onPick={onPick}
                />
            );
        });

        const trigger = host.querySelector('[aria-label="Machine: This Mac"]') as HTMLButtonElement;
        act(() => trigger.click());
        expect(document.body.textContent).toContain('Mac Mini');
        expect(document.body.textContent).toContain('Docker 1');
        expect(document.body.textContent).toContain('Homelab SSH');
        expect(document.body.textContent).toContain(
            'Sync this Space with Clowdy Cloud in Space settings so remote devices can track tasks'
        );

        const macMiniItem = [...document.body.querySelectorAll('[role="menuitemradio"]')].find(el =>
            el.textContent?.includes('Mac Mini')
        );
        expect(macMiniItem?.getAttribute('aria-disabled')).toBe('true');

        act(() => uiRoot.unmount());
        host.remove();
        root.dispose();
    });

    it('keeps initially offline remote Space machines out of the desktop sidebar', async () => {
        const localTransport = new FixtureTransport();
        const ownConn = {
            id: 'cloud',
            kind: 'remote' as const,
            name: 'Clowdy Cloud',
            url: 'https://cloud.clowdy.app',
            status: 'connected' as const,
            backendId: 'backend_cloud',
            ca: null,
            user: { id: 'usr_1', email: 'ada@clowdy.app', name: 'Ada' },
            error: null,
        };
        const offlineMachine: BackendMachineView = {
            id: 'mach_offline',
            name: 'MacBook',
            ownerUserId: 'usr_1',
            platform: 'darwin',
            arch: 'arm64',
            capabilities: null,
            online: false,
            lastSeenAt: Date.now() - 3600_000,
            controllerRequired: false,
            workspace: { access: 'owner' },
        };
        const bridge: BackendsBridge = {
            ...fixtureBackends(),
            list: async () => [ownConn],
            request: (async ({ path }) => {
                if (path === '/v1/machines') return { ok: true, status: 200, body: [offlineMachine] };
                if (path === '/v1/teams') return { ok: true, status: 200, body: [] };
                return { ok: false, status: 404, error: { code: 'not_found', message: 'Not found' } };
            }) as BackendsBridge['request'],
        };

        const backends = new Backends();
        const root = new RootStore(localTransport, { backends });
        await backends.start(bridge).loaded;
        await backends.refreshDirectory(backends.connectionOf('cloud')!);
        runInAction(() => {
            backends.worker = {
                memberships: [{ backendId: 'backend_cloud', url: ownConn.url, machineId: 'mach_me', pinnedCa: false }],
                links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_cloud', spaceId: 'spc_shared' }],
            };
        });
        await root.load();
        root.selectProject(FIXTURE_PROJECT_ID, { instant: true });

        const spaceProject = root.projectState(FIXTURE_PROJECT_ID)!;
        const ui = root.ui.forProject(FIXTURE_PROJECT_ID);
        const bindings = root.projectBindings(FIXTURE_PROJECT_ID);
        const machineChoices = root.spaceMachineChoices(FIXTURE_PROJECT_ID);

        const host = document.createElement('div');
        document.body.append(host);
        const uiRoot = createRoot(host);
        await act(async () =>
            uiRoot.render(
                <RootStoreProvider value={root}>
                    <ProjectUiProvider value={ui}>
                        <ProjectProvider value={spaceProject}>
                            <PlaceTransportProvider value={localTransport}>
                                <AgentList
                                    selection={{ chat: undefined, run: undefined, draft: false }}
                                    isCovered={false}
                                    bindings={bindings}
                                    machineChoices={machineChoices}
                                />
                            </PlaceTransportProvider>
                        </ProjectProvider>
                    </ProjectUiProvider>
                </RootStoreProvider>
            )
        );

        expect(machineChoices).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ daemonId: 'enrolled:cloud:mach_offline', online: false }),
            ])
        );
        expect(host.querySelector('[data-device-section="enrolled:cloud:mach_offline"]')).toBeNull();

        act(() => uiRoot.unmount());
        host.remove();
        root.dispose();
    });

    it('includes newly paired online owner machines in spaceMachineChoices without per-Space grants or bindings', async () => {
        const localTransport = new FixtureTransport();
        const cloudConn = {
            id: 'cloud',
            kind: 'remote' as const,
            name: 'Clowdy Cloud',
            url: 'https://cloud.clowdy.app',
            status: 'connected' as const,
            backendId: 'backend_cloud',
            ca: null,
            user: { id: 'usr_1', email: 'ada@clowdy.app', name: 'Ada' },
            error: null,
        };
        const docker2: BackendMachineView = {
            id: 'mach_docker_2',
            name: 'Docker 2',
            ownerUserId: 'usr_1',
            platform: 'linux',
            arch: 'x64',
            capabilities: null,
            online: true,
            lastSeenAt: Date.now(),
            workspace: { access: 'owner' },
        };
        const bridge: BackendsBridge = {
            ...fixtureBackends(),
            list: async () => [cloudConn],
            request: (async ({ path }) => {
                if (path === '/v1/machines') return { ok: true, status: 200, body: [docker2] };
                if (path === '/v1/teams') return { ok: true, status: 200, body: [] };
                return { ok: false, status: 404, error: { code: 'not_found', message: 'Not found' } };
            }) as BackendsBridge['request'],
        };

        const backends = new Backends();
        const root = new RootStore(localTransport, { backends });
        await backends.start(bridge).loaded;
        await backends.refreshDirectory(backends.connectionOf('cloud')!);
        runInAction(() => {
            backends.worker = {
                memberships: [
                    { backendId: 'backend_cloud', url: cloudConn.url, machineId: 'mach_me', pinnedCa: false },
                ],
                links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_cloud', spaceId: 'spc_shared' }],
            };
        });
        await root.load();

        expect(root.spaceMachineChoices(FIXTURE_PROJECT_ID)).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ daemonId: 'local', isLocal: true }),
                expect.objectContaining({
                    daemonId: 'enrolled:cloud:mach_docker_2',
                    name: 'Docker 2',
                    online: true,
                    linked: false,
                }),
            ])
        );
        root.dispose();
    });

    it('closes a new draft using the enrolled device’s project ID even when the Space has a different local ID', async () => {
        const { root, backends, bridge } = createMultiMachineSetup();
        const daemonId = 'enrolled:team:machine_build';
        const remove = remoteTransport.deleteAnnotationDraft.bind(remoteTransport);
        vi.spyOn(remoteTransport, 'deleteAnnotationDraft').mockImplementation(async (projectId, draftId) => {
            const target = `${ROUTES.projectAnnotationDrafts(projectId)}?draftId=${encodeURIComponent(draftId)}`;
            if (!classifyBackendWorkspaceRoute('DELETE', target, 'http')) {
                throw new TransportError('Unsupported remote workspace route', 403);
            }
            await remove(projectId, draftId);
        });

        try {
            await backends.start(bridge).loaded;
            await backends.refreshDirectory(backends.connectionOf('team')!);
            runInAction(() => {
                backends.worker = {
                    memberships: [],
                    links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
                };
            });
            await root.load();
            root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
            await vi.waitFor(() =>
                expect(root.projectBindings(FIXTURE_PROJECT_ID).some(b => b.daemonId === daemonId)).toBe(true)
            );
            await root
                .projectBindings(FIXTURE_PROJECT_ID)
                .find(b => b.daemonId === daemonId)
                ?.state?.load();

            const ui = root.ui.forProject(FIXTURE_PROJECT_ID);
            act(() => {
                ui.openDraft([], null, null, null, daemonId);
            });
            const id = ui.draftId!;
            await act(async () =>
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <Screen />
                    </RootStoreProvider>
                )
            );
            const close = container.querySelector(
                `[data-key="@draft:${id}"] button[aria-label="${m.desktop_conversation_close_draft()}"]`
            );
            await press(close);

            expect(ui.newChatDrafts.get(id)).toBeUndefined();
            expect(await remoteTransport.getAnnotationDraft('prj_remote', `@new-chat:prj_remote:${id}`)).toEqual({
                state: 'discarded',
            });
        } finally {
            root.dispose();
        }
    });

    it('retries the first message on the draft device even after another device is remembered for its chat', async () => {
        const { root, backends, bridge } = createMultiMachineSetup();
        const daemonId = 'enrolled:team:machine_build';
        const nativeCommand = remoteTransport.command.bind(remoteTransport);
        let loseFirstReply = true;
        const remoteCommand = vi.spyOn(remoteTransport, 'command').mockImplementation(async input => {
            const result = await nativeCommand(input);
            if (input.type === 'chat.send' && loseFirstReply) {
                loseFirstReply = false;
                throw new Error('Connection lost after accepting the send');
            }
            return result;
        });
        const localCommand = vi.spyOn(localTransport, 'command');
        try {
            await backends.start(bridge).loaded;
            await backends.refreshDirectory(backends.connectionOf('team')!);
            runInAction(() => {
                backends.worker = {
                    memberships: [],
                    links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
                };
            });
            await root.load();
            root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
            await vi.waitFor(() =>
                expect(root.projectBindings(FIXTURE_PROJECT_ID).some(binding => binding.daemonId === daemonId)).toBe(
                    true
                )
            );
            await root
                .projectBindings(FIXTURE_PROJECT_ID)
                .find(binding => binding.daemonId === daemonId)
                ?.state?.load();
            const ui = root.ui.forProject(FIXTURE_PROJECT_ID);
            ui.openDraft([], null, null, null, daemonId);
            const id = ui.draftId!;
            ui.newChatDrafts.updateDoc(id, plainTextToDoc('Retry on the build box'));
            const render = () =>
                act(async () => {
                    reactRoot.render(
                        <RootStoreProvider value={root}>
                            <Screen />
                        </RootStoreProvider>
                    );
                });
            await render();
            await press(container.querySelector(`button[aria-label="${m.desktop_conversation_send()}"]`));
            const operation = ui.newChatDrafts.get(id)?.operation;
            expect(operation).toMatchObject({ type: 'chat.send', text: 'Retry on the build box' });
            if (operation?.type !== 'chat.send') throw new Error('Expected a pending send');
            root.rememberChatDaemon(operation.chatId, root.daemons.primaryId);
            await render();
            await press(container.querySelector(`button[aria-label="${m.desktop_try_again()}"]`));
            await vi.waitFor(() => expect(ui.newChatDrafts.get(id)).toBeUndefined());
            expect(
                remoteCommand.mock.calls.map(([input]) => input).filter(input => input.type === 'chat.send')
            ).toEqual([operation, operation]);
            expect(localCommand.mock.calls.map(([input]) => input.type)).not.toContain('chat.send');
        } finally {
            root.dispose();
        }
    });

    it('keeps local sidebar and DraftChat visible when targeting a loading remote device on a synced Space', async () => {
        const { root, backends, bridge, remoteWrapped } = createMultiMachineSetup();
        let releaseRemoteProject!: () => void;
        const remoteProjectGate = new Promise<void>(resolve => {
            releaseRemoteProject = resolve;
        });
        const baseRemoteSnap = await remoteWrapped.getProjectSnapshot('prj_remote');
        vi.spyOn(remoteWrapped, 'getProjectSnapshot').mockImplementation(async () => {
            await remoteProjectGate;
            return baseRemoteSnap;
        });

        await backends.start(bridge).loaded;
        await backends.refreshDirectory(backends.connectionOf('team')!);
        runInAction(() => {
            backends.worker = {
                memberships: [],
                links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
            };
        });
        await root.load();
        root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
        await vi.waitFor(() => expect(root.enrolled.has('enrolled:team:machine_build')).toBe(true));

        const ui = root.ui.forProject(FIXTURE_PROJECT_ID);
        act(() => {
            ui.openDraft([], null, null, null, 'enrolled:team:machine_build');
        });

        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <DeviceStatusToast />
                    <Screen />
                </RootStoreProvider>
            );
            await new Promise(resolve => setTimeout(resolve, 25));
        });

        await deviceStatusBecomes(m.desktop_syncing_name({ name: 'Build box' }));
        expect(
            container.querySelector(`[contenteditable="true"][aria-label="${m.desktop_conversation_message()}"]`)
        ).not.toBeNull();

        await act(async () => {
            root.applyRemoteDevicesPaused(true);
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <DeviceStatusToast />
                    <Screen />
                </RootStoreProvider>
            );
        });
        await deviceStatusBecomes(undefined);
        expect(container.querySelector('[data-device-section="enrolled:team:machine_build"]')).toBeNull();
        expect(root.selectedProjectId).toBe(FIXTURE_PROJECT_ID);
        expect(root.spaceMachineChoices(FIXTURE_PROJECT_ID).map(choice => choice.daemonId)).toEqual(['local']);
        await expect(root.openEnrolledDaemon({ connectionId: 'team', machineId: 'machine_build' })).rejects.toThrow(
            m.desktop_connections_remote_devices_paused()
        );
        await act(async () => {
            ui.openDraft([], null, null, null, 'enrolled:team:machine_build');
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <Screen />
                </RootStoreProvider>
            );
        });
        expect(container.textContent).toContain(m.desktop_connections_remote_devices_paused());
        expect(container.textContent).toContain(m.desktop_settings_command_open_settings());

        releaseRemoteProject();
        root.dispose();
    });

    it.each(['revoked while open', 'absent when reopening'] as const)(
        'hides drafts from a removed device and clears its selection: %s',
        async scenario => {
            const { root, backends, bridge } = createMultiMachineSetup();
            const daemonId = 'enrolled:team:machine_build';
            const remoteDoc = plainTextToDoc('Draft on the removed device');
            const ObservedScreen = observer(Screen);
            try {
                await backends.start(bridge).loaded;
                await backends.refreshDirectory(backends.connectionOf('team')!);
                const directory = backends.directories.get('team')!;
                const removeFromDirectory = () => backends.directories.set('team', { ...directory, machines: [] });
                runInAction(() => {
                    backends.worker = {
                        memberships: [],
                        links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
                    };
                    if (scenario === 'absent when reopening') removeFromDirectory();
                });
                await root.load();
                root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
                if (scenario === 'revoked while open') {
                    await vi.waitFor(() => expect(root.enrolled.has(daemonId)).toBe(true));
                    await root
                        .projectBindings(FIXTURE_PROJECT_ID)
                        .find(b => b.daemonId === daemonId)
                        ?.state?.load();
                } else {
                    expect(root.daemons.entryOf(daemonId)).toBeUndefined();
                }

                const ui = root.projectUi(FIXTURE_PROJECT_ID);
                ui.openNewDraftWithDoc(plainTextToDoc('Local draft'));
                const localDraftId = ui.draftId!;
                ui.openNewDraftWithDoc(remoteDoc, null, null, daemonId);
                const removedDraftId = ui.draftId!;
                const row = (draftId: string) => container.querySelector(`[data-key="@draft:${draftId}"]`);
                await act(async () =>
                    reactRoot.render(
                        <RootStoreProvider value={root}>
                            <ObservedScreen />
                        </RootStoreProvider>
                    )
                );

                if (scenario === 'revoked while open') {
                    await act(async () => root.applyWorkspaceStatus({ daemonId, status: 'revoked' }));
                    await act(async () =>
                        runInAction(() =>
                            backends.directories.set('team', { ...directory, machines: [], machinesError: 'Offline' })
                        )
                    );
                    expect(row(removedDraftId)).not.toBeNull();
                    expect(ui.draftId).toBe(removedDraftId);
                    await act(async () => runInAction(removeFromDirectory));
                }

                expect(row(removedDraftId)).toBeNull();
                expect(row(localDraftId)).not.toBeNull();
                expect(ui.draftId).toBeNull();
                expect(ui.newChatDrafts.get(removedDraftId)).toMatchObject({ daemonId, doc: remoteDoc });
                expect(container.textContent).not.toContain('Cannot reach the daemon');
                const entries = root.activity.spaces.flatMap(space => space.entries);
                expect(entries.some(entry => entry.newDraftId === removedDraftId)).toBe(false);
                expect(entries.some(entry => entry.newDraftId === localDraftId)).toBe(true);
            } finally {
                root.dispose();
            }
        }
    );

    it.each([false, true])('retries the same device after a setup failure on desktop: %s', async desktop => {
        const { backends, bridge, remoteWrapped } = createMultiMachineSetup();
        let rejectEnsure!: (error: Error) => void;
        let attempts = 0;
        let provisioned = false;
        let relayReachable = !desktop;
        const baseSnapshot = await remoteWrapped.getRootSnapshot();
        const remotePath = '/home/build/frontend-checkout';
        const listDirectories = vi.fn(async () => ({
            home: '/home/build',
            path: remotePath,
            parent: '/home/build',
            entries: [],
        }));
        const attach = vi.fn(async (_input: WorkerSpaceFolderAttachRequest) => {
            baseSnapshot.projects[0]!.folders[0]!.path = '/home/build/car-rental';
            baseSnapshot.projects[0]!.folders.push({ id: 'fld_attached', path: remotePath });
            provisioned = true;
            return { projectId: 'prj_remote' };
        });
        const remoteTransportForTest = overrideTransport(remoteWrapped, {
            getRootSnapshot: async () =>
                provisioned ? baseSnapshot : { home: '/home/build', projects: [], spaceLinks: [], cursor: 1 },
            getProjectSnapshot: async projectId => ({
                ...(await remoteWrapped.getProjectSnapshot(projectId)),
                project: baseSnapshot.projects[0]!,
            }),
            placeSpaceFolders: async () => {
                if (!relayReachable) throw new TransportError('The workspace is currently unavailable', 503);
                return {
                    projectId: 'prj_remote',
                    folders: [{ folderId: 'bf_1', ...(provisioned && { path: remotePath }) }],
                };
            },
            attachSpaceFolders: attach,
            listDirectories,
        });
        const localPicker = vi.fn(async () => ['/unexpected/local/path']);
        if (desktop) {
            vi.stubGlobal('desktop', { platform: 'darwin', chooseDirectories: localPicker });
            const bounds = new DOMRect(0, 0, 520, 400);
            vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(bounds);
            vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([bounds] as unknown as DOMRectList);
            const create = Modal.create.bind(Modal);
            vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
        }
        const root = new RootStore(localTransport, {
            backends,
            ensureWorkspace: async ({ connectionId, machineId }): Promise<BackendWorkspaceBinding> => ({
                daemonId: `enrolled:${connectionId}:${machineId}`,
                url: 'http://127.0.0.1:49999',
                token: 'tok',
                status: 'connected',
            }),
            createEnrolledTransport: () => remoteTransportForTest,
        });
        const baseRequest = bridge.request;
        bridge.request = (async args => {
            if (args.method === 'POST' && args.path === '/v1/machines/machine_build/spaces/space_site/ensure') {
                attempts++;
                if (attempts === 1) {
                    return await new Promise((_, reject) => {
                        rejectEnsure = reject;
                    });
                }
                provisioned = true;
                if (desktop) {
                    return {
                        ok: true,
                        status: 200,
                        body: {
                            projectId: 'prj_remote',
                            folders: [{ id: 'fld_attached', backendFolderId: 'bf_1', name: 'car-rental' }],
                        },
                    };
                }
            }
            return baseRequest(args);
        }) as BackendsBridge['request'];

        const ObservedScreen = observer(Screen);
        try {
            await backends.start(bridge).loaded;
            await backends.refreshDirectory(backends.connectionOf('team')!);
            runInAction(() => {
                backends.worker = {
                    memberships: [],
                    links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
                };
            });
            await root.load();
            root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
            await vi.waitFor(() => expect(root.enrolled.get('enrolled:team:machine_build')?.phase).toBe('ready'));
            const draft = root.ui.forProject(FIXTURE_PROJECT_ID);
            draft.openDraft([]);
            const originalDraft = draft.draftId;
            await act(async () => {
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <ObservedScreen />
                    </RootStoreProvider>
                );
            });

            const machineTrigger = container.querySelector('[aria-label="Machine: This Mac"]') as HTMLButtonElement;
            expect(machineTrigger).not.toBeNull();
            await press(machineTrigger);
            const dockerRow = [...document.querySelectorAll('[role="menuitemradio"]')].find(el =>
                el.textContent?.includes('Build box')
            ) as HTMLElement;
            expect(dockerRow.getAttribute('aria-disabled')).toBeNull();
            await press(dockerRow);
            await vi.waitFor(() => expect(attempts).toBe(1));

            const connectingTrigger = container.querySelector(
                `[aria-label="${m.desktop_connecting_name({ name: 'Build box' })}"]`
            ) as HTMLButtonElement;
            expect(connectingTrigger).not.toBeNull();
            expect(connectingTrigger.textContent).toBe('Build box');
            expect(connectingTrigger.querySelector('[role="status"]')).not.toBeNull();
            expect(connectingTrigger.textContent).not.toContain('This Mac');

            await act(async () => {
                rejectEnsure(
                    new Error(
                        'SSH could not verify the Git server on this machine. Verify its host key for the account running Clowdy and try again.'
                    )
                );
            });

            expect(container.textContent).toContain(
                m.desktop_conversation_couldn_t_prepare_folder_on_machine({
                    folder: 'car-rental',
                    name: 'Build box',
                })
            );
            expect(container.textContent).toContain('SSH could not verify the Git server on this machine');
            if (desktop) {
                await press(buttonNamed(container, m.desktop_settings_edit_space_folders_action()));
                const editor = Modal.opened.at(-1)!.windowEl!;
                const row = () => editor.querySelector('[data-space-folder-id="bf_1"]');
                const choosePath = m.desktop_settings_project_locate_folder({ name: 'car-rental' });
                await vi.waitFor(() =>
                    expect(editor.querySelector('[role="alert"]')?.textContent).toBe(
                        m.desktop_space_folders_relay_unavailable({ device: 'Build box' })
                    )
                );
                expect({ row: row(), reads: listDirectories.mock.calls.length }).toEqual({ row: null, reads: 0 });
                relayReachable = true;
                await press(buttonNamed(editor, m.common_retry()));
                await vi.waitFor(() => expect(row()?.textContent).toContain('SSH could not verify the Git server'));
                expect(editor.textContent).toContain('Build box');
                const locate = buttonNamed(row()!, choosePath)!;
                await vi.waitFor(() => expect(locate.disabled).toBe(false));
                await press(locate);
                await vi.waitFor(() => expect(Modal.opened.at(-1)?.windowEl?.textContent).toContain(remotePath));
                const browser = Modal.opened.at(-1)!.windowEl!;
                await press(buttonNamed(browser, 'Choose this folder'));
                await vi.waitFor(() =>
                    expect(
                        root
                            .spaceFolderDeviceProject(
                                { backendId: 'backend_team', spaceId: 'space_site' },
                                'enrolled:team:machine_build'
                            )
                            ?.folders.at(-1)?.path
                    ).toBe(remotePath)
                );
                expect({
                    folders: attach.mock.calls.map(([input]) => input.folders),
                    localPicker: localPicker.mock.calls,
                    browsing: listDirectories.mock.calls.length > 0,
                }).toEqual({
                    folders: [
                        [
                            {
                                id: 'bf_1',
                                name: 'car-rental',
                                git: { url: 'git@github.com:acme/car-rental.git' },
                                path: remotePath,
                                create: true,
                            },
                        ],
                    ],
                    localPicker: [],
                    browsing: true,
                });
                await press(buttonNamed(editor, m.common_retry()));
            } else {
                await press(buttonNamed(container, m.desktop_retry()));
                await vi.waitFor(() => expect(attempts).toBe(2));
            }
            await vi.waitFor(() =>
                expect({ id: draft.draftId, device: draft.draftDaemonId, folder: draft.draftFolderId }).toEqual({
                    id: originalDraft,
                    device: 'enrolled:team:machine_build',
                    folder: desktop ? 'fld_attached' : null,
                })
            );
        } finally {
            for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
            if (desktop) vi.unstubAllGlobals();
            root.dispose();
        }
    });

    it('keeps machine selector enabled with files, transfers them on device switch, and drops failed ones', async () => {
        const { root, backends, bridge, remoteWrapped } = createMultiMachineSetup();
        const remoteUpload = vi.spyOn(remoteWrapped, 'uploadAttachment').mockImplementation(async (_prj, file) => {
            if (file.name === 'drop.png') throw new Error('Too big for remote');
            return { id: 'att_remote_kept', name: file.name, mediaType: file.type, size: file.size };
        });
        const localDelete = vi.spyOn(localTransport, 'deleteAttachment').mockResolvedValue(undefined);
        const ObservedScreen = observer(Screen);

        try {
            await backends.start(bridge).loaded;
            await backends.refreshDirectory(backends.connectionOf('team')!);
            runInAction(() => {
                backends.worker = {
                    memberships: [],
                    links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
                };
            });
            await root.load();
            root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
            const ui = root.ui.forProject(FIXTURE_PROJECT_ID);
            ui.openDraft([]);
            const draftKey = `${newChatDraftKey(FIXTURE_PROJECT_ID)}:${ui.draftId!}`;
            const keptFile = new File(['hello'], 'kept.txt', { type: 'text/plain' });
            const droppedFile = new File(['img'], 'drop.png', { type: 'image/png' });
            setFiles(draftKey, [
                {
                    key: 'f_kept',
                    name: 'kept.txt',
                    mediaType: 'text/plain',
                    size: 5,
                    status: 'ready',
                    source: keptFile,
                    attachment: { id: 'att_local_1', name: 'kept.txt', mediaType: 'text/plain', size: 5 },
                },
                {
                    key: 'f_drop',
                    name: 'drop.png',
                    mediaType: 'image/png',
                    size: 3,
                    status: 'ready',
                    source: droppedFile,
                    attachment: { id: 'att_local_2', name: 'drop.png', mediaType: 'image/png', size: 3 },
                },
            ]);
            ui.newChatDrafts.updateFiles(ui.draftId!, [
                {
                    key: 'f_kept',
                    name: 'kept.txt',
                    mediaType: 'text/plain',
                    size: 5,
                    status: 'ready',
                    attachment: { id: 'att_local_1', name: 'kept.txt', mediaType: 'text/plain', size: 5 },
                },
                {
                    key: 'f_drop',
                    name: 'drop.png',
                    mediaType: 'image/png',
                    size: 3,
                    status: 'ready',
                    attachment: { id: 'att_local_2', name: 'drop.png', mediaType: 'image/png', size: 3 },
                },
            ]);

            await act(async () => {
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <ObservedScreen />
                    </RootStoreProvider>
                );
            });

            const machineTrigger = container.querySelector('[aria-label="Machine: This Mac"]') as HTMLButtonElement;
            expect(machineTrigger.disabled).toBe(false);
            await press(machineTrigger);
            const dockerRow = [...document.querySelectorAll('[role="menuitemradio"]')].find(el =>
                el.textContent?.includes('Build box')
            ) as HTMLElement;
            await press(dockerRow);

            await vi.waitFor(() => expect(ui.draftDaemonId).toBe('enrolled:team:machine_build'));
            await vi.waitFor(() => expect(remoteUpload).toHaveBeenCalledTimes(2));
            await vi.waitFor(() => {
                const transferred = ui.newChatDrafts.get(ui.draftId!)?.files ?? [];
                expect(transferred.map(f => f.name)).toEqual(['kept.txt']);
                expect(transferred[0]?.attachment?.id).toBe('att_remote_kept');
            });
            expect(localDelete).toHaveBeenCalledWith(FIXTURE_PROJECT_ID, 'att_local_1');
            expect(localDelete).toHaveBeenCalledWith(FIXTURE_PROJECT_ID, 'att_local_2');
        } finally {
            root.dispose();
        }
    });

    it('keeps an existing non-git folder across devices and lists the selected device folders', async () => {
        const localData = createFixtureData();
        localData.projects
            .find(project => project.id === FIXTURE_PROJECT_ID)!
            .folders.push({ id: 'local_notes', path: '/Users/dev/notes' });
        localTransport = new FixtureTransport({ data: localData });
        const { root, backends, bridge } = createMultiMachineSetup();
        await backends.start(bridge).loaded;
        await backends.refreshDirectory(backends.connectionOf('team')!);
        runInAction(() => {
            backends.worker = {
                memberships: [],
                links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
            };
        });
        await root.load();
        root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
        const daemonId = 'enrolled:team:machine_build';
        await vi.waitFor(() =>
            expect(root.projectBindings(FIXTURE_PROJECT_ID).find(b => b.daemonId === daemonId)?.state).toBeDefined()
        );
        const binding = root.projectBindings(FIXTURE_PROJECT_ID).find(b => b.daemonId === daemonId)!;
        await binding.state!.load();
        await root.command({
            type: 'project.update',
            projectId: 'prj_remote',
            folders: [{ id: 'fld_remote' }, { path: '/home/build/notes' }, { path: '/home/build/device-only' }],
        });
        const remoteNotes = binding.state!.project.folders.find(folder => folder.path.endsWith('/notes'))!;
        const ui = root.projectUi(FIXTURE_PROJECT_ID);
        act(() => ui.openDraft([], 'local_notes'));
        const ObservedScreen = observer(Screen);
        try {
            await act(async () =>
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <ObservedScreen />
                    </RootStoreProvider>
                )
            );
            await press(container.querySelector('[aria-label="Machine: This Mac"]')!);
            await press(document.querySelector(`[role="menuitemradio"][data-key="${daemonId}"]`)!);
            await vi.waitFor(() =>
                expect({ device: ui.draftDaemonId, folder: ui.draftFolderId }).toEqual({
                    device: daemonId,
                    folder: remoteNotes.id,
                })
            );
            expect(ensureCalls).toEqual([]);
            expect(container.querySelector('[aria-label="Folder: notes"]'), 'folder chip').not.toBeNull();
            await press(container.querySelector('[aria-label="Folder: notes"]')!);
            expect(
                document
                    .querySelector('[role="menuitemradio"][data-key="' + remoteNotes.id + '"]')
                    ?.getAttribute('aria-disabled')
            ).not.toBe('true');
            expect(document.body.textContent).toContain('device-only');
            await press(container.querySelector('[aria-label="Folder: notes"]')!);
            expect(container.querySelector('[aria-label="Machine: Build box"]'), 'device chip').not.toBeNull();
            await press(container.querySelector('[aria-label="Machine: Build box"]')!);
            expect(
                [...document.querySelectorAll('[role="menuitemradio"]')].map(item => item.getAttribute('data-key')),
                'local choice'
            ).toContain('local');
            await press(document.querySelector('[role="menuitemradio"][data-key="local"]')!);
            await vi.waitFor(() =>
                expect({ device: ui.draftDaemonId, folder: ui.draftFolderId }).toEqual({
                    device: root.daemons.primaryId,
                    folder: 'local_notes',
                })
            );
        } finally {
            root.dispose();
        }
    });

    it('settles transferred draft files after navigating away and preserves restored attachments across rapid device switches', async () => {
        const { root, backends, bridge, remoteWrapped } = createMultiMachineSetup();
        let resolveFetch!: (blob: Blob) => void;
        let transferFetchCount = 0;
        vi.spyOn(localTransport as import('../../daemon/transport').Transport, 'getAttachment').mockImplementation(
            (_pid, _id, signal) => {
                if (signal) return Promise.resolve(new Blob(['data'], { type: 'text/plain' }));
                transferFetchCount++;
                return new Promise(resolve => {
                    resolveFetch = resolve;
                });
            }
        );
        const deleteLocal = vi.spyOn(localTransport, 'deleteAttachment').mockResolvedValue(undefined);
        const uploadLocal = vi.spyOn(localTransport, 'uploadAttachment').mockResolvedValue({
            id: 'att_local_back',
            name: 'restored.txt',
            mediaType: 'text/plain',
            size: 4,
        });
        const uploadRemote = vi.spyOn(remoteWrapped, 'uploadAttachment').mockResolvedValue({
            id: 'att_remote_unused',
            name: 'restored.txt',
            mediaType: 'text/plain',
            size: 4,
        });
        const ObservedScreen = observer(Screen);

        try {
            await backends.start(bridge).loaded;
            await backends.refreshDirectory(backends.connectionOf('team')!);
            runInAction(() => {
                backends.worker = {
                    memberships: [],
                    links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
                };
            });
            await root.load();
            root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
            await vi.waitFor(() =>
                expect(
                    root.projectBindings(FIXTURE_PROJECT_ID).some(b => b.daemonId === 'enrolled:team:machine_build')
                ).toBe(true)
            );
            const ui = root.ui.forProject(FIXTURE_PROJECT_ID);
            ui.openDraft([]);
            const draftId = ui.draftId!;
            const draftKey = `${newChatDraftKey(FIXTURE_PROJECT_ID)}:${draftId}`;
            const restoredAttachment = {
                id: 'att_restored',
                name: 'restored.txt',
                mediaType: 'text/plain',
                size: 4,
            };
            setFiles(draftKey, [
                {
                    key: 'f_restored',
                    name: 'restored.txt',
                    mediaType: 'text/plain',
                    size: 4,
                    status: 'ready',
                    attachment: restoredAttachment,
                },
            ]);
            ui.newChatDrafts.updateFiles(draftId, [
                {
                    key: 'f_restored',
                    name: 'restored.txt',
                    mediaType: 'text/plain',
                    size: 4,
                    status: 'ready',
                    attachment: restoredAttachment,
                },
            ]);

            await act(async () => {
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <ObservedScreen />
                    </RootStoreProvider>
                );
            });

            // Switch Local -> Build box (starts fetching restored attachment from Local)
            await press(container.querySelector('[aria-label="Machine: This Mac"]') as HTMLButtonElement);
            await press(
                [...document.querySelectorAll('[role="menuitemradio"]')].find(el =>
                    el.textContent?.includes('Build box')
                ) as HTMLElement
            );
            await vi.waitFor(() => expect(ui.draftDaemonId).toBe('enrolled:team:machine_build'));
            expect(transferFetchCount).toBe(1);

            // Immediately switch Build box -> Local before fetch resolves, then navigate away to a chat
            await press(container.querySelector('[aria-label="Machine: Build box"]') as HTMLButtonElement);
            await press(
                [...document.querySelectorAll('[role="menuitemradio"]')].find(el =>
                    el.textContent?.includes('This Mac')
                ) as HTMLElement
            );
            await vi.waitFor(() => expect(ui.draftDaemonId).toBe(root.daemons.primaryId));
            await act(async () => {
                ui.openChat('cht_remote_1');
            });

            // Now resolve the original fetch: only the winning draft target (Local) uploads and settles the draft
            await act(async () => {
                resolveFetch(new Blob(['data'], { type: 'text/plain' }));
            });

            await vi.waitFor(() => {
                const settled = ui.newChatDrafts.get(draftId)?.files ?? [];
                expect(settled).toHaveLength(1);
                expect(settled[0]?.attachment?.id).toBe('att_local_back');
            });
            expect(uploadRemote).not.toHaveBeenCalled();
            expect(uploadLocal).toHaveBeenCalledTimes(1);
            expect(deleteLocal).toHaveBeenCalledWith(FIXTURE_PROJECT_ID, 'att_restored');
        } finally {
            root.dispose();
        }
    });

    it('keeps machine select unlocked while ensuring and ignores stale failure after switching back', async () => {
        const { backends, bridge, remoteWrapped } = createMultiMachineSetup();
        let rejectEnsure!: (error: Error) => void;
        const baseSnapshot = await remoteWrapped.getRootSnapshot();
        const remoteTransportForTest = overrideTransport(remoteWrapped, {
            getRootSnapshot: async () => ({ ...baseSnapshot, projects: [], spaceLinks: [] }),
        });
        const root = new RootStore(localTransport, {
            backends,
            ensureWorkspace: async ({ connectionId, machineId }): Promise<BackendWorkspaceBinding> => ({
                daemonId: `enrolled:${connectionId}:${machineId}`,
                url: 'http://127.0.0.1:49999',
                token: 'tok',
                status: 'connected',
            }),
            createEnrolledTransport: () => remoteTransportForTest,
        });
        const baseRequest = bridge.request;
        bridge.request = (async args => {
            if (args.method === 'POST' && args.path === '/v1/machines/machine_build/spaces/space_site/ensure') {
                return await new Promise((_, reject) => {
                    rejectEnsure = reject;
                });
            }
            return baseRequest(args);
        }) as BackendsBridge['request'];

        const ObservedScreen = observer(Screen);
        try {
            await backends.start(bridge).loaded;
            await backends.refreshDirectory(backends.connectionOf('team')!);
            runInAction(() => {
                backends.worker = {
                    memberships: [],
                    links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
                };
            });
            await root.load();
            root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
            await vi.waitFor(() => expect(root.enrolled.get('enrolled:team:machine_build')?.phase).toBe('ready'));
            root.ui.forProject(FIXTURE_PROJECT_ID).openDraft([]);
            await act(async () => {
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <ObservedScreen />
                    </RootStoreProvider>
                );
            });

            await press(container.querySelector('[aria-label="Machine: This Mac"]') as HTMLButtonElement);
            await press(
                [...document.querySelectorAll('[role="menuitemradio"]')].find(el =>
                    el.textContent?.includes('Build box')
                ) as HTMLElement
            );

            const connectingTrigger = (await vi.waitFor(() => {
                const el = container.querySelector(
                    `[aria-label="${m.desktop_connecting_name({ name: 'Build box' })}"]`
                ) as HTMLButtonElement | null;
                expect(el).not.toBeNull();
                return el!;
            }))!;
            expect(connectingTrigger.disabled).toBe(false);

            // Switch back to This Mac while Build box is still ensuring in the background
            await press(connectingTrigger);
            const localItem = [...document.querySelectorAll('[role="menuitemradio"]')].find(el =>
                el.textContent?.includes('This Mac')
            ) as HTMLElement;
            expect(localItem.getAttribute('aria-disabled')).toBeNull();
            await press(localItem);

            await vi.waitFor(() => {
                expect(container.querySelector('[aria-label="Machine: This Mac"]')).not.toBeNull();
            });
            expect(root.ui.forProject(FIXTURE_PROJECT_ID).draftDaemonId).toBe(root.daemons.primaryId);

            // A late failure from the abandoned background ensure must not surface an error banner
            await act(async () => {
                rejectEnsure(new Error('SSH could not verify the Git server on this machine.'));
            });
            expect(container.textContent).not.toContain('SSH could not verify the Git server');
        } finally {
            root.dispose();
        }
    });

    it('loads deferred Space folders before remote ensure and only provisions the selected folder', async () => {
        const ensureBodies: unknown[] = [];
        const localData = createFixtureData();
        const project = localData.projects.find(p => p.id === FIXTURE_PROJECT_ID)!;
        project.folders = [
            { id: 'fld_app', path: '/Users/max/work/app' },
            { id: 'fld_docs', path: '/Users/max/work/docs' },
        ];
        localData.git['/Users/max/work/app'] = { remoteUrl: 'git@github.com:org/app.git', branch: 'main' };
        localData.git['/Users/max/work/docs'] = { remoteUrl: 'git@github.com:org/docs.git', branch: 'main' };
        localTransport = new FixtureTransport({ data: localData });
        const { backends, bridge, remoteWrapped } = createMultiMachineSetup();
        const baseSnapshot = await remoteWrapped.getRootSnapshot();
        const remoteTransportForTest = overrideTransport(remoteWrapped, {
            getRootSnapshot: async () => ({ ...baseSnapshot, projects: [], spaceLinks: [] }),
        });
        const root = new RootStore(localTransport, {
            backends,
            ensureWorkspace: async ({ connectionId, machineId }): Promise<BackendWorkspaceBinding> => ({
                daemonId: `enrolled:${connectionId}:${machineId}`,
                url: 'http://127.0.0.1:49999',
                token: 'tok',
                status: 'connected',
            }),
            createEnrolledTransport: () => remoteTransportForTest,
        });
        const baseRequest = bridge.request;
        bridge.request = (async args => {
            if (args.method === 'GET' && args.path === '/v1/spaces/space_site/folders') {
                return {
                    ok: true,
                    status: 200,
                    body: [
                        { id: 'bf_app', name: 'app', git: { url: 'git@github.com:org/app.git' } },
                        { id: 'bf_docs', name: 'docs', git: { url: 'git@github.com:org/docs.git' } },
                    ],
                };
            }
            if (args.method === 'POST' && args.path === '/v1/machines/machine_build/spaces/space_site/ensure') {
                ensureBodies.push(args.body);
                return {
                    ok: true,
                    status: 200,
                    body: {
                        projectId: 'prj_remote',
                        folders: [{ id: 'fld_remote_docs', backendFolderId: 'bf_docs', name: 'docs' }],
                    },
                };
            }
            return baseRequest(args);
        }) as BackendsBridge['request'];

        const ObservedScreen = observer(Screen);
        try {
            await backends.start(bridge).loaded;
            await backends.refreshDirectory(backends.connectionOf('team')!);
            runInAction(() => {
                backends.worker = {
                    memberships: [],
                    links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
                };
            });
            await root.load();
            root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
            await vi.waitFor(() => expect(root.enrolled.get('enrolled:team:machine_build')?.phase).toBe('ready'));
            const ui = root.ui.forProject(FIXTURE_PROJECT_ID);
            ui.openDraft([], 'fld_docs');
            await act(async () => {
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <ObservedScreen />
                    </RootStoreProvider>
                );
            });

            // source.folders is still empty because BackendTaskSource uses deferInitialRefresh
            expect(root.projectState(FIXTURE_PROJECT_ID)?.source?.folders.size).toBe(0);

            await press(container.querySelector('[aria-label="Machine: This Mac"]') as HTMLButtonElement);
            await press(
                [...document.querySelectorAll('[role="menuitemradio"]')].find(el =>
                    el.textContent?.includes('Build box')
                ) as HTMLElement
            );

            await vi.waitFor(() => expect(ensureBodies).toEqual([{ folderIds: ['bf_docs'] }]));
        } finally {
            root.dispose();
        }
    });

    it('shows uncloned folders in DraftFolderSelect, retries the failed folder, and dismisses the error', async () => {
        const ensureBodies: unknown[] = [];
        const localData = createFixtureData();
        const project = localData.projects.find(p => p.id === FIXTURE_PROJECT_ID)!;
        project.folders = [
            { id: 'fld_app', path: '/Users/max/work/app' },
            { id: 'fld_docs', path: '/Users/max/work/docs' },
        ];
        localData.git['/Users/max/work/app'] = { remoteUrl: 'git@github.com:org/app.git', branch: 'main' };
        localData.git['/Users/max/work/docs'] = { remoteUrl: 'git@github.com:org/docs.git', branch: 'main' };
        localTransport = new FixtureTransport({ data: localData });
        const { backends, bridge } = createMultiMachineSetup();
        const remoteData = createFixtureData();
        remoteData.projects = [
            {
                id: 'prj_remote',
                name: 'Remote Site',
                folders: [{ id: 'fld_remote_app', path: '/home/build/app' }],
                taskPrefix: 'REM',
                settings: {},
                createdAt: 100,
                position: 0,
            },
        ];
        remoteData.chats = [];
        remoteData.runs = [];
        remoteData.tasks = [];
        const remoteBase = Object.assign(new FixtureTransport({ data: remoteData }), { isLocal: false });
        let docsCloned = false;
        const remoteWrapped = overrideTransport(remoteBase, {
            isLocal: false,
            getRootSnapshot: async () =>
                makeRemoteSnapshot({
                    id: 'prj_remote',
                    name: 'Remote Site',
                    folders: docsCloned
                        ? [
                              { id: 'fld_remote_app', path: '/home/build/app' },
                              { id: 'fld_remote_docs', path: '/home/build/docs' },
                          ]
                        : [{ id: 'fld_remote_app', path: '/home/build/app' }],
                    taskPrefix: 'REM',
                    settings: {},
                    createdAt: 100,
                    position: 0,
                }),
        });
        const root = new RootStore(localTransport, {
            backends,
            ensureWorkspace: async ({ connectionId, machineId }): Promise<BackendWorkspaceBinding> => ({
                daemonId: `enrolled:${connectionId}:${machineId}`,
                url: 'http://127.0.0.1:49999',
                token: 'tok',
                status: 'connected',
            }),
            createEnrolledTransport: () => remoteWrapped,
        });
        let attempt = 0;
        const baseRequest = bridge.request;
        bridge.request = (async args => {
            if (args.method === 'GET' && args.path === '/v1/spaces/space_site/folders') {
                return {
                    ok: true,
                    status: 200,
                    body: [
                        { id: 'bf_app', name: 'app', git: { url: 'git@github.com:org/app.git' } },
                        { id: 'bf_docs', name: 'docs', git: { url: 'git@github.com:org/docs.git' } },
                    ],
                };
            }
            if (args.method === 'POST' && args.path === '/v1/machines/machine_build/spaces/space_site/ensure') {
                ensureBodies.push(args.body);
                attempt++;
                if (attempt === 1) {
                    return { ok: false, status: 409, error: 'conflict', message: 'Git failed to clone' };
                }
                docsCloned = true;
                return {
                    ok: true,
                    status: 200,
                    body: {
                        projectId: 'prj_remote',
                        folders: [{ id: 'fld_remote_docs', backendFolderId: 'bf_docs', name: 'docs' }],
                    },
                };
            }
            return baseRequest(args);
        }) as BackendsBridge['request'];

        const ObservedScreen = observer(Screen);
        try {
            await backends.start(bridge).loaded;
            await backends.refreshDirectory(backends.connectionOf('team')!);
            runInAction(() => {
                backends.worker = {
                    memberships: [],
                    links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
                };
            });
            await root.load();
            root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
            await vi.waitFor(() => expect(root.enrolled.get('enrolled:team:machine_build')?.phase).toBe('ready'));
            const ui = root.ui.forProject(FIXTURE_PROJECT_ID);
            ui.openDraft([], null, null, null, 'enrolled:team:machine_build');
            await act(async () => {
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <ObservedScreen />
                    </RootStoreProvider>
                );
            });

            await press(container.querySelector('[aria-label="Folder: app"]') as HTMLButtonElement);
            expect(document.body.textContent).toContain(m.desktop_conversation_folder_not_on_machine());

            const docsOption = [...document.querySelectorAll('[role="menuitemradio"]')].find(el =>
                el.textContent?.includes('docs')
            ) as HTMLElement;
            await press(docsOption);

            await vi.waitFor(() =>
                expect(container.textContent).toContain(
                    m.desktop_conversation_couldn_t_prepare_folder_on_machine({ folder: 'docs', name: 'Build box' })
                )
            );
            expect(ensureBodies).toEqual([{ folderIds: ['bf_docs'] }]);

            // Retry must retry `docs` specifically, not skip because `app` is already cloned
            const tryAgainBtn = [...container.querySelectorAll('button')].find(
                b => b.textContent === m.desktop_retry()
            )!;
            await press(tryAgainBtn);
            await vi.waitFor(() =>
                expect(ensureBodies).toEqual([{ folderIds: ['bf_docs'] }, { folderIds: ['bf_docs'] }])
            );
            await vi.waitFor(() => expect(ui.draftFolderId).toBe('fld_remote_docs'));
        } finally {
            root.dispose();
        }
    });

    it('dismisses the machine preparation error banner via Dismiss', async () => {
        const { backends, bridge, remoteWrapped } = createMultiMachineSetup();
        const baseSnapshot = await remoteWrapped.getRootSnapshot();
        const remoteTransportForTest = overrideTransport(remoteWrapped, {
            getRootSnapshot: async () => ({ ...baseSnapshot, projects: [], spaceLinks: [] }),
        });
        const root = new RootStore(localTransport, {
            backends,
            ensureWorkspace: async ({ connectionId, machineId }): Promise<BackendWorkspaceBinding> => ({
                daemonId: `enrolled:${connectionId}:${machineId}`,
                url: 'http://127.0.0.1:49999',
                token: 'tok',
                status: 'connected',
            }),
            createEnrolledTransport: () => remoteTransportForTest,
        });
        const baseRequest = bridge.request;
        bridge.request = (async args => {
            if (args.method === 'POST' && args.path === '/v1/machines/machine_build/spaces/space_site/ensure') {
                return { ok: false, status: 409, error: 'conflict', message: 'Git failed to clone' };
            }
            return baseRequest(args);
        }) as BackendsBridge['request'];

        const ObservedScreen = observer(Screen);
        try {
            await backends.start(bridge).loaded;
            await backends.refreshDirectory(backends.connectionOf('team')!);
            runInAction(() => {
                backends.worker = {
                    memberships: [],
                    links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
                };
            });
            await root.load();
            root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
            await vi.waitFor(() => expect(root.enrolled.get('enrolled:team:machine_build')?.phase).toBe('ready'));
            root.ui.forProject(FIXTURE_PROJECT_ID).openDraft([]);
            await act(async () => {
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <ObservedScreen />
                    </RootStoreProvider>
                );
            });

            await press(container.querySelector('[aria-label="Machine: This Mac"]') as HTMLButtonElement);
            await press(
                [...document.querySelectorAll('[role="menuitemradio"]')].find(el =>
                    el.textContent?.includes('Build box')
                ) as HTMLElement
            );

            await vi.waitFor(() => expect(container.textContent).toContain('Git failed to clone'));
            const dismissBtn = [...container.querySelectorAll('button')].find(
                b => b.textContent === m.desktop_conversation_dismiss()
            )!;
            await press(dismissBtn);
            expect(container.textContent).not.toContain('Git failed to clone');
        } finally {
            root.dispose();
        }
    });

    it('loads deferred Space folders when switching via DraftMachineSelect to an already-bound machine for an uncloned folder', async () => {
        const ensureBodies: unknown[] = [];
        const localData = createFixtureData();
        const project = localData.projects.find(p => p.id === FIXTURE_PROJECT_ID)!;
        project.folders = [
            { id: 'fld_app', path: '/Users/max/work/app' },
            { id: 'fld_docs', path: '/Users/max/work/docs' },
        ];
        localData.git['/Users/max/work/app'] = { remoteUrl: 'git@github.com:org/app.git', branch: 'main' };
        localData.git['/Users/max/work/docs'] = { remoteUrl: 'git@github.com:org/docs.git', branch: 'main' };
        localTransport = new FixtureTransport({ data: localData });
        const { backends, bridge } = createMultiMachineSetup();
        const remoteData = createFixtureData();
        remoteData.projects = [
            {
                id: 'prj_remote',
                name: 'Remote Site',
                folders: [{ id: 'fld_remote_app', path: '/home/build/app' }],
                taskPrefix: 'REM',
                settings: {},
                createdAt: 100,
                position: 0,
            },
        ];
        remoteData.chats = [];
        remoteData.runs = [];
        remoteData.tasks = [];
        const remoteBase = Object.assign(new FixtureTransport({ data: remoteData }), { isLocal: false });
        let docsCloned = false;
        const remoteWrapped = overrideTransport(remoteBase, {
            isLocal: false,
            getRootSnapshot: async () =>
                makeRemoteSnapshot({
                    id: 'prj_remote',
                    name: 'Remote Site',
                    folders: docsCloned
                        ? [
                              { id: 'fld_remote_app', path: '/home/build/app' },
                              { id: 'fld_remote_docs', path: '/home/build/docs' },
                          ]
                        : [{ id: 'fld_remote_app', path: '/home/build/app' }],
                    taskPrefix: 'REM',
                    settings: {},
                    createdAt: 100,
                    position: 0,
                }),
        });
        const root = new RootStore(localTransport, {
            backends,
            ensureWorkspace: async ({ connectionId, machineId }): Promise<BackendWorkspaceBinding> => ({
                daemonId: `enrolled:${connectionId}:${machineId}`,
                url: 'http://127.0.0.1:49999',
                token: 'tok',
                status: 'connected',
            }),
            createEnrolledTransport: () => remoteWrapped,
        });
        const baseRequest = bridge.request;
        bridge.request = (async args => {
            if (args.method === 'GET' && args.path === '/v1/spaces/space_site/folders') {
                return {
                    ok: true,
                    status: 200,
                    body: [
                        { id: 'bf_app', name: 'app', git: { url: 'git@github.com:org/app.git' } },
                        { id: 'bf_docs', name: 'docs', git: { url: 'git@github.com:org/docs.git' } },
                    ],
                };
            }
            if (args.method === 'POST' && args.path === '/v1/machines/machine_build/spaces/space_site/ensure') {
                ensureBodies.push(args.body);
                docsCloned = true;
                remoteData.projects[0]!.folders.push({ id: 'fld_remote_docs', path: '/home/build/docs' });
                remoteData.git['/home/build/docs'] = { remoteUrl: 'git@github.com:org/docs.git', branch: 'main' };
                return {
                    ok: true,
                    status: 200,
                    body: {
                        projectId: 'prj_remote',
                        folders: [{ id: 'fld_remote_docs', backendFolderId: 'bf_docs', name: 'docs' }],
                    },
                };
            }
            return baseRequest(args);
        }) as BackendsBridge['request'];

        const ObservedScreen = observer(Screen);
        try {
            await backends.start(bridge).loaded;
            await backends.refreshDirectory(backends.connectionOf('team')!);
            runInAction(() => {
                backends.worker = {
                    memberships: [],
                    links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
                };
            });
            await root.load();
            root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
            await vi.waitFor(() => expect(root.enrolled.get('enrolled:team:machine_build')?.phase).toBe('ready'));
            const ui = root.ui.forProject(FIXTURE_PROJECT_ID);
            ui.openDraft([], 'fld_docs');
            await act(async () => {
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <ObservedScreen />
                    </RootStoreProvider>
                );
            });

            expect(root.projectState(FIXTURE_PROJECT_ID)?.source?.folders.size).toBe(0);
            expect(root.projectBindings(FIXTURE_PROJECT_ID).some(b => !b.isLocal && Boolean(b.state))).toBe(true);

            await press(container.querySelector('[aria-label="Machine: This Mac"]') as HTMLButtonElement);
            await press(
                [...document.querySelectorAll('[role="menuitemradio"]')].find(el =>
                    el.textContent?.includes('Build box')
                ) as HTMLElement
            );

            await vi.waitFor(() => expect(ensureBodies).toEqual([{ folderIds: ['bf_docs'] }]));
            await vi.waitFor(() => expect(ui.draftDaemonId).toBe('enrolled:team:machine_build'));
            expect(ui.draftFolderId).toBe('fld_remote_docs');
            expect(ui.draftWorkspace).toEqual({ mode: 'new' });
            // Wait for the remote git read to confirm the repository supports new worktrees.
            await vi.waitFor(() => expect(ui.draftWorkspaceAutomatic).toBe(false));
            expect(ui.draftWorkspace).toEqual({ mode: 'new' });
        } finally {
            root.dispose();
        }
    });

    it('reorders worktree cards on a secondary device when both devices share the same card key', async () => {
        const localData = createFixtureData();
        const remoteData = createFixtureData();
        const sharedPath = '/Users/dev/shared-wt';
        const remoteOnlyPath = '/Users/dev/remote-only-wt';
        const mainKey = worktreeKey('fld_car_rental', '/Users/dev/car-rental');
        const sharedKey = worktreeKey('fld_car_rental', sharedPath);
        const remoteOnlyKey = worktreeKey('fld_car_rental', remoteOnlyPath);
        const localChat = {
            ...localData.chats[0]!,
            id: 'cht_local_shared',
            projectId: FIXTURE_PROJECT_ID,
            folderId: 'fld_car_rental',
            workspace: {
                id: 'ws_local_shared',
                folderId: 'fld_car_rental',
                path: sharedPath,
                branch: 'feature/shared',
                managed: true,
                ready: true,
            },
        };
        const remoteSharedChat = {
            ...remoteData.chats[0]!,
            id: 'cht_remote_shared',
            projectId: FIXTURE_PROJECT_ID,
            folderId: 'fld_car_rental',
            workspace: {
                id: 'ws_remote_shared',
                folderId: 'fld_car_rental',
                path: sharedPath,
                branch: 'feature/shared',
                managed: true,
                ready: true,
            },
        };
        const remoteOnlyChat = {
            ...remoteData.chats[0]!,
            id: 'cht_remote_only',
            projectId: FIXTURE_PROJECT_ID,
            folderId: 'fld_car_rental',
            workspace: {
                id: 'ws_remote_only',
                folderId: 'fld_car_rental',
                path: remoteOnlyPath,
                branch: 'feature/remote-only',
                managed: true,
                ready: true,
            },
        };
        localData.chats = [localChat];
        localData.runs = [];
        remoteData.chats = [remoteSharedChat, remoteOnlyChat];
        remoteData.runs = [];

        const localBase = new FixtureTransport({ data: localData });
        const remoteBase = new FixtureTransport({ data: remoteData });
        const remoteWrapped = overrideTransport(remoteBase, {
            isLocal: false,
            getRootSnapshot: async () => makeRemoteSnapshot(remoteData.projects[0]!),
        });
        const setup = createMultiMachineSetup();
        setup.root.dispose();
        const { backends, bridge } = setup;
        const root = new RootStore(localBase, {
            backends,
            ensureWorkspace: async ({ connectionId, machineId }): Promise<BackendWorkspaceBinding> => ({
                daemonId: `enrolled:${connectionId}:${machineId}`,
                url: 'http://127.0.0.1:49999',
                token: 'tok',
                status: 'connected',
            }),
            createEnrolledTransport: () => remoteWrapped,
        });

        try {
            await backends.start(bridge).loaded;
            await backends.refreshDirectory(backends.connectionOf('team')!);
            runInAction(() => {
                backends.worker = {
                    memberships: [
                        {
                            backendId: 'backend_team',
                            machineId: 'machine_mac',
                            url: 'https://backend.example:8443',
                            pinnedCa: false,
                        },
                    ],
                    links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
                };
            });
            await root.load();
            root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
            await vi.waitFor(() => expect(root.enrolled.has('enrolled:team:machine_build')).toBe(true));

            const ui = root.ui.forProject(FIXTURE_PROJECT_ID);
            const spaceProject = root.selectedProject!;
            const remoteState = root
                .projectBindings(FIXTURE_PROJECT_ID)
                .find(binding => binding.daemonId === 'enrolled:team:machine_build')!.state!;
            await remoteState.load();

            const renderList = async () => {
                await act(async () =>
                    reactRoot.render(
                        <RootStoreProvider value={root}>
                            <ProjectUiProvider value={ui}>
                                <ProjectProvider value={spaceProject}>
                                    <PlaceTransportProvider value={localBase}>
                                        <AgentList
                                            selection={{ chat: undefined, run: undefined, draft: false }}
                                            isCovered={false}
                                            bindings={root.projectBindings(FIXTURE_PROJECT_ID)}
                                        />
                                    </PlaceTransportProvider>
                                </ProjectProvider>
                            </ProjectUiProvider>
                        </RootStoreProvider>
                    )
                );
            };

            act(() => ui.setChatListLayout('worktree'));
            await renderList();

            const remoteSection = container.querySelector<HTMLElement>(
                '[data-device-section="enrolled:team:machine_build"]'
            )!;
            const remoteCards = () =>
                [...remoteSection.querySelectorAll<HTMLElement>('[data-worktree-card]')].map(
                    el => el.dataset.worktreeCard
                );
            expect(remoteCards()).toEqual([mainKey, sharedKey, remoteOnlyKey]);

            const sourceCard = remoteSection.querySelector<HTMLElement>(`[data-worktree-card="${sharedKey}"]`)!;
            const targetCard = remoteSection.querySelector<HTMLElement>(`[data-worktree-card="${remoteOnlyKey}"]`)!;
            const draggable = sourceCard.querySelector<HTMLElement>('[draggable="true"]')!;
            const transfer = new DataTransfer();
            transfer.setDragImage = vi.fn();
            const dragEvent = (type: string) => {
                const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientY: 100 });
                Object.defineProperty(event, 'dataTransfer', { value: transfer });
                return event;
            };

            await act(async () => {
                draggable.dispatchEvent(dragEvent('dragstart'));
                targetCard.dispatchEvent(dragEvent('dragover'));
                targetCard.dispatchEvent(dragEvent('drop'));
                draggable.dispatchEvent(dragEvent('dragend'));
            });
            await renderList();

            expect(remoteCards()).toEqual([mainKey, remoteOnlyKey, sharedKey]);
        } finally {
            root.dispose();
        }
    });

    it('keeps DraftChat and machine switching usable when the draft target machine goes offline, and closes offline drafts locally', async () => {
        localStorage.clear();
        const { root, backends, bridge, remoteWrapped } = createMultiMachineSetup();
        const daemonId = 'enrolled:team:machine_build';
        const deleteSpy = vi.spyOn(remoteWrapped, 'deleteAnnotationDraft');
        const toastErrorSpy = vi.spyOn(toast, 'error');
        const ObservedScreen = observer(Screen);

        try {
            await backends.start(bridge).loaded;
            await backends.refreshDirectory(backends.connectionOf('team')!);
            runInAction(() => {
                backends.worker = {
                    memberships: [],
                    links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
                };
            });
            await root.load();
            root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
            await vi.waitFor(() => expect(root.enrolled.has(daemonId)).toBe(true));
            const remoteBinding = root.projectBindings(FIXTURE_PROJECT_ID).find(b => b.daemonId === daemonId);
            await remoteBinding?.state?.load();

            const ui = root.ui.forProject(FIXTURE_PROJECT_ID);
            const remoteChatId = [...remoteBinding!.state!.chats.keys()][0]!;
            act(() => {
                ui.openDraft([], null, null, null, daemonId);
            });
            const draftId = ui.draftId!;

            await act(async () =>
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <ObservedScreen />
                    </RootStoreProvider>
                )
            );

            await act(async () => {
                ui.openChat(remoteChatId);
                runInAction(() => {
                    remoteBinding!.state!.status = 'failed';
                    remoteBinding!.state!.error = 'Snapshot denied';
                });
            });
            expect(container.textContent).toContain('Snapshot denied');
            expect(container.textContent).not.toContain(m.desktop_conversation_this_remote_machine_is_offline());
            await act(async () => {
                runInAction(() => {
                    remoteBinding!.state!.status = 'ready';
                });
                ui.openDraft([], null, null, null, daemonId);
            });

            // Remote machine goes offline while New chat targets it: DraftChat and machine switcher stay available.
            await act(async () => root.applyWorkspaceStatus({ daemonId, status: 'offline', error: 'Connection lost' }));

            const machineTrigger = container.querySelector<HTMLButtonElement>(
                'button[aria-label="Machine: Build box"]'
            );
            expect(machineTrigger).not.toBeNull();
            expect(machineTrigger?.disabled).toBe(false);
            expect(container.textContent).toContain('Connection lost');
            expect(
                container.querySelector(`[contenteditable="true"][aria-label="${m.desktop_conversation_message()}"]`)
            ).not.toBeNull();

            // Switching to an existing chat on that offline machine still shows the offline screen.
            await act(async () => ui.openChat(remoteChatId));
            expect(container.textContent).toContain(m.desktop_conversation_device_offline({ name: 'Build box' }));

            // Switching back to the offline draft and closing it from the sidebar removes it locally with no error toast.
            await act(async () => ui.openDraft([], null, null, null, daemonId));
            const close = container.querySelector(
                `[data-key="@draft:${draftId}"] button[aria-label="${m.desktop_conversation_close_draft()}"]`
            );
            expect(close).not.toBeNull();
            await press(close);

            expect(ui.newChatDrafts.get(draftId)).toBeUndefined();
            expect(deleteSpy).not.toHaveBeenCalled();
            expect(toastErrorSpy).not.toHaveBeenCalled();

            // Or switching the offline draft to This Mac unlocks the composer immediately.
            act(() => {
                ui.openDraft([], null, null, null, daemonId);
            });
            const switchTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="Machine: Build box"]');
            await press(switchTrigger);
            const localOption = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(el =>
                el.textContent?.includes(thisComputerName())
            );
            expect(localOption).toBeDefined();
            await press(localOption);
            expect(ui.draftDaemonId).toBe(root.daemons.primaryId);
            expect(container.querySelector('button[aria-label^="Machine: "]')?.textContent).toContain(
                thisComputerName()
            );
        } finally {
            toastErrorSpy.mockRestore();
            root.dispose();
        }
    });

    it('offers Close draft and Keep draft recovery actions when a draft is stuck deleting', async () => {
        localStorage.clear();
        const { root, backends, bridge } = createMultiMachineSetup();
        const ObservedScreen = observer(Screen);

        try {
            await backends.start(bridge).loaded;
            await root.load();
            root.selectProject(FIXTURE_PROJECT_ID, { instant: true });

            const ui = root.ui.forProject(FIXTURE_PROJECT_ID);
            act(() => {
                ui.openDraft([]);
            });
            const draftId = ui.draftId!;
            act(() => {
                ui.newChatDrafts.beginDiscard(draftId);
            });

            await act(async () =>
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <ObservedScreen />
                    </RootStoreProvider>
                )
            );

            expect(container.textContent).toContain(m.desktop_conversation_retry_deleting_the_draft());
            expect(ui.newChatDrafts.get(draftId)?.deleting).toBe(true);

            const keepButton = buttonNamed(container, m.desktop_conversation_keep_draft());
            expect(keepButton).toBeDefined();
            await press(keepButton);

            expect(ui.newChatDrafts.get(draftId)?.deleting).toBeUndefined();
            expect(container.textContent).not.toContain(m.desktop_conversation_retry_deleting_the_draft());
        } finally {
            root.dispose();
        }
    });

    it('drops remote devices, revoked headers, and remote selections after signing out to work locally', async () => {
        localStorage.clear();
        const { root, backends, bridge } = createMultiMachineSetup();
        const daemonId = 'enrolled:team:machine_build';
        const ObservedScreen = observer(Screen);

        const started = backends.start(bridge);
        const stopLinks = root.watchLinks();
        try {
            await started.loaded;
            const teamConnection = backends.connectionOf('team')!;
            await backends.refreshDirectory(teamConnection);
            runInAction(() => {
                backends.worker = {
                    memberships: [],
                    links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
                };
            });
            await root.load();
            root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
            await vi.waitFor(() => expect(root.enrolled.has(daemonId)).toBe(true));

            const remoteBinding = root.projectBindings(FIXTURE_PROJECT_ID).find(b => b.daemonId === daemonId);
            await remoteBinding?.state?.load();
            const remoteChat = [...(remoteBinding?.state?.chats.values() ?? [])][0]!;
            const ui = root.projectUi(FIXTURE_PROJECT_ID);

            act(() => {
                ui.openNewDraftWithDoc(plainTextToDoc('Remote unsent note'), null, null, daemonId);
            });
            const remoteDraftId = ui.draftId!;
            act(() => {
                ui.openChat(remoteChat.id);
                ui.setSidePanelPlace({ folder: remoteBinding!.project.folders[0]! }, daemonId);
            });

            await act(async () =>
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <ObservedScreen />
                    </RootStoreProvider>
                )
            );

            expect(container.querySelector(`[data-device-header="${daemonId}"]`)).not.toBeNull();
            expect(container.textContent).toContain(remoteChat.title);

            // Main process stops workspaces (emitting `revoked`) and then emits the connection as `signedOut`.
            act(() => {
                root.applyWorkspaceStatus({ daemonId, status: 'revoked' });
                backends.apply([{ ...teamConnection, status: 'signedOut', user: null }]);
                root.continueWithoutAccount();
            });

            await vi.waitFor(() => expect(root.enrolled.has(daemonId)).toBe(false));
            expect(root.daemons.entryOf(daemonId)).toBeUndefined();
            expect(root.projectBindings(FIXTURE_PROJECT_ID).every(binding => binding.isLocal)).toBe(true);
            expect(ui.chatId).toBeNull();
            expect(ui.sidePanelPlace).toBeNull();
            expect(root.isRemovedDevice(daemonId)).toBe(true);
            // Remote draft stays in storage for when the user signs back in, but does not clutter the local sidebar.
            expect(ui.newChatDrafts.get(remoteDraftId)).toBeDefined();
            expect(container.querySelector(`[data-key="@draft:${remoteDraftId}"]`)).toBeNull();
            expect(container.querySelector(`[data-device-header="${daemonId}"]`)).toBeNull();
            expect(container.textContent).not.toContain(m.desktop_connections_remote_device());
            expect(container.textContent).not.toContain(m.desktop_conversation_workspace_access_was_revoked());
            expect(container.textContent).not.toContain(remoteChat.title);

            // Late revoked status events arriving after sign-out must not recreate zombie daemon entries.
            act(() => {
                root.applyWorkspaceStatus({ daemonId, status: 'revoked' });
            });
            expect(root.daemons.entryOf(daemonId)).toBeUndefined();
        } finally {
            stopLinks();
            started.stop();
            root.dispose();
        }
    });

    it('keeps enrolled peers while a backend is transiently unreachable, and drops them when the account changes', async () => {
        localStorage.clear();
        const { root, backends, bridge } = createMultiMachineSetup();
        const daemonId = 'enrolled:team:machine_build';

        const started = backends.start(bridge);
        const stopLinks = root.watchLinks();
        try {
            await started.loaded;
            const teamConnection = backends.connectionOf('team')!;
            await backends.refreshDirectory(teamConnection);
            runInAction(() => {
                backends.worker = {
                    memberships: [],
                    links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
                };
            });
            await root.load();
            root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
            await vi.waitFor(() => expect(root.enrolled.has(daemonId)).toBe(true));

            act(() => {
                backends.apply([{ ...teamConnection, status: 'unreachable' }]);
            });
            expect(root.enrolled.has(daemonId)).toBe(true);
            expect(root.daemons.entryOf(daemonId)).toBeDefined();

            act(() => {
                backends.apply([
                    {
                        ...teamConnection,
                        status: 'connected',
                        user: { id: 'usr_other', name: 'Other', email: 'other@example.com' },
                    },
                ]);
            });
            expect(root.enrolled.has(daemonId)).toBe(false);
            expect(root.daemons.entryOf(daemonId)).toBeUndefined();
        } finally {
            stopLinks();
            started.stop();
            root.dispose();
        }
    });

    it('preserves an active local draft when signing out after viewing a remote chat and resets settingsDaemonId in cloudOnly mode', async () => {
        localStorage.clear();
        const { root, backends, bridge } = createMultiMachineSetup();
        const daemonId = 'enrolled:team:machine_build';

        const started = backends.start(bridge);
        const stopLinks = root.watchLinks();
        try {
            await started.loaded;
            const teamConnection = backends.connectionOf('team')!;
            await backends.refreshDirectory(teamConnection);
            runInAction(() => {
                backends.worker = {
                    memberships: [],
                    links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }],
                };
            });
            await root.load();
            root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
            await vi.waitFor(() => expect(root.enrolled.has(daemonId)).toBe(true));

            const remoteBinding = root.projectBindings(FIXTURE_PROJECT_ID).find(b => b.daemonId === daemonId)!;
            await remoteBinding.state?.load();
            const remoteChat = [...(remoteBinding.state?.chats.values() ?? [])][0]!;
            const ui = root.projectUi(FIXTURE_PROJECT_ID);

            act(() => {
                ui.openChat(remoteChat.id);
                ui.openDraft([], null, null, null, root.daemons.primaryId);
                ui.setSidePanelPlace({ folder: remoteBinding.project.folders[0]! }, daemonId);
                root.ui.setSettingsDaemonId(daemonId);
            });
            const localDraftId = ui.draftId!;
            expect(ui.draft).toBe(true);
            expect(ui.chatId).toBe(remoteChat.id);

            act(() => {
                backends.apply([{ ...teamConnection, status: 'signedOut', user: null }]);
            });

            expect(ui.draft).toBe(true);
            expect(ui.draftId).toBe(localDraftId);
            expect(ui.draftDaemonId).toBe(root.daemons.primaryId);
            expect(ui.chatId).toBeNull();
            expect(ui.sidePanelPlace).toBeNull();
            expect(root.ui.settingsDaemonId).toBe(root.daemons.primaryId);

            // Retrying a signed-out device or ensuring a Space on it must not recreate a zombie entry.
            await root.retryEnrolledDaemon(daemonId, FIXTURE_PROJECT_ID);
            await expect(
                root.ensureEnrolledSpace({
                    connectionId: 'team',
                    machineId: 'machine_build',
                    backendId: 'backend_team',
                    spaceId: 'space_site',
                })
            ).rejects.toThrow('Connection is signed out');
            expect(root.daemons.entryOf(daemonId)).toBeUndefined();
        } finally {
            stopLinks();
            started.stop();
            root.dispose();
        }

        // cloudOnly mode must also reset settingsDaemonId when the account signs out.
        const cloudSetup = createMultiMachineSetup({ cloudOnly: true });
        const cloudStarted = cloudSetup.backends.start(cloudSetup.bridge);
        try {
            await cloudStarted.loaded;
            const teamConnection = cloudSetup.backends.connectionOf('team')!;
            cloudSetup.root.ui.setSettingsDaemonId(daemonId);
            act(() => {
                cloudSetup.backends.apply([{ ...teamConnection, status: 'signedOut', user: null }]);
            });
            expect(cloudSetup.root.ui.settingsDaemonId).toBe(cloudSetup.root.daemons.primaryId);
        } finally {
            cloudStarted.stop();
            cloudSetup.root.dispose();
        }
    });
});
