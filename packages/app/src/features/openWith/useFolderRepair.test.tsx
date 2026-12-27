// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { runInAction } from 'mobx';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { PlaceTransportProvider } from '../../daemon/usePlaceTransport';
import { ProjectProvider, RootStore, RootStoreProvider } from '../../stores';
import { Backends } from '../backends/backendsStore';
import { fixtureBackends } from '../backends/fixtureBackends';
import { settle } from '../remote/testing';
import { type FolderRepair, useFolderRepair } from './useFolderRepair';

import type { BackendMachineView, Project, ProjectFolder, RootSnapshot } from '@clowdy/protocol';
import type { BackendConnection, BackendsBridge, BackendWorkspaceBinding } from '../../bridge/backends';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function setupDeviceSpace({
    withLocalProject,
    supportsBrowse = true,
}: {
    withLocalProject: boolean;
    supportsBrowse?: boolean;
}) {
    const localTransport = new FixtureTransport({ data: createFixtureData() });
    const remoteProject: Project = {
        id: 'prj_remote',
        name: 'Remote Site',
        folders: [
            { id: 'fld_remote_1', path: '/home/build/site' },
            { id: 'fld_remote_2', path: '/home/build/api' },
        ],
        taskPrefix: 'REM',
        settings: {},
        createdAt: 100,
        position: 0,
    };
    const remoteData = createFixtureData();
    remoteData.projects = [remoteProject];
    remoteData.chats = [];
    const remoteBase = new FixtureTransport({ data: remoteData });
    const remoteRemovalPreview = vi.fn(async () => ({
        archiveToken: 'tok_remove',
        chatCount: 0,
        archiveRetention: 7 as const,
    }));
    const localRemovalPreview = vi.spyOn(localTransport, 'getFolderRemovalPreview');
    const remoteWrapped = overrideTransport(remoteBase, {
        isLocal: false,
        getRootSnapshot: async (): Promise<RootSnapshot> => ({
            home: '/home/build',
            projects: [remoteProject],
            spaceLinks: [{ projectId: 'prj_remote', backendId: 'backend_team', spaceId: 'space_site' }],
            cursor: 1,
        }),
        getFolderRemovalPreview: remoteRemovalPreview,
        listDirectories: supportsBrowse
            ? async (path?: string) => ({
                  home: '/home/build',
                  path: path ?? '/home/build',
                  parent: '/home',
                  entries: [],
              })
            : undefined,
    });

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
            if (method === 'GET' && path === '/v1/machines') return { ok: true, status: 200, body: [remoteMachine] };
            if (method === 'GET' && path === '/v1/teams')
                return { ok: true, status: 200, body: [{ id: 'team_design', name: 'Design team' }] };
            return { ok: false, status: 404, error: { code: 'not_found', message: 'Not found' } };
        }) as BackendsBridge['request'],
    };

    const backends = new Backends();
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
    const started = backends.start(bridge);
    await started.loaded;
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
            links: withLocalProject
                ? [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }]
                : [],
        };
    });
    await root.load();
    if (!withLocalProject) {
        runInAction(() => {
            root.sharedSpaces = [
                {
                    connection: backends.connectionOf('team')!,
                    space: { id: 'space_site', name: 'Remote Site', teamId: 'team_design' },
                },
            ];
        });
    }
    const uiProject = root.navigationProjects.find(
        project => root.spaceForUiProject(project.id)?.spaceId === 'space_site'
    )!;
    root.selectProject(uiProject.id, { instant: true });
    await vi.waitFor(() =>
        expect(
            root.projectBindings(uiProject.id).some(binding => !binding.isLocal && binding.state?.status === 'ready')
        ).toBe(true)
    );
    const binding = root.projectBindings(uiProject.id).find(candidate => !candidate.isLocal)!;

    return {
        root,
        binding,
        remoteRemovalPreview,
        localRemovalPreview,
        stop: () => {
            started.stop();
            root.dispose();
        },
    };
}

describe('useFolderRepair on any device', () => {
    let container: HTMLDivElement;
    let reactRoot: Root;

    beforeEach(() => {
        container = document.createElement('div');
        document.body.append(container);
        reactRoot = createRoot(container);
    });

    afterEach(async () => {
        for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
        act(() => reactRoot.unmount());
        container.remove();
        delete (window as { desktop?: unknown }).desktop;
        vi.restoreAllMocks();
    });

    it.each([
        ['with a local project, desktop', true, true],
        ['without a local project, desktop', false, true],
        ['without a local project, web (no desktop bridge)', false, false],
    ])(
        'offers Locate and Remove for a missing folder on a second device (%s)',
        async (_label, withLocalProject, hasDesktopBridge) => {
            const chooseDirectories = vi.fn(async () => []);
            if (hasDesktopBridge) (window as { desktop?: unknown }).desktop = { chooseDirectories };

            const setup = await setupDeviceSpace({ withLocalProject });
            try {
                const { root, binding } = setup;
                const folder: ProjectFolder = binding.project.folders[1]!;
                let repair: FolderRepair | undefined;
                function Probe() {
                    repair = useFolderRepair(folder, true);
                    return null;
                }

                await act(async () =>
                    reactRoot.render(
                        <RootStoreProvider value={root}>
                            <ProjectProvider value={binding.state!}>
                                <PlaceTransportProvider value={binding.transport}>
                                    <Probe />
                                </PlaceTransportProvider>
                            </ProjectProvider>
                        </RootStoreProvider>
                    )
                );

                expect(repair?.locate).toBeTypeOf('function');
                expect(repair?.remove).toBeTypeOf('function');

                // Locate opens the device's own browse dialog, never the local OS dialog.
                await act(async () => repair!.locate!());
                await settle();
                expect(document.body.textContent).toContain('Choose a folder on Build box');
                expect(chooseDirectories).not.toHaveBeenCalled();
                await act(async () => Modal.opened.at(-1)!.close(false));

                // Remove targets the remote device's project, never the local one.
                await act(async () => repair!.remove!());
                await settle();
                expect(setup.remoteRemovalPreview).toHaveBeenCalledWith('prj_remote', 'fld_remote_2');
                expect(setup.localRemovalPreview).not.toHaveBeenCalled();
            } finally {
                setup.stop();
            }
        }
    );

    it('still offers Remove when a device cannot browse folders, and omits Locate', async () => {
        const setup = await setupDeviceSpace({ withLocalProject: false, supportsBrowse: false });
        try {
            const { root, binding } = setup;
            const folder: ProjectFolder = binding.project.folders[1]!;
            let repair: FolderRepair | undefined;
            function Probe() {
                repair = useFolderRepair(folder, true);
                return null;
            }

            await act(async () =>
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <ProjectProvider value={binding.state!}>
                            <PlaceTransportProvider value={binding.transport}>
                                <Probe />
                            </PlaceTransportProvider>
                        </ProjectProvider>
                    </RootStoreProvider>
                )
            );

            expect(repair?.locate).toBeUndefined();
            expect(repair?.remove).toBeTypeOf('function');
        } finally {
            setup.stop();
        }
    });
});
