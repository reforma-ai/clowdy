// @vitest-environment happy-dom
import { observable, runInAction } from 'mobx';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { RootStore, RootStoreProvider } from '../../stores';
import { Backends } from '../backends/backendsStore';
import { fixtureBackends } from '../backends/fixtureBackends';
import { openServer } from '../servers/serverActions';
import { SidePanel } from '../sidePanel/SidePanel';
import { BrowserLinks } from './BrowserLinks';
import { onHostedBrowserLink } from './hostedBrowserLinks';

import type { BackendMachineView, HostedBrowserReply, Project, RootSnapshot, ServerInfo } from '@clowdy/protocol';
import type { BackendConnection, BackendsBridge, BackendWorkspaceBinding } from '../../bridge/backends';

const store = vi.hoisted(() => ({ current: undefined as unknown }));

vi.mock('../../stores', async importOriginal => {
    const actual = await importOriginal<typeof import('../../stores')>();
    return {
        ...actual,
        useRootStore: () => (store.current ?? actual.useRootStore()) as ReturnType<typeof actual.useRootStore>,
    };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
    store.current = undefined;
    delete (window as { desktop?: unknown }).desktop;
    vi.restoreAllMocks();
});

it('tells the browser which space the window shows, when it starts and each time it changes', async () => {
    const root = observable({
        selectedProjectId: 'prj_a' as string | undefined,
        hasActivePlace: true,
        panelPlaceBinding: () => ({ isLocal: true, status: 'connected' }),
        ui: { hasPanelTab: () => true, forProject: () => ({ chatId: null, openSidePanelTab: () => undefined }) },
    });
    const command = vi.fn(async () => ({ tabs: [], selectedId: null as string | null }));
    store.current = root;
    (window as { desktop?: unknown }).desktop = {
        browser: {
            command,
            setLinkDestinations: vi.fn(async () => undefined),
            setActiveChat: vi.fn(async () => undefined),
            onOpenLink: () => () => undefined,
            onControlRequested: () => () => undefined,
        },
    };
    const container = document.createElement('div');
    document.body.append(container);
    const tree = createRoot(container);

    await act(async () => tree.render(<BrowserLinks />));
    await act(async () => runInAction(() => (root.selectedProjectId = 'prj_b')));
    await act(async () => runInAction(() => (root.selectedProjectId = undefined)));

    expect(command.mock.calls).toEqual([
        [{ type: 'space', space: 'prj_a' }],
        [{ type: 'space', space: 'prj_b' }],
        [{ type: 'space', space: null }],
    ]);
    await act(async () => tree.unmount());
    container.remove();
});

/** A window with the browser bridge and the links it hands over, over a root whose switch the test turns. */
async function mount({ enabled, compactPreview }: { enabled: boolean; compactPreview?: boolean }) {
    const open = vi.fn();
    const openSidePanelTab = vi.fn();
    const panel = observable({ sidePanelOpen: false, sidePanelTab: 'info' });
    const root = observable({
        selectedProjectId: 'prj_a' as string | undefined,
        hasActivePlace: true,
        showsProjectScreen: true,
        get selectedProjectUi() {
            return panel;
        },
        browserSettings: { enabled },
        panelPlaceBinding: () => ({ isLocal: true, status: 'connected' }),
        ui: {
            hasPanelTab: () => root.browserSettings.enabled,
            forProject: () => ({ chatId: 'cht_1', openSidePanelTab, ...panel }),
        },
    });
    const handlers: {
        link?: (url: string) => void;
        control?: (chatId: string) => void;
        shortcut?: (request: { space: string; tabId: string; action: 'reopen'; time: number }) => void;
    } = {};
    const command = vi.fn(async () => ({ tabs: [], selectedId: null as string | null }));
    const setLinkDestinations = vi.fn(async () => undefined);
    store.current = root;
    (window as { desktop?: unknown }).desktop = {
        browser: {
            ...(compactPreview && { compactPreview }),
            command,
            setLinkDestinations,
            setActiveChat: vi.fn(async () => undefined),
            onOpenLink: (handler: (url: string) => void) => {
                handlers.link = handler;
                return () => undefined;
            },
            onPageShortcut: (handler: NonNullable<typeof handlers.shortcut>) => {
                handlers.shortcut = handler;
                return () => undefined;
            },
            onControlRequested: (handler: (chatId: string) => void) => {
                handlers.control = handler;
                return () => undefined;
            },
        },
    };
    vi.spyOn(window, 'open').mockImplementation(open);
    const container = document.createElement('div');
    document.body.append(container);
    const tree = createRoot(container);
    await act(async () => tree.render(<BrowserLinks />));

    return {
        root,
        panel,
        handlers,
        command,
        open,
        openSidePanelTab,
        setLinkDestinations,
        async unmount() {
            await act(async () => tree.unmount());
            container.remove();
        },
    };
}

