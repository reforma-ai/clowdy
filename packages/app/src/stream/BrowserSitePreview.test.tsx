// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../daemon/fixtureTransport';
import { onHostedBrowserLink } from '../features/browser/hostedBrowserLinks';
import { RootStore, RootStoreProvider } from '../stores';
import { BrowserSitePreview } from './BrowserSitePreview';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const memory = () => {
    const data = new Map<string, string>();

    return {
        getItem: (key: string) => data.get(key) ?? null,
        setItem: (key: string, value: string) => void data.set(key, value),
    };
};

let container: HTMLDivElement;
let tree: Root;
let store: RootStore;
const command = vi.fn();
const open = vi.fn();

const buttons = () => [...container.querySelectorAll<HTMLButtonElement>('button')];
const byLabel = (label: string) =>
    buttons().filter(button => (button.getAttribute('aria-label') ?? button.textContent) === label);
const click = (button: HTMLButtonElement) => act(async () => button.click());

beforeEach(async () => {
    command.mockReset().mockResolvedValue({});
    open.mockReset();
    vi.spyOn(window, 'open').mockImplementation(open);
    window.desktop = { browser: { command } } as unknown as typeof window.desktop;
    store = new RootStore(new FixtureTransport(), { storage: memory() });
    await store.load();
    container = document.createElement('div');
    document.body.append(container);
    tree = createRoot(container);
    act(() =>
        tree.render(
            <RootStoreProvider value={store}>
                <BrowserSitePreview url="https://example.com/docs" title="Example docs" />
            </RootStoreProvider>
        )
    );
});

afterEach(() => {
    act(() => tree.unmount());
    container.remove();
    store.dispose();
    window.desktop = undefined;
    vi.restoreAllMocks();
});

describe('the card of a site the agent opened', () => {
    it('opens the site in a new tab of the browser panel while the built-in browser is on', async () => {
        expect(byLabel('Open in Browser').length).toBeGreaterThan(0);
        await click(byLabel('Open in Browser')[0]!);
        expect(command).toHaveBeenCalledExactlyOnceWith({
            type: 'revealOrOpen',
            space: store.selectedProjectId,
            url: 'https://example.com/docs',
        });
        expect(open).not.toHaveBeenCalled();
        expect(store.ui.forProject(store.selectedProjectId!).sidePanelTab).toBe('browser');
    });

    it('opens the site on the device the panel shows, never in the local tabs behind it', async () => {
        const projectId = store.selectedProjectId!;
        const binding = store.panelPlaceBinding(projectId)!;
        vi.spyOn(store, 'panelPlaceBinding').mockReturnValue(
            Object.assign(Object.create(binding), { isLocal: false, daemonId: 'enrolled:c:a' })
        );
        const opened = vi.fn();
        const stop = onHostedBrowserLink(
            { uiProjectId: projectId, daemonId: 'enrolled:c:a', nativeProjectId: binding.project.id },
            opened
        );
        await click(byLabel('Open in Browser')[0]!);
        stop();
        expect(opened).toHaveBeenCalledExactlyOnceWith('https://example.com/docs');
        expect(command).not.toHaveBeenCalled();
    });

    it('shows the very tab the agent opened the site in while the browser still has it, and opens the address once it is gone', async () => {
        const render = () =>
            act(() =>
                tree.render(
                    <RootStoreProvider value={store}>
                        <BrowserSitePreview url="https://example.com/docs" title="Example docs" tabId="tab-agent" />
                    </RootStoreProvider>
                )
            );
        render();
        await click(byLabel('Open in Browser')[0]!);
        expect(command).toHaveBeenCalledExactlyOnceWith({
            type: 'revealOrOpen',
            space: store.selectedProjectId,
            url: 'https://example.com/docs',
            id: 'tab-agent',
        });
    });

    it('opens the site in the system browser, by its own name, once the built-in browser is off', async () => {
        await act(async () => void (await store.browserSettings.setEnabled(false)));

        expect(byLabel('Open in Browser')).toHaveLength(0);
        expect(byLabel('Open in system browser').length).toBeGreaterThan(0);
        for (const button of byLabel('Open in system browser')) expect(button.disabled).toBe(false);
        await click(byLabel('Open in system browser')[0]!);
        expect(open).toHaveBeenCalledExactlyOnceWith('https://example.com/docs', '_blank', 'noopener');
        expect(command).not.toHaveBeenCalled();
        expect(store.ui.forProject(store.selectedProjectId!).sidePanelOpen).toBe(false);
    });

    it('opens the site in the system browser from a window with no browser of its own', async () => {
        window.desktop = undefined;
        await act(async () => void (await store.browserSettings.setEnabled(false)));

        await click(byLabel('Open in system browser')[0]!);
        expect(open).toHaveBeenCalledOnce();
    });
});

it('refuses an explicit hosted card without target capability instead of opening another browser', async () => {
    act(() =>
        tree.render(
            <RootStoreProvider value={store}>
                <BrowserSitePreview url="https://example.com" runId="run" tabId="hosted-tab" browserHost="hosted" />
            </RootStoreProvider>
        )
    );
    await act(async () => {
        buttons().forEach(button => button.click());
    });
    expect(command).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(buttons().every(button => button.disabled)).toBe(true);
});
