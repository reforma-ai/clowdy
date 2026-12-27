// @vitest-environment happy-dom
import { runInAction } from 'mobx';
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { RootStore, RootStoreProvider } from '../../stores';
import { Backends } from '../backends/backendsStore';
import { fixtureBackends } from '../backends/fixtureBackends';
import { BrowserPreview, PREVIEW_HEIGHT, PREVIEW_WIDTH } from './BrowserPreview';
import { browserPreviewRoute } from './browserPreviewRoute';

import type { BackendMachineView, Project, RootSnapshot } from '@clowdy/protocol';
import type { BackendConnection, BackendsBridge, BackendWorkspaceBinding } from '../../bridge/backends';
import type { BrowserCommand, BrowserState, BrowserTabState } from '../../bridge/browser';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const watcher = vi.hoisted(() => ({
    report: undefined as
        | ((bounds: { x: number; y: number; width: number; height: number } | null, covered: boolean) => void)
        | undefined,
    overlays: undefined as string | undefined,
}));

vi.mock('./browserBounds', () => ({
    watchBrowserBounds: (
        _host: HTMLElement,
        send: NonNullable<typeof watcher.report>,
        options?: { overlays?: string }
    ) => {
        watcher.report = send;
        watcher.overlays = options?.overlays;
        return () => {
            watcher.report = undefined;
        };
    },
}));

// The babel plugin that makes the app's components observers does not run under Vitest.
const Preview = observer(BrowserPreview);

const memory = () => {
    const data = new Map<string, string>();
    return {
        getItem: (key: string) => data.get(key) ?? null,
        setItem: (key: string, value: string) => void data.set(key, value),
        removeItem: (key: string) => void data.delete(key),
    };
};

const page = (control?: BrowserTabState['control'], id = 'agent-tab'): BrowserTabState => ({
    id,
    title: 'Fixture',
    url: 'http://127.0.0.1:4000/fixture',
    loading: false,
    canGoBack: false,
    canGoForward: false,
    error: null,
    ...(control && { control }),
});

let container: HTMLDivElement;
let root: Root;
let store: RootStore;
let state: BrowserState;
let push: (state: BrowserState) => void;
let command: ReturnType<typeof vi.fn>;

const settle = () =>
    act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
    });
const card = () => container.querySelector<HTMLElement>('[data-browser-preview]');
const button = (name: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
const ui = () => store.ui.forProject(store.selectedProjectId!);
const sent = () => command.mock.calls.map(([value]) => value as BrowserCommand);
const report = (bounds: { x: number; y: number; width: number; height: number } | null) =>
    act(async () => watcher.report?.(bounds, false));
const update = (next: BrowserState) =>
    act(async () => {
        state = next;
        push(next);
    });

function install(bridge: Record<string, unknown> = {}) {
    Object.defineProperty(window, 'desktop', {
        configurable: true,
        value: {
            browser: {
                compactPreview: true,
                command,
                onState: (listener: typeof push) => {
                    push = listener;
                    return () => undefined;
                },
                ...bridge,
            },
        },
    });
}

beforeEach(async () => {
    browserPreviewRoute.reset();
    state = { selectedId: 'agent-tab', tabs: [page({ phase: 'active' })] };
    push = () => undefined;
    command = vi.fn(async (value: BrowserCommand) => {
        if (value.type === 'agentPause')
            state = { ...state, tabs: state.tabs.map(tab => ({ ...tab, control: { phase: 'paused' } })) };
        if (value.type === 'agentResume')
            state = { ...state, tabs: state.tabs.map(tab => ({ ...tab, control: { phase: 'active' } })) };
        return state;
    });
    install();
    store = new RootStore(new FixtureTransport(), { storage: memory() });
    await store.load();
    await settle();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() =>
        root.render(
            <RootStoreProvider value={store}>
                <Preview />
            </RootStoreProvider>
        )
    );
    await settle();
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    store.dispose();
    delete (window as { desktop?: unknown }).desktop;
    watcher.report = undefined;
    browserPreviewRoute.reset();
});

const pageFrame = () => card()!.querySelector<HTMLElement>('[class*="page"]')!;
const remount = async () => {
    act(() => root.unmount());
    root = createRoot(container);
    act(() =>
        root.render(
            <RootStoreProvider value={store}>
                <Preview />
            </RootStoreProvider>
        )
    );
    await settle();
};