it('opens a link that main hands over in the browser panel while the built-in browser is on', async () => {
    const view = await mount({ enabled: true });

    expect(view.setLinkDestinations).toHaveBeenLastCalledWith({ web: 'system', local: 'clowdy' });
    view.handlers.link!('https://example.com/');
    expect(view.openSidePanelTab).toHaveBeenCalledWith('browser');
    expect(view.command).toHaveBeenCalledWith({ type: 'new', url: 'https://example.com/' });
    expect(view.open).not.toHaveBeenCalled();
    await view.unmount();
});

it('tells main to send every link to the system browser once the built-in browser is off, and turns that back when it is on', async () => {
    const view = await mount({ enabled: false });
    const { browserPreference } = await import('./browserPreference');
    browserPreference.setWeb('clowdy');

    await act(async () => undefined);
    expect(view.setLinkDestinations).toHaveBeenLastCalledWith({ web: 'system', local: 'system' });
    expect(view.setLinkDestinations).not.toHaveBeenCalledWith({ web: 'clowdy', local: 'clowdy' });
    await act(async () => runInAction(() => (view.root.browserSettings.enabled = true)));
    expect(view.setLinkDestinations).toHaveBeenLastCalledWith({ web: 'clowdy', local: 'clowdy' });
    await act(async () => runInAction(() => (view.root.browserSettings.enabled = false)));
    expect(view.setLinkDestinations).toHaveBeenLastCalledWith({ web: 'system', local: 'system' });
    browserPreference.setWeb('system');
    await view.unmount();
});

it('opens no tab for a link that was on its way when the browser was turned off, and gives it to the system browser', async () => {
    const view = await mount({ enabled: false });

    view.handlers.link!('https://example.com/late');
    expect(view.openSidePanelTab).not.toHaveBeenCalled();
    expect(view.command).not.toHaveBeenCalledWith({ type: 'new', url: 'https://example.com/late' });
    expect(view.open).toHaveBeenCalledExactlyOnceWith('https://example.com/late', '_blank', 'noopener');
    await view.unmount();
});

it('does not reveal the browser panel when an agent asks for control while the browser is off', async () => {
    const view = await mount({ enabled: false });

    view.handlers.control!('cht_1');
    expect(view.openSidePanelTab).not.toHaveBeenCalled();
    await act(async () => runInAction(() => (view.root.browserSettings.enabled = true)));
    view.handlers.control!('cht_1');
    expect(view.openSidePanelTab).toHaveBeenCalledWith('browser');
    await view.unmount();
});

it('gives the main process the link destinations while a space is open, and sends every link out without one', async () => {
    const view = await mount({ enabled: true });

    await act(async () => runInAction(() => (view.root.selectedProjectId = undefined)));
    await view.unmount();

    expect(view.setLinkDestinations.mock.calls).toEqual([
        [{ web: 'system', local: 'clowdy' }],
        [{ web: 'system', local: 'system' }],
        [{ web: 'system', local: 'system' }],
    ]);
});

it('opens the panel for repeat requests when compact preview is unavailable and ignores other chats', async () => {
    const view = await mount({ enabled: true });
    view.handlers.control!('cht_other');
    expect(view.openSidePanelTab).not.toHaveBeenCalled();
    view.handlers.control!('cht_1');
    view.handlers.control!('cht_1');
    expect(view.openSidePanelTab).toHaveBeenCalledTimes(2);
    expect(view.openSidePanelTab).toHaveBeenLastCalledWith('browser');
    await view.unmount();
});

it('leaves the side panel closed on agent control requests when compact preview is enabled', async () => {
    const view = await mount({ enabled: true, compactPreview: true });
    view.handlers.control!('cht_1');
    expect(view.openSidePanelTab).not.toHaveBeenCalled();
    await view.unmount();
});

