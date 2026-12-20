// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { ProjectProvider, RootStore, RootStoreProvider } from '../../stores';
import { useOpenFileInBrowser } from './useOpenFileInBrowser';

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
let seen: ReturnType<typeof useOpenFileInBrowser>;
const command = vi.fn();

/** A menu of a file as far as it asks: it draws whether it can open the file in the Browser. */
function Probe() {
    seen = useOpenFileInBrowser();

    return <p>{seen ? 'Open in Browser' : 'No browser'}</p>;
}

beforeEach(async () => {
    command.mockReset().mockResolvedValue({});
    window.desktop = { browser: { command } } as unknown as typeof window.desktop;
    store = new RootStore(new FixtureTransport(), { storage: memory() });
    await store.load();
    container = document.createElement('div');
    document.body.append(container);
    tree = createRoot(container);
    act(() =>
        tree.render(
            <RootStoreProvider value={store}>
                <ProjectProvider value={store.selectedProject!}>
                    <Probe />
                </ProjectProvider>
            </RootStoreProvider>
        )
    );
});

afterEach(() => {
    act(() => tree.unmount());
    container.remove();
    store.dispose();
    window.desktop = undefined;
});

describe('opening a file in the browser', () => {
    it('is offered while the built-in browser is on, and opens a tab of the Browser with the file', async () => {
        expect(container.textContent).toBe('Open in Browser');
        seen!('/Users/me/index.html');
        expect(command).toHaveBeenCalledExactlyOnceWith({ type: 'new', url: 'file:///Users/me/index.html' });
    });

    it('is not offered once the browser is turned off, in a menu that was drawn before, and is again when it is on', async () => {
        await act(async () => void (await store.browserSettings.setEnabled(false)));
        expect(container.textContent).toBe('No browser');
        expect(seen).toBeUndefined();
        await act(async () => void (await store.browserSettings.setEnabled(true)));
        expect(container.textContent).toBe('Open in Browser');
    });
});
