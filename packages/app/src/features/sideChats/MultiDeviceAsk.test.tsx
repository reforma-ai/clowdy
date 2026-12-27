// @vitest-environment happy-dom
import { runInAction } from 'mobx';
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { RootStore, RootStoreProvider, useProjectState } from '../../stores';
import { Backends } from '../backends/backendsStore';
import { fixtureBackends } from '../backends/fixtureBackends';
import { alwaysShowInfo } from '../sidePanel/alwaysShowInfo';
import { FloatingSideChats } from './FloatingSideChats';
import { SideChatsView } from './SideChatsView';
import { sideChatsOf } from './sideChatsStore';

import type { BackendMachineView, Chat, Project, RootSnapshot } from '@clowdy/protocol';
import type { Editor } from '@tiptap/react';
import type { BackendConnection, BackendsBridge, BackendWorkspaceBinding } from '../../bridge/backends';
import type { Transport } from '../../daemon/transport';

const renderedChats = vi.hoisted(() => [] as Array<{ chatId: string; projectId: string; transport: Transport }>);

vi.mock('../chats/ChatView', () => ({
    ChatView: ({ chat }: { chat: Chat }) => {
        const project = useProjectState();
        const transport = usePlaceTransport();
        renderedChats.push({ chatId: chat.id, projectId: project.id, transport });
        return (
            <div data-chat-view={chat.id} data-project-id={project.id}>
                {chat.title}
            </div>
        );
    },
}));

