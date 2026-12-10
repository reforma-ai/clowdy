// @vitest-environment happy-dom
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { BrowserPreview, PREVIEW_HEIGHT, PREVIEW_WIDTH } from './BrowserPreview';

import type { BrowserCommand, BrowserState, BrowserTabState } from '../../../shared/browser';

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
});

describe('the compact browser preview', () => {
    it('shows the page an agent controls, small, and places it as a preview', async () => {
        expect(card()).not.toBeNull();
        const host = card()!.firstElementChild as HTMLElement;
        expect([PREVIEW_WIDTH, PREVIEW_HEIGHT]).toEqual([144, 90]);
        expect(host.style.width).toBe('144px');
        expect(host.style.height).toBe('90px');
        expect(card()!.querySelector('[role="status"]')?.textContent).toBe('Agent is working');
        // The app's find bar opens in this corner, and hides the page where it meets it.
        expect(watcher.overlays).toBe('[role="search"]');
        await report({ x: 900, y: 60, width: 144, height: 90 });
        expect(sent()).toContainEqual({
            type: 'bounds',
            bounds: { x: 900, y: 60, width: 144, height: 90 },
            preview: true,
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
        act(() => card()!.querySelector<HTMLButtonElement>('button[aria-label^="Agent is working"]')!.click());
        await settle();
        expect(ui().sidePanelTab).toBe('browser');
        expect(card()).toBeNull();
    });

    it('pauses and resumes the agent', async () => {
        await act(async () => button('Pause')!.click());
        await settle();
        expect(sent()).toContainEqual({ type: 'agentPause' });
        await update(state);
        expect(card()!.querySelector('[role="status"]')?.textContent).toBe('Paused');
        await act(async () => button('Resume')!.click());
        await settle();
        expect(sent()).toContainEqual({ type: 'agentResume' });
    });

    it('pauses the agent before it hides, and stays when the pause does not take', async () => {
        // The pause fails: the preview stays on screen.
        command.mockImplementationOnce(async () => {
            throw new Error('Browser is unavailable');
        });
        await act(async () => button('Pause and hide')!.click());
        await settle();
        expect(card()).not.toBeNull();

        // The pause is answered, but the agent still works: the preview stays.
        command.mockImplementationOnce(async () => state);
        await act(async () => button('Pause and hide')!.click());
        await settle();
        expect(card()).not.toBeNull();

        // The pause takes: then the preview goes, and lets the page go.
        command.mockClear();
        await act(async () => button('Pause and hide')!.click());
        await settle();
        expect(sent()[0]).toEqual({ type: 'agentPause' });
        expect(card()).toBeNull();
        expect(sent().at(-1)).toEqual({ type: 'bounds', bounds: null });

        // Paused, it stays hidden; when the agent works again it is back on screen.
        await update({ ...state, tabs: [page({ phase: 'paused' })] });
        expect(card()).toBeNull();
        await update({ ...state, tabs: [page({ phase: 'active' })] });
        expect(card()).not.toBeNull();
    });

    it('hides a stopped tab without pausing anything', async () => {
        await update({ selectedId: 'agent-tab', tabs: [page({ phase: 'handed_off' })] });
        expect(button('Pause')).toBeNull();
        command.mockClear();
        await act(async () => button('Hide')!.click());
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
        await act(async () => button('Hide')!.click());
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
});
