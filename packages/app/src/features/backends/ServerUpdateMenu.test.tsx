// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import * as m from '@clowdy/i18n/messages';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { buttonNamed, press } from '../remote/testing';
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
const status = { supported: true, installedVersion: 10, availableVersion: 12, operation: null } as const;
const running = { id: 'op', version: 12, status: 'running', startedAt: 1 } as const;
const text = () => document.querySelector('[role="dialog"]')?.textContent;

beforeEach(() => {
    const create = Modal.create.bind(Modal);
    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
});

afterEach(async () => {
    vi.useRealTimers();
    await act(async () => {
        root.render(null);
        for (const modal of Modal.opened) await modal.close(false);
    });
    vi.restoreAllMocks();
});

it('launches one update and shows its verified result after the device reconnects', async () => {
    vi.useFakeTimers();
    const check = vi.fn().mockResolvedValue({ ...status, canCheckOperation: true });
    const apply = vi.fn().mockResolvedValue(running);
    await act(async () => root.render(<ServerUpdateMenuSection targetKey="ssh:one" request={{ check, apply }} />));
    await act(async () => vi.advanceTimersByTimeAsync(10000));
    expect(check).toHaveBeenCalledTimes(1);
    check.mockRejectedValue(new Error('Device is restarting'));
    await act(async () => {
        container.querySelector('button')!.click();
        container.querySelector('button')!.click();
        await vi.advanceTimersByTimeAsync(300);
    });
    expect(apply).toHaveBeenCalledExactlyOnceWith(12);
    expect(check).toHaveBeenLastCalledWith(true);
    expect(text()).toContain(m.desktop_connections_server_update_reconnecting());

    await act(async () => root.render(null));
    check.mockResolvedValue({
        ...status,
        operation: { ...running, phase: 'waiting-for-idle', output: 'Release verified' },
    });
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(text()).toContain(m.desktop_connections_server_update_waiting_for_idle());
    expect(text()).not.toContain('Release verified');

    check.mockResolvedValue({
        ...status,
        installedVersion: 12,
        availableVersion: null,
        operation: { ...running, status: 'successful', output: 'Server is ready' },
    });
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(text()).toContain(m.desktop_connections_server_updated({ version: 12 }));
    expect(text()).not.toContain('Server is ready');
    await press(buttonNamed(document.body, m.desktop_workspace_details())!);
    expect(text()).toContain('Server is ready');
    const count = check.mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(10000));
    expect(check).toHaveBeenCalledTimes(count);
});

it.each([
    { status: 'failed', detail: 'Release check failed', message: m.desktop_connections_server_update_failed },
    { status: 'busy', detail: undefined, message: m.desktop_connections_server_update_busy },
])('shows a $status result from an older server without starting another update', async outcome => {
    vi.useFakeTimers();
    const check = vi
        .fn()
        .mockResolvedValueOnce({ ...status, operation: running })
        .mockResolvedValue({ ...status, operation: { ...running, status: outcome.status, detail: outcome.detail } });
    const apply = vi.fn();
    await act(async () => root.render(<ServerUpdateMenuSection targetKey="ssh:one" request={{ check, apply }} />));
    await act(async () => {
        container.querySelector('button')!.click();
        await vi.advanceTimersByTimeAsync(300);
    });
    expect(apply).not.toHaveBeenCalled();
    expect(check).toHaveBeenLastCalledWith(undefined);
    expect(text()).toContain(outcome.message());
    const details = buttonNamed(document.body, m.desktop_workspace_details());
    if (outcome.detail) {
        expect(text()).not.toContain(outcome.detail);
        await press(details);
        expect(text()).toContain(outcome.detail);
    } else {
        expect(details).toBeFalsy();
    }
});
