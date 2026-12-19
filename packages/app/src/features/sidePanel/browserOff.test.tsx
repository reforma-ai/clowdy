// @vitest-environment happy-dom
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { alwaysShowInfo } from './alwaysShowInfo';
import { panelOrder } from './panelOrder';
import { SidePanelLayout } from './SidePanelLayout';
import { SidePanelRail } from './SidePanelRail';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The tabs have tests of their own; here the panel only has to say which one it shows.
vi.mock('../files/FilesTab', () => ({ default: () => <p>The files</p> }));
vi.mock('../terminal/TerminalTab', () => ({ default: () => <p>The terminal</p> }));
vi.mock('../tasks', () => ({ Screen: () => <p>The tasks</p> }));
vi.mock('../changes/ChangesTab', () => ({ default: () => <p>The changes</p> }));
vi.mock('../browser/BrowserTab', () => ({ default: () => <p>The browser</p> }));
vi.mock('../chats/InfoTab', () => ({ InfoTab: () => <p>The info</p> }));
// The babel plugin that makes the app's components observers does not run under Vitest.
vi.mock('./SidePanel', async importOriginal => ({
    SidePanel: observer((await importOriginal<typeof import('./SidePanel')>()).SidePanel),
}));

const Layout = observer(SidePanelLayout);
const Rail = observer(SidePanelRail);
const Frame = () => (
    <>
        <Layout>
            <p>The page</p>
        </Layout>
        <Rail />
    </>
);

const memory = () => {
    const data = new Map<string, string>();

    return {
        getItem: (key: string) => data.get(key) ?? null,
        setItem: (key: string, value: string) => void data.set(key, value),
        removeItem: (key: string) => void data.delete(key),
    };
};

let container: HTMLDivElement;
let root: Root;
let store: RootStore;

const settle = () =>
    act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
    });
const rail = () => container.querySelector<HTMLElement>('nav[aria-label="Panel tabs"]');
const railItems = () => [...rail()!.querySelectorAll('button')].map(button => button.textContent);
const panel = () => container.querySelector<HTMLElement>('aside[aria-label="Panel"]');
const ui = () => store.ui.forProject(store.selectedProjectId!);

beforeEach(async () => {
    alwaysShowInfo.setEnabled(false);
    panelOrder.reset();
    store = new RootStore(new FixtureTransport(), { storage: memory() });
    await store.load();
    await settle();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() =>
        root.render(
            <RootStoreProvider value={store}>
                <Frame />
            </RootStoreProvider>
        )
    );
    await settle();
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    store.dispose();
    panelOrder.setHidden([]);
    panelOrder.reset();
});

describe('the side panel while the built-in browser is turned off', () => {
    it('has no Browser item in the rail, and brings it back when the browser is turned on', async () => {
        expect(railItems()).toContain('Browser');
        await act(async () => void (await store.browserSettings.setEnabled(false)));
        expect(railItems()).toEqual(['Info', 'Files', 'Changes', 'Docs', 'Terminal', 'Tasks']);
        await act(async () => void (await store.browserSettings.setEnabled(true)));
        expect(railItems()).toEqual(['Info', 'Files', 'Changes', 'Docs', 'Terminal', 'Tasks', 'Browser']);
    });

    it('shows Info in place of a Browser tab the project was left on, and does not build the browser', async () => {
        act(() => ui().openSidePanelTab('browser'));
        await settle();
        expect(panel()?.textContent).toContain('The browser');
        await act(async () => void (await store.browserSettings.setEnabled(false)));
        await settle();
        expect(panel()?.textContent).toContain('The info');
        expect(panel()?.textContent).not.toContain('The browser');
        expect(panel()?.querySelector('section')?.getAttribute('data-tab')).toBe('info');
        expect(rail()!.querySelector('[aria-current="page"]')?.textContent).toBe('Info');
    });
});