it('discards native shortcuts after their project changes or their request expires', async () => {
    const view = await mount({ enabled: true });
    view.panel.sidePanelOpen = true;
    view.panel.sidePanelTab = 'browser';
    view.command.mockClear();
    view.handlers.shortcut!({ space: 'other', tabId: 't', action: 'reopen', time: Date.now() });
    view.handlers.shortcut!({ space: 'prj_a', tabId: 't', action: 'reopen', time: Date.now() - 1000 });
    expect(view.command).not.toHaveBeenCalled();
    await view.unmount();
});

it('keeps focus in browser chrome after reopening from a native page', async () => {
    const view = await mount({ enabled: true });
    view.panel.sidePanelOpen = true;
    view.panel.sidePanelTab = 'browser';
    view.command.mockResolvedValue({ tabs: [], selectedId: 't' });
    const chrome = document.createElement('div');
    chrome.dataset.browserToastAnchor = '';
    const address = document.createElement('input');
    chrome.append(address);
    document.body.append(chrome);
    await act(async () => {
        view.handlers.shortcut!({ space: 'prj_a', tabId: 't', action: 'reopen', time: Date.now() });
    });
    expect(view.command).toHaveBeenLastCalledWith({ type: 'reopen', space: 'prj_a' });
    expect(document.activeElement).toBe(address);
    chrome.remove();
    await view.unmount();
});

