// @vitest-environment happy-dom
import { observable, runInAction } from 'mobx';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { BrowserLinks } from './BrowserLinks';

const store = vi.hoisted(() => ({ current: undefined as unknown }));

vi.mock('../../stores', () => ({ useRootStore: () => store.current }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
    delete (window as { desktop?: unknown }).desktop;
});

it('tells the browser which space the window shows, when it starts and each time it changes', async () => {
    const root = observable({
        selectedProjectId: 'prj_a' as string | undefined,
        ui: { forProject: () => ({ chatId: null, openSidePanelTab: () => undefined }) },
    });
    const command = vi.fn(async () => ({ tabs: [], selectedId: null }));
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

it('gives the main process the link destinations while a space is open, and sends every link out without one', async () => {
    const root = observable({
        selectedProjectId: 'prj_a' as string | undefined,
        ui: { forProject: () => ({ chatId: null, openSidePanelTab: () => undefined }) },
    });
    const setLinkDestinations = vi.fn(async () => undefined);
    store.current = root;
    (window as { desktop?: unknown }).desktop = {
        browser: {
            command: vi.fn(async () => ({ tabs: [], selectedId: null })),
            setLinkDestinations,
            setActiveChat: vi.fn(async () => undefined),
            onOpenLink: () => () => undefined,
            onControlRequested: () => () => undefined,
        },
    };
    const container = document.createElement('div');
    document.body.append(container);
    const tree = createRoot(container);

    await act(async () => tree.render(<BrowserLinks />));
    await act(async () => runInAction(() => (root.selectedProjectId = undefined)));
    await act(async () => tree.unmount());

    expect(setLinkDestinations.mock.calls).toEqual([
        [{ web: 'system', local: 'clowdy' }],
        [{ web: 'system', local: 'system' }],
        [{ web: 'system', local: 'system' }],
    ]);
    container.remove();
});
