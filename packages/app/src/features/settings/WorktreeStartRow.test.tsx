// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { named } from './accessibleName';
import { WorktreeStartRow } from './WorktreeStartRow';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('defaults to checkout and persists the selected base policy in the daemon', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const view = createRoot(container);
    const transport = new FixtureTransport();
    const store = new RootStore(transport);
    const otherWindow = new RootStore(transport);
    try {
        await store.load();
        await otherWindow.load();
        await act(async () =>
            view.render(
                <RootStoreProvider value={store}>
                    <WorktreeStartRow />
                </RootStoreProvider>
            )
        );
        const button = () => named<HTMLButtonElement>(container, 'button', 'Start from')!;
        expect(button().textContent).toBe('Default checkout');
        await act(async () => button().click());
        const base = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
            option => option.textContent === 'Base branch'
        )!;
        await act(async () => base.click());
        expect(store.worktreeStart).toBe('base');
        expect(button().textContent).toBe('Base branch');
        expect((await transport.getRootSnapshot()).worktreeStart).toBe('base');
        expect(otherWindow.worktreeStart).toBe('base');
        // Kept for the person's other devices.
        expect(localStorage.getItem('clowdy:devices-worktree-start')).toBe('"base"');
    } finally {
        act(() => view.unmount());
        container.remove();
        store.dispose();
        otherWindow.dispose();
    }
});
