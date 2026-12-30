// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { TransportError } from '../../daemon/transport';
import { RootStore, RootStoreProvider } from '../../stores';
import { named } from './accessibleName';
import { WorktreeCleanupRow } from './WorktreeCleanupRow';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('defaults to 12 hours and persists the selected automatic cleanup delay', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const view = createRoot(container);
    const transport = new FixtureTransport();
    const store = new RootStore(transport);
    try {
        await store.load();
        await act(async () =>
            view.render(
                <RootStoreProvider value={store}>
                    <WorktreeCleanupRow />
                </RootStoreProvider>
            )
        );
        const button = () => named<HTMLButtonElement>(container, 'button', 'Auto-clean worktrees')!;
        await vi.waitFor(() => expect(button().textContent).toBe('After 12 hours'));
        expect(container.querySelector('[data-settings-search-id="worktrees.auto-cleanup"] svg')).not.toBeNull();

        await act(async () => button().click());
        const options = [...document.querySelectorAll<HTMLElement>('[role="option"]')];
        expect(options.map(option => option.textContent)).toEqual([
            'Off',
            'After 1 hour',
            'After 12 hours',
            'After 1 day',
            'After 3 days',
            'After 7 days',
        ]);

        const oneDay = options.find(option => option.textContent === 'After 1 day')!;
        await act(async () => oneDay.click());

        expect(button().textContent).toBe('After 1 day');
        expect(await transport.getWorktreeCleanup()).toEqual({ delay: '1d' });
        expect(localStorage.getItem('clowdy:devices-worktree-cleanup-delay')).toBe('"1d"');
    } finally {
        act(() => view.unmount());
        container.remove();
        store.dispose();
    }
});

it('shows an update hint and disables the control against an older daemon without /v1/worktree-cleanup', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const view = createRoot(container);
    const transport = new FixtureTransport();
    vi.spyOn(transport, 'getWorktreeCleanup').mockRejectedValue(new TransportError('Not found', 404));
    const store = new RootStore(transport);
    try {
        await store.load();
        await act(async () =>
            view.render(
                <RootStoreProvider value={store}>
                    <WorktreeCleanupRow />
                </RootStoreProvider>
            )
        );
        const button = () => named<HTMLButtonElement>(container, 'button', 'Auto-clean worktrees')!;
        await vi.waitFor(() => expect(container.textContent).toContain('Update Clowdy on this device'));
        expect(button().disabled).toBe(true);
    } finally {
        act(() => view.unmount());
        container.remove();
        store.dispose();
    }
});