vi.mock('./SideChatsView', async importOriginal => ({
    SideChatsView: observer((await importOriginal<typeof import('./SideChatsView')>()).SideChatsView),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function setupMultiDeviceSpace({ withLocalProject }: { withLocalProject: boolean }) {
    const localData = createFixtureData();
    const localSideChat: Chat = {
        id: 'cht_local_ask',
        projectId: FIXTURE_PROJECT_ID,
        folderId: localData.projects[0]!.folders[0]!.id,
        title: 'Local Ask question',
        mode: 'default',
        sideChat: true,
        createdAt: 150,
        updatedAt: 150,
    };
    localData.chats.push(localSideChat);
    const localTransport = new FixtureTransport({ data: localData });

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
            id: 'cht_remote_main',
            projectId: 'prj_remote',
            folderId: 'fld_remote',
            title: 'Remote deploy check',
            mode: 'default',
            createdAt: 200,
            updatedAt: 200,
        },
        {
            id: 'cht_remote_ask',
            projectId: 'prj_remote',
            folderId: 'fld_remote',
            title: 'Remote Ask question',
            mode: 'default',
            sideChat: true,
            createdAt: 210,
            updatedAt: 210,
        },
    ];
    remoteData.runs = [];
    remoteData.tasks = [];
    const remoteBase = new FixtureTransport({ data: remoteData });
    const remoteSnapshot: RootSnapshot = {
        home: '/home/build',
        projects: [remoteProject],
        spaceLinks: [{ projectId: 'prj_remote', backendId: 'backend_team', spaceId: 'space_site' }],
        cursor: 1,
    };
    const remoteCommand = vi.fn(remoteBase.command.bind(remoteBase));
    const localCommand = vi.fn(localTransport.command.bind(localTransport));
    const localWrapped = overrideTransport(localTransport, { command: localCommand });
    const remoteWrapped = overrideTransport(remoteBase, {
        isLocal: false,
        getRootSnapshot: async () => remoteSnapshot,
        command: remoteCommand,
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
    const root = new RootStore(localWrapped, {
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
    runInAction(() => root.ui.forProject(uiProject.id).openChat('cht_remote_main'));

    return {
        root,
        uiProjectId: uiProject.id,
        localCommand,
        remoteCommand,
        stop: () => {
            started.stop();
            root.dispose();
        },
    };
}

describe('Ask window with a second device', () => {
    let container: HTMLDivElement;
    let reactRoot: Root;

    beforeEach(() => {
        renderedChats.length = 0;
        container = document.createElement('div');
        document.body.append(container);
        reactRoot = createRoot(container);
    });

    afterEach(() => {
        act(() => reactRoot.unmount());
        container.remove();
        alwaysShowInfo.setEnabled(false);
        vi.restoreAllMocks();
    });

    it.each([
        ['with a local project', true],
        ['without a local project', false],
    ])(
        'opens a remote Ask chat in the floating window instead of showing Chat unavailable (%s)',
        async (_label, withLocalProject) => {
            const setup = await setupMultiDeviceSpace({ withLocalProject });
            try {
                const side = sideChatsOf(setup.uiProjectId);
                act(() => {
                    side.tabs = [];
                    side.selected = undefined;
                    side.setDocked(false);
                    side.add('cht_remote_ask');
                });

                await act(async () =>
                    reactRoot.render(
                        <RootStoreProvider value={setup.root}>
                            <FloatingSideChats />
                        </RootStoreProvider>
                    )
                );

                expect(container.textContent).not.toContain('Chat unavailable');
                expect(container.querySelector('[data-chat-view="cht_remote_ask"]')?.textContent).toBe(
                    'Remote Ask question'
                );
                expect(
                    container.querySelector('[data-chat-view="cht_remote_ask"]')?.getAttribute('data-project-id')
                ).toBe('prj_remote');
            } finally {
                setup.stop();
            }
        }
    );

    it.each([
        ['with a local project', true],
        ['without a local project', false],
    ])(
        'sends from an empty floating Ask on a second device with that device native projectId (%s)',
        async (_label, withLocalProject) => {
            const setup = await setupMultiDeviceSpace({ withLocalProject });
            try {
                const side = sideChatsOf(setup.uiProjectId);
                act(() => {
                    side.tabs = [];
                    side.selected = undefined;
                    side.setDocked(false);
                    side.visible = true;
                });

                await act(async () =>
                    reactRoot.render(
                        <RootStoreProvider value={setup.root}>
                            <FloatingSideChats />
                        </RootStoreProvider>
                    )
                );

                const input = container.querySelector<HTMLElement & { editor: Editor }>('[contenteditable="true"]')!;
                expect(input).toBeTruthy();
                await act(async () => {
                    input.editor.commands.insertContent('Question for remote device');
                    input.dispatchEvent(
                        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
                    );
                });

                await vi.waitFor(() =>
                    expect(
                        setup.remoteCommand.mock.calls.some(
                            ([input]) => input.type === 'chat.create' && input.projectId === 'prj_remote'
                        )
                    ).toBe(true)
                );
                expect(setup.localCommand.mock.calls.some(([input]) => input.type === 'chat.create')).toBe(false);
            } finally {
                setup.stop();
            }
        }
    );

    it('resolves Ask tabs from two devices in the same Space with their own titles, projects and transports', async () => {
        const setup = await setupMultiDeviceSpace({ withLocalProject: true });
        try {
            const side = sideChatsOf(setup.uiProjectId);
            act(() => {
                side.tabs = [];
                side.selected = undefined;
                side.setDocked(false);
                side.add('cht_local_ask');
                side.add('cht_remote_ask');
            });

            await act(async () =>
                reactRoot.render(
                    <RootStoreProvider value={setup.root}>
                        <FloatingSideChats />
                    </RootStoreProvider>
                )
            );

            const tabs = [...container.querySelectorAll('[role="tab"]')].map(tab => tab.textContent);
            expect(tabs).toEqual(['Local Ask question', 'Remote Ask question']);
            expect(container.querySelector('[data-chat-view="cht_remote_ask"]')?.getAttribute('data-project-id')).toBe(
                'prj_remote'
            );
            expect(renderedChats.at(-1)?.transport.isLocal).toBe(false);

            // Switch to the local Ask tab while the main chat stays on the remote device.
            await act(async () => side.select('cht_local_ask'));
            expect(container.querySelector('[data-chat-view="cht_local_ask"]')?.getAttribute('data-project-id')).toBe(
                FIXTURE_PROJECT_ID
            );
            expect(renderedChats.at(-1)?.transport.isLocal).not.toBe(false);
        } finally {
            setup.stop();
        }
    });

    it('stays fail-closed when the active device is offline instead of falling back to the local project', async () => {
        const setup = await setupMultiDeviceSpace({ withLocalProject: true });
        try {
            const side = sideChatsOf(setup.uiProjectId);
            act(() => {
                side.tabs = [];
                side.selected = undefined;
                side.setDocked(false);
                side.visible = true;
                setup.root.applyWorkspaceStatus({ daemonId: 'enrolled:team:machine_build', status: 'offline' });
            });

            await act(async () =>
                reactRoot.render(
                    <RootStoreProvider value={setup.root}>
                        <FloatingSideChats />
                    </RootStoreProvider>
                )
            );

            expect(container.textContent).toContain('This remote machine is offline');
            expect(container.querySelector('button')?.textContent).toContain('Retry');
            expect(container.querySelector('[contenteditable="true"]')).toBeNull();
        } finally {
            setup.stop();
        }
    });

    it('remembers info tab when docking floating Ask in a remote-only Space with alwaysShowInfo enabled', async () => {
        alwaysShowInfo.setEnabled(true);
        const setup = await setupMultiDeviceSpace({ withLocalProject: false });
        try {
            const ui = setup.root.ui.forProject(setup.uiProjectId);
            const side = sideChatsOf(setup.uiProjectId);
            act(() => {
                ui.closeSidePanel();
                side.tabs = [];
                side.selected = undefined;
                side.setDocked(false);
                side.add('cht_remote_ask');
            });

            await act(async () =>
                reactRoot.render(
                    <RootStoreProvider value={setup.root}>
                        <FloatingSideChats />
                    </RootStoreProvider>
                )
            );

            const dockButton = container.querySelector<HTMLButtonElement>('button[aria-label="Dock Ask"]')!;
            await act(async () => dockButton.click());
            expect(side.previousPanelTab).toBe('info');
        } finally {
            setup.stop();
        }
    });

    it('renders docked SideChatsView tabs across two devices without showing Chat unavailable', async () => {
        const setup = await setupMultiDeviceSpace({ withLocalProject: true });
        try {
            const side = sideChatsOf(setup.uiProjectId);
            act(() => {
                side.tabs = [];
                side.selected = undefined;
                side.setDocked(true);
                side.add('cht_local_ask');
                side.add('cht_remote_ask');
            });

            await act(async () =>
                reactRoot.render(
                    <RootStoreProvider value={setup.root}>
                        <SideChatsView docked onDock={() => {}} onClose={() => {}} />
                    </RootStoreProvider>
                )
            );

            const tabs = [...container.querySelectorAll('[role="tab"]')].map(tab => tab.textContent);
            expect(tabs).toEqual(['Local Ask question', 'Remote Ask question']);
            expect(container.querySelector('[data-chat-view="cht_remote_ask"]')?.getAttribute('data-project-id')).toBe(
                'prj_remote'
            );
        } finally {
            setup.stop();
        }
    });
});
