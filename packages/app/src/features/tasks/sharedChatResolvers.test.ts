// @vitest-environment happy-dom
import { runInAction } from 'mobx';
import { describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { RootStore } from '../../stores';
import { Backends } from '../backends/backendsStore';
import { fixtureBackends } from '../backends/fixtureBackends';
import { buildSharedChatResolvers } from './sharedChatResolvers';

import type { BackendMachineView, Project, RootSnapshot } from '@clowdy/protocol';
import type { BackendConnection, BackendsBridge, BackendWorkspaceBinding } from '../../bridge/backends';
import type { BackendTaskSource } from '../backends/taskSource';

async function setupSpace({ withLocalProject }: { withLocalProject: boolean }) {
    const localTransport = new FixtureTransport({ data: createFixtureData() });
    const remoteProject: Project = {
        id: 'prj_remote',
        name: 'Remote Site',
        folders: [{ id: 'fld_remote', path: '/home/build/site' }],
        taskPrefix: 'REM',
        settings: {},
        createdAt: 100,
        position: 0,
    };
    const remoteData = createFixtureData();
    remoteData.projects = [remoteProject];
    remoteData.chats = [
        {
            id: 'cht_remote_task',
            projectId: 'prj_remote',
            folderId: 'fld_remote',
            title: 'Remote task work',
            engine: 'claude',
            mode: 'default',
            createdAt: 200,
            updatedAt: 200,
        },
    ];
    remoteData.runs = [];
    const remoteTransport = overrideTransport(new FixtureTransport({ data: remoteData }), {
        isLocal: false,
        getRootSnapshot: async (): Promise<RootSnapshot> => ({
            home: '/home/build',
            projects: [remoteProject],
            spaceLinks: [{ projectId: 'prj_remote', backendId: 'backend_team', spaceId: 'space_site' }],
            cursor: 1,
        }),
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
        createEnrolledTransport: () => remoteTransport,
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
    const source = {
        target: { backendId: 'backend_team', spaceId: 'space_site' },
        folders: new Map(),
    } as unknown as BackendTaskSource;
    return {
        root,
        project: root.selectedProject!,
        ui: root.ui.forProject(uiProject.id),
        source,
        stop: () => {
            started.stop();
            root.dispose();
        },
    };
}

describe('buildSharedChatResolvers', () => {
    it.each([
        ['with a local project', true],
        ['without a local project', false],
    ])(
        'resolves and opens chats across devices by machineId through one path (%s)',
        async (_label, withLocalProject) => {
            const setup = await setupSpace({ withLocalProject });
            try {
                const { root, project, ui, source } = setup;
                const { chatOf, onOpenDeviceChat } = buildSharedChatResolvers(root, project, ui, source);
                expect(chatOf).toBeDefined();
                expect(onOpenDeviceChat).toBeDefined();

                // Remote device chat resolves and opens via machineId.
                expect(chatOf!('machine_build', 'cht_remote_task')).toEqual({
                    title: 'Remote task work',
                    engine: 'claude',
                    canOpen: true,
                });
                onOpenDeviceChat!('machine_build', 'cht_remote_task');
                await vi.waitFor(() => expect(ui.chatId).toBe('cht_remote_task'));

                // When this computer also holds a project, its chats resolve and open through the exact same machineId path.
                if (withLocalProject) {
                    expect(chatOf!('machine_mac', 'c-1')).toMatchObject({
                        title: 'Simplify booking',
                        canOpen: true,
                    });
                    onOpenDeviceChat!('machine_mac', 'c-1');
                    await vi.waitFor(() => expect(ui.chatId).toBe('c-1'));
                } else {
                    expect(chatOf!('machine_mac', 'c-1')).toBeUndefined();
                }

                // Fail-closed when the remote device goes offline or is revoked.
                runInAction(() =>
                    root.applyWorkspaceStatus({ daemonId: 'enrolled:team:machine_build', status: 'revoked' })
                );
                expect(chatOf!('machine_build', 'cht_remote_task')?.canOpen).toBe(false);
            } finally {
                setup.stop();
            }
        }
    );
});