describe('BrowserLinks with a second device', () => {
    function makeRemoteRoot({
        withLocalProject,
        online = true,
        remoteId = 'prj_remote',
    }: {
        withLocalProject: boolean;
        online?: boolean;
        remoteId?: string;
    }) {
        const localTransport = new FixtureTransport({ data: createFixtureData() });
        const remoteProject: Project = {
            id: remoteId,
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
                id: 'cht_remote_1',
                projectId: remoteId,
                folderId: 'fld_remote',
                title: 'Remote chat',
                mode: 'default',
                createdAt: 200,
                updatedAt: 200,
            },
        ];
        remoteData.runs = [];
        remoteData.tasks = [];
        const remoteSnapshot: RootSnapshot = {
            home: '/home/build',
            projects: [remoteProject],
            spaceLinks: [{ projectId: remoteId, backendId: 'backend_team', spaceId: 'space_site' }],
            cursor: 1,
        };
        const hostedBrowser = vi.fn(async (): Promise<HostedBrowserReply> => ({}));
        const remoteTransport = overrideTransport(new FixtureTransport({ data: remoteData }), {
            isLocal: false,
            getRootSnapshot: async () => remoteSnapshot,
            hostedBrowser,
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
            online,
            lastSeenAt: Date.now(),
            workspace: { access: 'owner' },
        };
        const bridge: BackendsBridge = {
            ...fixtureBackends(),
            list: async () => [connection],
            request: (async ({ method, path }) => {
                if (method === 'GET' && path === '/v1/machines')
                    return { ok: true, status: 200, body: [remoteMachine] };
                if (method === 'GET' && path === '/v1/teams')
                    return { ok: true, status: 200, body: [{ id: 'team_design', name: 'Design team' }] };
                return { ok: false, status: 404, error: { code: 'not_found', message: 'Not found' } };
            }) as BackendsBridge['request'],
        };
        const backends = new Backends();
        const saved = new Map<string, string>();
        const root = new RootStore(localTransport, {
            storage: {
                getItem: key => saved.get(key) ?? null,
                setItem: (key, value) => void saved.set(key, value),
                removeItem: key => void saved.delete(key),
            },
            backends,
            ensureWorkspace: async ({ connectionId, machineId }): Promise<BackendWorkspaceBinding> => ({
                daemonId: `enrolled:${connectionId}:${machineId}`,
                url: 'http://127.0.0.1:49999',
                token: 'tok',
                status: online ? 'connected' : 'offline',
            }),
            createEnrolledTransport: () => remoteTransport,
        });
        return { root, backends, bridge, hostedBrowser };
    }

    async function setupDeviceSpace(opts: { withLocalProject: boolean; online?: boolean; remoteId?: string }) {
        const { root, backends, bridge, hostedBrowser } = makeRemoteRoot(opts);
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
                links: opts.withLocalProject
                    ? [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }]
                    : [],
            };
        });
        await root.load();
        if (!opts.withLocalProject) {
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
        if (opts.online !== false) {
            await vi.waitFor(() =>
                expect(
                    root
                        .projectBindings(uiProject.id)
                        .some(binding => !binding.isLocal && binding.state?.status === 'ready')
                ).toBe(true)
            );
            runInAction(() => root.ui.forProject(uiProject.id).openChat('cht_remote_1'));
        }
        return { root, uiProjectId: uiProject.id, hostedBrowser };
    }

    it.each([
        ['with a local project', true],
        ['without a local project', false],
    ])(
        'delivers a built-in link to the selected hosted Browser and ignores native shortcuts (%s)',
        async (_label, withLocalProject) => {
            const { root, uiProjectId, hostedBrowser } = await setupDeviceSpace({ withLocalProject });
            const handlers: {
                link?: (url: string) => void;
                control?: (chatId: string) => void;
                shortcut?: (request: { space: string; tabId: string; action: 'reopen'; time: number }) => void;
            } = {};
            const command = vi.fn(async () => ({ tabs: [], selectedId: 't-1' as string | null }));
            const setLinkDestinations = vi.fn(async () => undefined);
            const setActiveChat = vi.fn(async () => undefined);
            const open = vi.fn();
            vi.spyOn(window, 'open').mockImplementation(open);
            (window as { desktop?: unknown }).desktop = {
                browser: {
                    command,
                    setLinkDestinations,
                    setActiveChat,
                    onOpenLink: (handler: (url: string) => void) => {
                        handlers.link = handler;
                        return () => undefined;
                    },
                    onPageShortcut: (handler: NonNullable<typeof handlers.shortcut>) => {
                        handlers.shortcut = handler;
                        return () => undefined;
                    },
                    onControlRequested: (handler: (chatId: string) => void) => {
                        handlers.control = handler;
                        return () => undefined;
                    },
                },
            };
            const container = document.createElement('div');
            document.body.append(container);
            const tree = createRoot(container);
            const draw = (showPanel: boolean) =>
                act(async () =>
                    tree.render(
                        <RootStoreProvider value={root}>
                            <BrowserLinks />
                            {showPanel && <SidePanel expanded={false} animateOnMount={false} />}
                        </RootStoreProvider>
                    )
                );
            try {
                await draw(false);
                expect(command).toHaveBeenCalledWith({ type: 'space', space: uiProjectId });
                expect(setLinkDestinations).toHaveBeenLastCalledWith({ web: 'system', local: 'clowdy' });
                expect(setActiveChat).toHaveBeenLastCalledWith('cht_remote_1');

                const url = 'http://localhost:5173/docs';
                handlers.link!(url);
                expect(open).not.toHaveBeenCalled();
                expect(root.ui.forProject(uiProjectId).sidePanelTab).toBe('browser');
                expect(command).not.toHaveBeenCalledWith({ type: 'new', url });
                await draw(true);
                await vi.waitFor(() =>
                    expect(hostedBrowser).toHaveBeenCalledWith(
                        'prj_remote',
                        { action: 'open', sessionId: expect.any(String), url },
                        expect.any(AbortSignal)
                    )
                );

                runInAction(() => root.ui.forProject(uiProjectId).closeSidePanel());
                handlers.control!('cht_remote_1');
                expect(root.ui.forProject(uiProjectId).sidePanelOpen).toBe(true);
                expect(root.ui.forProject(uiProjectId).sidePanelTab).toBe('browser');

                await act(async () => {
                    handlers.shortcut!({ space: uiProjectId, tabId: 't-1', action: 'reopen', time: Date.now() });
                });
                expect(command).not.toHaveBeenCalledWith({ type: 'reopen', space: uiProjectId });
            } finally {
                await act(async () => tree.unmount());
                container.remove();
                root.dispose();
            }
        }
    );

    // A Space that is only on the device has a sidebar ID too long for main, and gets another one when this computer has the Space too.
    it.each([
        ['with a local project', true],
        ['without a local project', false],
    ])(
        'sends links and page shortcuts to the native tabs of the device, never to the local ones (%s)',
        async (_label, withLocalProject) => {
            const { root, uiProjectId, hostedBrowser } = await setupDeviceSpace({ withLocalProject });
            const space = root.projectBindings(uiProjectId).find(binding => !binding.isLocal)!.project.id;
            expect(space).not.toBe(uiProjectId);
            const target = { daemonId: 'enrolled:team:machine_build', space };
            const handlers: {
                link?: (url: string) => void;
                shortcut?: (request: {
                    space: string;
                    tabId: string;
                    daemonId?: string;
                    action: 'reopen';
                    time: number;
                }) => void;
            } = {};
            const command = vi.fn(async (_command: { type: string }) => ({ tabs: [], selectedId: 'tab' }));
            const deviceCommand = vi.fn(async () => ({ tabs: [], selectedId: 'tab' }));
            const off = () => () => undefined;
            (window as { desktop?: unknown }).desktop = {
                browser: {
                    command,
                    setLinkDestinations: vi.fn(async () => undefined),
                    onFocusAddress: off,
                    onOpenLink: (handler: (url: string) => void) => {
                        handlers.link = handler;
                        return () => undefined;
                    },
                    onPageShortcut: (handler: NonNullable<typeof handlers.shortcut>) => {
                        handlers.shortcut = handler;
                        return () => undefined;
                    },
                    device: {
                        open: vi.fn(async () => 'native'),
                        command: deviceCommand,
                        annotation: async () => ({ active: false }),
                        onAnnotationResult: off,
                        freeze: async () => null,
                        onState: off,
                        onRouteChanged: off,
                    },
                },
            };
            const container = document.createElement('div');
            document.body.append(container);
            const tree = createRoot(container);
            try {
                const draw = (showPanel: boolean) =>
                    act(async () =>
                        tree.render(
                            <RootStoreProvider value={root}>
                                <BrowserLinks />
                                {showPanel && <SidePanel expanded={false} animateOnMount={false} />}
                            </RootStoreProvider>
                        )
                    );
                await draw(false);
                const url = 'http://localhost:5173/docs';
                await act(async () => handlers.link!(url));
                await draw(true);
                await vi.waitFor(() => expect(deviceCommand).toHaveBeenCalledWith(target, { type: 'new', url }));

                const request = { space, tabId: 'tab', action: 'reopen' as const };
                const reopen = { type: 'reopen', space };
                // A shortcut of a local tab that was still on its way.
                await act(async () => handlers.shortcut!({ ...request, time: Date.now() }));
                expect(deviceCommand).not.toHaveBeenCalledWith(target, reopen);
                await act(async () => handlers.shortcut!({ ...request, daemonId: target.daemonId, time: Date.now() }));
                expect(deviceCommand).toHaveBeenCalledWith(target, reopen);
                expect(command.mock.calls.map(([{ type }]) => type)).toEqual(['space']);
                expect(hostedBrowser).not.toHaveBeenCalled();
            } finally {
                await act(async () => tree.unmount());
                container.remove();
                root.dispose();
            }
        }
    );

    it('opens a server on its own device when an unrelated project of this computer has the same ID', async () => {
        const remoteId = createFixtureData().projects.find(({ id }) => id !== FIXTURE_PROJECT_ID)!.id;
        const { root, uiProjectId } = await setupDeviceSpace({ withLocalProject: true, remoteId });
        const command = vi.fn(async () => ({ tabs: [], selectedId: null }));
        (window as { desktop?: unknown }).desktop = { browser: { command } };
        const open = vi.spyOn(window, 'open').mockReturnValue(null);
        const opened = vi.fn();
        const daemonId = 'enrolled:team:machine_build';
        const stop = onHostedBrowserLink({ uiProjectId, daemonId, nativeProjectId: remoteId }, opened);
        const binding = root.projectBindings(uiProjectId).find(candidate => candidate.daemonId === daemonId)!;
        const server = (url: string) => ({ kind: 'server', status: 'running', url }) as unknown as ServerInfo;
        const reachable = 'http://192.168.0.10:3000/';
        try {
            for (const transport of [binding.transport, undefined]) {
                opened.mockClear();
                expect(await openServer(root, remoteId, server(reachable), 'browser-new-tab', transport)).toEqual({
                    ok: true,
                });
                expect(opened).toHaveBeenCalledExactlyOnceWith(reachable);
                expect(
                    await openServer(root, remoteId, server('http://localhost:3000/'), 'new-tab', transport)
                ).toMatchObject({ ok: false });
            }
            expect(command).not.toHaveBeenCalled();
            expect(open).not.toHaveBeenCalled();
        } finally {
            stop();
            root.dispose();
        }
    });

    it('stays fail-closed when a Space without a local project has no online device', async () => {
        const { root, uiProjectId } = await setupDeviceSpace({ withLocalProject: false, online: false });
        const handlers: { link?: (url: string) => void } = {};
        const command = vi.fn(async () => ({ tabs: [], selectedId: null as string | null }));
        const setLinkDestinations = vi.fn(async () => undefined);
        const setActiveChat = vi.fn(async () => undefined);
        const open = vi.fn();
        vi.spyOn(window, 'open').mockImplementation(open);
        (window as { desktop?: unknown }).desktop = {
            browser: {
                command,
                setLinkDestinations,
                setActiveChat,
                onOpenLink: (handler: (url: string) => void) => {
                    handlers.link = handler;
                    return () => undefined;
                },
            },
        };
        const container = document.createElement('div');
        document.body.append(container);
        const tree = createRoot(container);
        try {
            await act(async () =>
                tree.render(
                    <RootStoreProvider value={root}>
                        <BrowserLinks />
                    </RootStoreProvider>
                )
            );
            expect(root.selectedProjectId).toBe(uiProjectId);
            expect(root.hasActivePlace).toBe(false);
            expect(command).toHaveBeenLastCalledWith({ type: 'space', space: null });
            expect(setLinkDestinations).toHaveBeenLastCalledWith({ web: 'system', local: 'system' });
            expect(setActiveChat).toHaveBeenLastCalledWith(null);
            handlers.link!('https://example.com/offline');
            expect(open).not.toHaveBeenCalled();
            expect(command).not.toHaveBeenCalledWith({ type: 'new', url: 'https://example.com/offline' });
        } finally {
            await act(async () => tree.unmount());
            container.remove();
            root.dispose();
        }
    });

    it('reports exact routed-device panel context (place + matching chatId) and clears on worktree mismatch, draft, or unmount', async () => {
        const { root, uiProjectId } = await setupDeviceSpace({
            withLocalProject: false,
            online: true,
        });
        const binding = root.panelPlaceBinding(uiProjectId)!;
        const remoteDaemonId = binding.daemonId;
        const remoteId = binding.project.id;
        const remoteFolder = binding.project.folders[0]!;
        const setActiveChat = vi.fn(async () => undefined);
        const setPanelContext = vi.fn(async () => undefined);
        (window as { desktop?: unknown }).desktop = {
            browser: {
                command: vi.fn(async () => ({ tabs: [], selectedId: null as string | null })),
                setLinkDestinations: vi.fn(async () => undefined),
                setActiveChat,
                setPanelContext,
                onOpenLink: () => () => undefined,
            },
        };
        const container = document.createElement('div');
        document.body.append(container);
        const tree = createRoot(container);
        try {
            await act(async () =>
                tree.render(
                    <RootStoreProvider value={root}>
                        <BrowserLinks />
                    </RootStoreProvider>
                )
            );
            expect(setActiveChat).toHaveBeenLastCalledWith('cht_remote_1');
            expect(setPanelContext).toHaveBeenLastCalledWith({
                daemonId: remoteDaemonId,
                projectId: remoteId,
                place: { folderId: remoteFolder.id },
                chatId: 'cht_remote_1',
            });

            // Switching the side panel to a different worktree keeps the panel's worktree place while omitting chatId.
            await act(async () => {
                root.ui.forProject(uiProjectId).setSidePanelPlace({
                    folder: remoteFolder,
                    workspace: {
                        id: 'wsp_other',
                        folderId: remoteFolder.id,
                        path: '/remote/worktrees/other',
                        managed: true,
                        ready: true,
                    },
                });
            });
            expect(setPanelContext).toHaveBeenLastCalledWith({
                daemonId: remoteDaemonId,
                projectId: remoteId,
                place: { folderId: remoteFolder.id, workspaceId: 'wsp_other' },
            });

            // Opening a draft omits chatId even on the matching folder.
            await act(async () => {
                root.ui.forProject(uiProjectId).setSidePanelPlace(null);
                root.ui.forProject(uiProjectId).openDraft();
            });
            expect(setPanelContext).toHaveBeenLastCalledWith({
                daemonId: remoteDaemonId,
                projectId: remoteId,
                place: { folderId: remoteFolder.id },
            });
        } finally {
            await act(async () => tree.unmount());
            expect(setPanelContext).toHaveBeenLastCalledWith(null);
            container.remove();
            root.dispose();
        }
    });
});
