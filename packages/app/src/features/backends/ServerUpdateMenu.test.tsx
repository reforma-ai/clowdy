// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { ServerUpdateMenuSection } from './ServerAutoUpdateMenu';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock('@clowdy/components/List', () => ({
    MenuItem: ({ onAction, isDisabled }: { onAction: () => void; isDisabled: boolean }) => (
        <button type="button" disabled={isDisabled} onClick={onAction}>
            Update
        </button>
    ),
    MenuSection: () => null,
}));
const container = document.createElement('div');
const root = createRoot(container);
afterEach(async () => {
    await act(async () => root.render(null));
    vi.useRealTimers();
});
it('checks idle metadata once, applies the selected version and polls only a running operation', async () => {
    vi.useFakeTimers();
    const check = vi
        .fn()
        .mockResolvedValue({ supported: true, installedVersion: 10, availableVersion: 12, operation: null });
    const apply = vi.fn().mockResolvedValue({ id: 'op', version: 12, status: 'running', startedAt: 1 });
    await act(async () => root.render(<ServerUpdateMenuSection targetKey="ssh:one" request={{ check, apply }} />));
    await act(async () => vi.advanceTimersByTimeAsync(15000));
    expect(check).toHaveBeenCalledTimes(1);
    check.mockResolvedValue({
        supported: true,
        installedVersion: 10,
        availableVersion: 12,
        operation: { id: 'op', version: 12, status: 'running', startedAt: 1 },
    });
    await act(async () => container.querySelector('button')!.click());
    expect(apply).toHaveBeenCalledWith(12);
    expect(container.querySelector('button')!.disabled).toBe(true);
    check.mockResolvedValue({
        supported: true,
        installedVersion: 12,
        availableVersion: null,
        operation: { id: 'op', version: 12, status: 'successful', startedAt: 1 },
    });
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(container.querySelector('button')!.disabled).toBe(false);
    const count = check.mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(15000));
    expect(check).toHaveBeenCalledTimes(count);
});
it('holds an apply pending and reconciles persisted outcomes when the route reconnects', async () => {
    let resolveApply!: (value: { id: string; version: number; status: 'running'; startedAt: number }) => void;
    const check = vi
        .fn()
        .mockResolvedValue({ supported: true, installedVersion: 10, availableVersion: 12, operation: null });
    const apply = vi.fn(
        () =>
            new Promise<{ id: string; version: number; status: 'running'; startedAt: number }>(resolve => {
                resolveApply = resolve;
            })
    );
    await act(async () =>
        root.render(<ServerUpdateMenuSection targetKey="ssh:one:connected" request={{ check, apply }} />)
    );
    await act(async () => container.querySelector('button')!.click());
    expect(container.querySelector('button')!.disabled).toBe(true);
    await act(async () => container.querySelector('button')!.click());
    expect(apply).toHaveBeenCalledExactlyOnceWith(12);
    const reconnectedCheck = vi.fn().mockResolvedValue({
        supported: true,
        installedVersion: 12,
        availableVersion: null,
        operation: { id: 'op', version: 12, status: 'successful', startedAt: 1 },
    });
    await act(async () =>
        root.render(
            <ServerUpdateMenuSection targetKey="ssh:one:reconnected" request={{ check: reconnectedCheck, apply }} />
        )
    );
    expect(reconnectedCheck).toHaveBeenCalledTimes(1);
    expect(container.querySelector('button')!.disabled).toBe(false);
    await act(async () => resolveApply({ id: 'op', version: 12, status: 'running', startedAt: 1 }));
    expect(container.querySelector('button')!.disabled).toBe(false);
    expect(reconnectedCheck).toHaveBeenCalledTimes(1);
});