describe('the compact browser preview', () => {
    it('shows the page an agent controls, small, and places it as a preview', async () => {
        expect(card()).not.toBeNull();
        const stage = card()!.firstElementChild as HTMLElement;
        expect([PREVIEW_WIDTH, PREVIEW_HEIGHT]).toEqual([144, 90]);
        expect(stage.style.minWidth).toBe('144px');
        expect(stage.style.alignSelf).toBe('stretch');
        expect(stage.style.aspectRatio).toBe('144 / 90');
        expect(pageFrame().style.width).toBe('100%');
        expect(pageFrame().style.height).toBe('100%');
        expect(card()!.querySelector('[role="status"]')?.textContent).toBe('Agent working');
        expect(button('Agent working')?.querySelector('svg')).not.toBeNull();
        // The app's find bar opens in this corner, and hides the page where it meets it.
        expect(watcher.overlays).toBe('[role="search"]');
        await report({ x: 900, y: 60, width: 144, height: 90 });
        expect(sent()).toContainEqual({
            type: 'bounds',
            bounds: { x: 900, y: 60, width: 144, height: 90 },
            preview: true,
            previewTabId: 'agent-tab',
        });
        // A page that must be hidden (a menu over it, a minimized or hidden window) is hidden, with no preview flag.
        await report(null);
        expect(sent().at(-1)).toEqual({ type: 'bounds', bounds: null });
    });

    it('keeps a newer state event when the initial request resolves late', async () => {
        act(() => root.unmount());
        let resolveState!: (value: BrowserState) => void;
        command.mockImplementationOnce(
            () =>
                new Promise<BrowserState>(resolve => {
                    resolveState = resolve;
                })
        );
        root = createRoot(container);
        act(() =>
            root.render(
                <RootStoreProvider value={store}>
                    <Preview />
                </RootStoreProvider>
            )
        );
        await update({ selectedId: 'agent-tab', tabs: [page()] });
        await act(async () => resolveState({ selectedId: 'agent-tab', tabs: [page({ phase: 'active' })] }));
        expect(card()).toBeNull();
    });

    it('shows nothing for a tab the agent does not control, and nothing in a shell that cannot scale the page', async () => {
        await update({ selectedId: 'agent-tab', tabs: [page()] });
        expect(card()).toBeNull();
        await update({ selectedId: 'agent-tab', tabs: [page({ phase: 'active' })] });
        expect(card()).not.toBeNull();

        act(() => root.unmount());
        install({ compactPreview: undefined });
        root = createRoot(container);
        act(() =>
            root.render(
                <RootStoreProvider value={store}>
                    <Preview />
                </RootStoreProvider>
            )
        );
        await settle();
        expect(card()).toBeNull();
    });

    it('expands into the browser panel on the same tab, without loading it again, and comes back when the panel closes', async () => {
        await report({ x: 900, y: 60, width: 144, height: 90 });
        command.mockClear();
        act(() => button('Show in the browser panel')!.click());
        await settle();
        expect(ui().sidePanelOpen).toBe(true);
        expect(ui().sidePanelTab).toBe('browser');
        // The panel takes the page over: the preview lets it go, and changes nothing about the tab.
        expect(card()).toBeNull();
        expect(sent()).toEqual([{ type: 'bounds', bounds: null }]);
        for (const type of ['select', 'new', 'navigate', 'reload', 'revealOrOpen', 'close', 'agentPause'])
            expect(sent().some(value => value.type === type)).toBe(false);

        act(() => ui().closeSidePanel());
        await settle();
        expect(card()).not.toBeNull();
        expect(sent().some(value => value.type === 'select')).toBe(false);

        // Another tab of the panel on show is not the browser: the preview stays.
        act(() => ui().openSidePanelTab('files'));
        await settle();
        expect(card()).not.toBeNull();
    });

    it('expands from its status too', async () => {
        act(() => button('Agent working')!.click());
        await settle();
        expect(ui().sidePanelTab).toBe('browser');
        expect(card()).toBeNull();
    });

    it('brings the agent page back to the preview after browsing another tab in the panel', async () => {
        act(() => ui().openSidePanelTab('browser'));
        await settle();
        state = { selectedId: 'user-tab', tabs: [page(undefined, 'user-tab'), page({ phase: 'active' })] };

        act(() => ui().closeSidePanel());
        await settle();
        const bounds = { x: 900, y: 60, width: 144, height: 90 };
        await report(bounds);
        expect(card()).not.toBeNull();
        expect(sent().at(-1)).toEqual({ type: 'bounds', bounds, preview: true, previewTabId: 'agent-tab' });
        expect(sent().some(value => value.type === 'select')).toBe(false);

        act(() => button('Show in the browser panel')!.click());
        expect(sent()).toContainEqual({ type: 'select', id: 'agent-tab' });
        expect(ui().sidePanelTab).toBe('browser');
    });

    it('keeps the preview ready while the agent tab is selected and reveals it when another tab is selected', async () => {
        install({ independentPreview: true });
        await remount();
        act(() => ui().openSidePanelTab('browser'));
        await settle();
        expect(card()?.getAttribute('aria-hidden')).toBe('true');
        const bounds = { x: 400, y: 60, width: 144, height: 90 };
        await report(bounds);
        expect(sent().at(-1)).toEqual({ type: 'previewBounds', bounds, tabId: 'agent-tab', whenUnselected: true });
        command.mockClear();

        const tabs = [page(undefined, 'user-tab'), page({ phase: 'active' })];
        await update({ selectedId: 'user-tab', tabs });
        expect(card()?.getAttribute('aria-hidden')).toBeNull();
        expect(sent()).toEqual([]);
        expect(ui().sidePanelTab).toBe('browser');

        act(() => button('Show in the browser panel')!.click());
        expect(sent()).toEqual([{ type: 'select', id: 'agent-tab' }]);
        await update({ selectedId: 'agent-tab', tabs });
        expect(card()?.getAttribute('aria-hidden')).toBe('true');
    });

    it.each([false, true])(
        'restores a minimized preview after opening the panel (independent: %s)',
        async independent => {
            if (independent) {
                install({ independentPreview: true });
                await remount();
            }
            expect(button('Pause')).toBeNull();
            expect(button('Resume')).toBeNull();
            command.mockClear();
            await act(async () => button('Minimize preview')!.click());
            await settle();
            expect(card()).toBeNull();
            // Clearing native bounds keeps the existing visibility guard in force.
            expect(sent()).toEqual([{ type: independent ? 'previewBounds' : 'bounds', bounds: null }]);
            await update({ ...state, tabs: [page({ phase: 'paused' })] });
            await update({ ...state, tabs: [page({ phase: 'active' })] });
            expect(card()).toBeNull();
            act(() => ui().openSidePanelTab('browser'));
            await settle();
            expect(state.selectedId).toBe('agent-tab');
            act(() => ui().closeSidePanel());
            await settle();
            expect(card()).not.toBeNull();
            expect(
                sent().every(
                    value => value.type === 'bounds' || value.type === 'previewBounds' || value.type === 'state'
                )
            ).toBe(true);
        }
    );

    it('moves the single preview into Info and returns to floating when its dock leaves', async () => {
        const dock = document.createElement('div');
        dock.setAttribute('data-browser-preview-dock', '');
        await act(async () => document.body.append(dock));
        await settle();
        expect(document.querySelectorAll('[data-browser-preview]')).toHaveLength(1);
        expect(dock.querySelector('[data-browser-preview]')?.hasAttribute('data-docked')).toBe(true);
        command.mockClear();
        await act(async () => dock.remove());
        await settle();
        expect(card()).not.toBeNull();
        expect(document.querySelectorAll('[data-browser-preview]')).toHaveLength(1);
        expect(sent()).toEqual([{ type: 'bounds', bounds: null }]);
    });

    it('hides a stopped tab without pausing anything', async () => {
        await update({ selectedId: 'agent-tab', tabs: [page({ phase: 'handed_off' })] });
        expect(button('Pause')).toBeNull();
        command.mockClear();
        await act(async () => button('Minimize preview')!.click());
        await settle();
        expect(card()).toBeNull();
        expect(sent().some(value => value.type === 'agentPause')).toBe(false);
    });

    it('belongs to the project on show', async () => {
        const projects = [...store.projects.values()];
        expect(projects.length).toBeGreaterThan(1);
        const first = store.selectedProjectId!;
        const other = projects.find(project => project.id !== first)!;
        // Hidden in this project.
        await update({ selectedId: 'agent-tab', tabs: [page({ phase: 'paused' })] });
        await act(async () => button('Minimize preview')!.click());
        await settle();
        expect(card()).toBeNull();

        // Another project asks for its own state, and a hidden preview of the first does not hide its own.
        command.mockClear();
        state = { selectedId: 'other-tab', tabs: [page({ phase: 'paused' }, 'other-tab')] };
        act(() => store.selectProject(other.id, { instant: true }));
        await settle();
        expect(sent()).toContainEqual({ type: 'state' });
        expect(card()).not.toBeNull();
        // The bounds sent are only ever for the shown project's selected page: no command names a tab or another space.
        expect(sent().every(value => value.type === 'state' || value.type === 'bounds')).toBe(true);
    });

    it('shows the appropriate status chip as control changes', async () => {
        const statuses: Array<[NonNullable<BrowserTabState['control']>['phase'], string, string]> = [
            ['active', 'Agent working', 'neutral'],
            ['paused', 'Paused', 'warning'],
            ['handed_off', 'Your turn', 'warning'],
            ['isolated', 'Isolated', 'neutral'],
        ];
        for (const [phase, label, tone] of statuses) {
            await update({ selectedId: 'agent-tab', tabs: [page({ phase })] });
            const status = card()!.querySelector<HTMLButtonElement>('button:has([role="status"])');
            expect(status?.querySelector('[role="status"]')?.textContent).toBe(label);
            expect(status?.getAttribute('data-tone')).toBe(tone);
        }
    });

    it('keeps the shape the page has in the panel, or its chosen size, instead of a strip in a wide box', async () => {
        // A tall, narrow panel: the page keeps that shape, fitted into 144 by 90.
        browserPreviewRoute.setPanelArea({ width: 596, height: 771 });
        await remount();
        expect(pageFrame().style.width).toBe('70px');
        expect(pageFrame().style.height).toBe('90px');
        // A wide one fills the card at the page's aspect ratio.
        // (The app's components observe it; here a new state draws the card again.)
        act(() => browserPreviewRoute.setPanelArea({ width: 1600, height: 600 }));
        await update({ ...state });
        expect((card()!.firstElementChild as HTMLElement).style.aspectRatio).toBe('144 / 54');
        expect(pageFrame().style.width).toBe('100%');
        expect(pageFrame().style.height).toBe('100%');
        // A size chosen for the tab wins over the panel's.
        await update({
            selectedId: 'agent-tab',
            tabs: [
                {
                    ...page({ phase: 'active' }),
                    viewport: { width: 390, height: 844, mobile: true, deviceScaleFactor: 3 },
                },
            ],
        });
        expect(pageFrame().style.width).toBe('42px');
        expect(pageFrame().style.height).toBe('90px');
        // The room stays 144 by 90; the page sits in the middle of it.
        expect((card()!.firstElementChild as HTMLElement).style.width).toBe('144px');
    });

    it('stretches the docked preview to 100% width for un-emulated pages and preserves aspect ratio for mobile viewports', async () => {
        const dock = document.createElement('div');
        dock.setAttribute('data-browser-preview-dock', '');
        await act(async () => document.body.append(dock));
        await settle();

        const dockedCard = dock.querySelector<HTMLElement>('[data-browser-preview]')!;
        const header = dockedCard.firstElementChild as HTMLElement;
        const stage = dockedCard.lastElementChild as HTMLElement;
        const pageEl = dockedCard.querySelector<HTMLElement>('[class*="page"]')!;

        // Tall panel area: stage clamps to 16:10 (1.6) and the page fills 100% width and height.
        act(() => browserPreviewRoute.setPanelArea({ width: 596, height: 771 }));
        await update({ ...state });
        expect(stage.style.width).toBe('');
        expect(parseFloat(stage.style.aspectRatio)).toBeCloseTo(1.6, 4);
        expect(pageEl.style.width).toBe('100%');
        expect(pageEl.style.height).toBe('100%');
        expect(header.firstElementChild?.firstElementChild?.textContent).toBe('Browser');
        expect(header.querySelector('[role="status"]')?.textContent).toBe('Agent working');
        expect(header.querySelector('[aria-label="Agent working"] svg')).not.toBeNull();
        expect([...header.querySelectorAll('button')].map(button => button.getAttribute('aria-label'))).toEqual([
            'Agent working',
            'Expand preview',
            'Collapse preview',
        ]);

        await report({ x: 600, y: 500, width: 372, height: 220 });
        expect(sent().at(-1)).toEqual({
            type: 'bounds',
            bounds: { x: 600, y: 500, width: 372, height: 220 },
            preview: true,
            previewTabId: 'agent-tab',
            previewFillWidth: true,
        });

        // Wide panel area: stage adopts the wider aspect ratio so there are no vertical bars.
        act(() => browserPreviewRoute.setPanelArea({ width: 1600, height: 600 }));
        await update({ ...state });
        expect(parseFloat(stage.style.aspectRatio)).toBeCloseTo(1600 / 600, 4);

        // Emulated mobile viewport keeps its device aspect ratio inside the wide stage.
        await update({
            selectedId: 'agent-tab',
            tabs: [
                {
                    ...page({ phase: 'active' }),
                    viewport: { width: 390, height: 844, mobile: true, deviceScaleFactor: 3 },
                },
            ],
        });
        expect(pageEl.style.height).toBe('100%');
        expect(pageEl.style.maxWidth).toBe('100%');
        expect(pageEl.style.maxHeight).toBe('844px');
        expect(pageEl.style.aspectRatio).toBe('390 / 844');

        await act(async () => dock.remove());
        await settle();
    });

    it.each([
        ['with a local project', true],
        ['without a local project', false],
    ])('shows the agent preview in a Space on a second device (%s)', async (_label, withLocalProject) => {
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
                id: 'cht_remote_1',
                projectId: 'prj_remote',
                folderId: 'fld_remote',
                title: 'Remote chat',
                mode: 'default',
                createdAt: 200,
                updatedAt: 200,
            },
        ];
        const remoteSnapshot: RootSnapshot = {
            home: '/home/build',
            projects: [remoteProject],
            spaceLinks: [{ projectId: 'prj_remote', backendId: 'backend_team', spaceId: 'space_site' }],
            cursor: 1,
        };
        const remoteTransport = overrideTransport(new FixtureTransport({ data: remoteData }), {
            isLocal: false,
            getRootSnapshot: async () => remoteSnapshot,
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
                if (method === 'GET' && path === '/v1/machines')
                    return { ok: true, status: 200, body: [remoteMachine] };
                if (method === 'GET' && path === '/v1/teams')
                    return { ok: true, status: 200, body: [{ id: 'team_design', name: 'Design team' }] };
                return { ok: false, status: 404, error: { code: 'not_found', message: 'Not found' } };
            }) as BackendsBridge['request'],
        };
        const backends = new Backends();
        const remoteRoot = new RootStore(localTransport, {
            storage: memory(),
            backends,
            ensureWorkspace: async ({ connectionId, machineId }): Promise<BackendWorkspaceBinding> => ({
                daemonId: `enrolled:${connectionId}:${machineId}`,
                url: 'http://127.0.0.1:49999',
                token: 'tok',
                status: 'connected',
            }),
            createEnrolledTransport: () => remoteTransport,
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
                    links: withLocalProject
                        ? [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }]
                        : [],
                };
            });
            await remoteRoot.load();
            if (!withLocalProject) {
                runInAction(() => {
                    remoteRoot.sharedSpaces = [
                        {
                            connection: backends.connectionOf('team')!,
                            space: { id: 'space_site', name: 'Remote Site', teamId: 'team_design' },
                        },
                    ];
                });
            }
            const uiProject = remoteRoot.navigationProjects.find(
                project => remoteRoot.spaceForUiProject(project.id)?.spaceId === 'space_site'
            )!;
            remoteRoot.selectProject(uiProject.id, { instant: true });
            await vi.waitFor(() =>
                expect(
                    remoteRoot
                        .projectBindings(uiProject.id)
                        .some(binding => !binding.isLocal && binding.state?.status === 'ready')
                ).toBe(true)
            );
            runInAction(() => remoteRoot.ui.forProject(uiProject.id).openChat('cht_remote_1'));

            act(() => root.unmount());
            root = createRoot(container);
            act(() =>
                root.render(
                    <RootStoreProvider value={remoteRoot}>
                        <Preview />
                    </RootStoreProvider>
                )
            );
            await settle();
            expect(card()).not.toBeNull();
        } finally {
            remoteRoot.dispose();
        }
    });
});
