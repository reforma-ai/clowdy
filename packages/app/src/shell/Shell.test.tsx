// @vitest-environment happy-dom
import * as m from '@clowdy/i18n/messages';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../daemon/fixtureTransport';
import { spaceSwitcher } from '../features/agents/spaceSwitcherPreference';
import { railLabels } from '../features/sidePanel/railLabelsPreference';
import { RootStore, RootStoreProvider } from '../stores';
import { Shell } from './Shell';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let reactRoot: Root;
let store: RootStore;

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
    spaceSwitcher.setMode('tabs');
    railLabels.setShown(true);
});

afterEach(() => {
    act(() => reactRoot.unmount());
    container.remove();
    store?.dispose();
    spaceSwitcher.setMode('tabs');
    railLabels.setShown(true);
    vi.unstubAllGlobals();
});

describe('Shell mascot placement', () => {
    it.each([
        { platform: 'win32', position: Node.DOCUMENT_POSITION_FOLLOWING },
        { platform: 'darwin', position: Node.DOCUMENT_POSITION_PRECEDING },
    ])('places one mascot beside the workspace on $platform', async ({ platform, position }) => {
        vi.stubGlobal('desktop', { platform, onFindCommand: () => () => undefined });
        store = new RootStore(new FixtureTransport(), { storage: undefined });
        await store.load();
        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={store}>
                    <Shell />
                </RootStoreProvider>
            );
        });

        const pokes = container.querySelectorAll(`button[aria-label="${m.desktop_workspace_poke_mascot()}"]`);
        expect(pokes).toHaveLength(1);
        const workspace = container.querySelector('main')!;
        expect(pokes[0]!.compareDocumentPosition(workspace)).toBe(position);
    });
});

describe('Shell loading rail reservation', () => {
    it('reserves the right rail and inset space during desktop loading and releases reservation once ready', async () => {
        let releaseSnapshot!: () => void;
        const gate = new Promise<void>(resolve => {
            releaseSnapshot = resolve;
        });
        const transport = new FixtureTransport();
        const origSnapshot = transport.getRootSnapshot.bind(transport);
        vi.spyOn(transport, 'getRootSnapshot').mockImplementation(async () => {
            await gate;
            return origSnapshot();
        });

        store = new RootStore(transport, { storage: undefined });
        const loading = store.load();

        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={store}>
                    <Shell />
                </RootStoreProvider>
            );
        });

        const shell = container.firstElementChild as HTMLElement;
        const main = container.querySelector('main')!;

        expect(store.phase).toBe('loading');
        expect(shell.hasAttribute('data-side-rail-shown')).toBe(false);
        expect(main.hasAttribute('data-reserve-rails')).toBe(true);
        expect(main.hasAttribute('data-leading-rail-reserved')).toBe(false);

        await act(async () => {
            releaseSnapshot();
            await loading;
        });

        expect(store.phase).toBe('ready');
        expect(shell.hasAttribute('data-side-rail-shown')).toBe(true);
        expect(main.hasAttribute('data-reserve-rails')).toBe(false);
        expect(main.hasAttribute('data-leading-rail-reserved')).toBe(false);
    });

    it('mirrors compact rail and vertical space switcher preferences before ready', async () => {
        spaceSwitcher.setMode('rail');
        railLabels.setShown(false);
        store = new RootStore(new FixtureTransport(), { storage: undefined });

        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={store}>
                    <Shell />
                </RootStoreProvider>
            );
        });

        const main = container.querySelector('main')!;
        expect(container.querySelector('[data-side-rail-compact]')).not.toBeNull();
        expect(main.hasAttribute('data-reserve-rails')).toBe(true);
        expect(main.hasAttribute('data-leading-rail-reserved')).toBe(true);
    });

    it('does not reserve desktop rails while loading in cloudOnly mode', async () => {
        store = new RootStore(new FixtureTransport(), { storage: undefined, cloudOnly: true });

        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={store}>
                    <Shell />
                </RootStoreProvider>
            );
        });

        const main = container.querySelector('main')!;
        expect(main.hasAttribute('data-reserve-rails')).toBe(false);
        expect(main.hasAttribute('data-leading-rail-reserved')).toBe(false);
    });
});
