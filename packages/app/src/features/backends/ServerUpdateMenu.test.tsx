// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { toast } from '@clowdy/components/Toast';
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
const dialog = () => document.querySelector('[role="dialog"]');
const text = () => dialog()?.textContent;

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

it('launches one update and shows clear status callouts through waiting and completion', async () => {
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
    expect(dialog()?.querySelector('[data-color="success"]')).not.toBeNull();
    expect(text()).toContain(m.desktop_connections_server_update_scheduled());
    expect(text()).toContain(m.desktop_connections_server_update_waiting_for_idle());
    expect(text()).not.toContain('Release verified');
    expect(buttonNamed(dialog()!, m.common_close())).not.toBeNull();

    check.mockResolvedValue({
        ...status,
        installedVersion: 12,
        availableVersion: null,
        operation: { ...running, status: 'successful', output: 'Server is ready' },
    });
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(dialog()?.querySelector('[data-color="success"]')).not.toBeNull();
    expect(text()).toContain(m.desktop_connections_server_updated({ version: 12 }));
    expect(text()).not.toContain('Server is ready');
    await press(buttonNamed(document.body, m.desktop_workspace_details())!);
    expect(text()).toContain('Server is ready');
    const count = check.mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(10000));
    expect(check).toHaveBeenCalledTimes(count);
    await press(buttonNamed(dialog()!, m.common_close())!);
    expect(dialog()).toBeNull();
});

it('shows failure detail directly in a danger alert, keeps raw output in details, and lets the user retry', async () => {
    vi.useFakeTimers();
    const check = vi
        .fn()
        .mockResolvedValueOnce({ ...status, operation: running })
        .mockResolvedValueOnce({
            ...status,
            operation: { ...running, status: 'failed', detail: 'Release check failed', output: 'stderr trace' },
        })
        .mockResolvedValue({
            ...status,
            installedVersion: 12,
            availableVersion: null,
            operation: { id: 'op2', version: 12, status: 'successful', startedAt: 2 },
        });
    const apply = vi.fn().mockResolvedValue({ id: 'op2', version: 12, status: 'running', startedAt: 2 });
    await act(async () => root.render(<ServerUpdateMenuSection targetKey="ssh:one" request={{ check, apply }} />));
    await act(async () => {
        container.querySelector('button')!.click();
        await vi.advanceTimersByTimeAsync(300);
    });
    expect(apply).not.toHaveBeenCalled();
    expect(check).toHaveBeenLastCalledWith(undefined);
    expect(dialog()?.querySelector('[role="alert"][data-color="danger"]')).not.toBeNull();
    expect(text()).toContain(m.desktop_connections_server_update_failed());
    expect(text()).toContain('Release check failed');
    expect(text()).not.toContain('stderr trace');
    await press(buttonNamed(document.body, m.desktop_workspace_details())!);
    expect(text()).toContain('stderr trace');

    await press(buttonNamed(dialog()!, m.desktop_try_again())!);
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(apply).toHaveBeenCalledExactlyOnceWith(12);
    expect(text()).toContain(m.desktop_connections_server_updated({ version: 12 }));
});

it('shows a warning alert with retry for a busy server', async () => {
    vi.useFakeTimers();
    const check = vi
        .fn()
        .mockResolvedValueOnce({ ...status, operation: running })
        .mockResolvedValue({ ...status, operation: { ...running, status: 'busy' } });
    const apply = vi.fn();
    await act(async () => root.render(<ServerUpdateMenuSection targetKey="ssh:one" request={{ check, apply }} />));
    await act(async () => {
        container.querySelector('button')!.click();
        await vi.advanceTimersByTimeAsync(300);
    });
    expect(apply).not.toHaveBeenCalled();
    expect(dialog()?.querySelector('[data-color="warning"]')).not.toBeNull();
    expect(text()).toContain(m.desktop_connections_server_update_busy_title());
    expect(text()).toContain(m.desktop_connections_server_update_busy());
    expect(buttonNamed(document.body, m.desktop_workspace_details())).toBeFalsy();
    expect(buttonNamed(dialog()!, m.desktop_try_again())).not.toBeNull();
});

it('shows an error toast when clicking check for server updates fails', async () => {
    const errorToast = vi.spyOn(toast, 'error').mockReturnValue('toast-1');
    const check = vi
        .fn()
        .mockResolvedValueOnce({
            supported: true,
            installedVersion: 6747,
            availableVersion: null,
            discoveryError: 'The bundle manifest is not signed by the release key',
            operation: null,
        })
        .mockResolvedValueOnce({
            supported: true,
            installedVersion: 6747,
            availableVersion: null,
            discoveryError: 'The bundle manifest is not signed by the release key',
            operation: null,
        })
        .mockRejectedValueOnce(new Error('Connection refused'));
    const apply = vi.fn();

    await act(async () => root.render(<ServerUpdateMenuSection targetKey="ssh:one" request={{ check, apply }} />));
    expect(errorToast).not.toHaveBeenCalled();

    await act(async () => {
        container.querySelector('button')!.click();
    });
    expect(errorToast).toHaveBeenCalledWith({
        title: m.desktop_connections_server_check_failed(),
        message: 'The bundle manifest is not signed by the release key',
    });

    await act(async () => {
        container.querySelector('button')!.click();
    });
    expect(errorToast).toHaveBeenLastCalledWith({
        title: m.desktop_connections_server_check_failed(),
        message: 'Connection refused',
    });
});

it('delivers the error toast if the user clicks during an in-flight check and closes the menu before it fails', async () => {
    const errorToast = vi.spyOn(toast, 'error').mockReturnValue('toast-1');
    let rejectCheck!: (error: Error) => void;
    const check = vi.fn().mockImplementation(
        () =>
            new Promise((_, reject) => {
                rejectCheck = reject;
            })
    );
    const apply = vi.fn();

    await act(async () => root.render(<ServerUpdateMenuSection targetKey="ssh:one" request={{ check, apply }} />));
    await act(async () => {
        container.querySelector('button')!.click();
    });
    expect(check).toHaveBeenCalledTimes(1);

    await act(async () => root.render(null));
    await act(async () => {
        rejectCheck(new Error('Gateway timeout'));
    });
    expect(errorToast).toHaveBeenCalledExactlyOnceWith({
        title: m.desktop_connections_server_check_failed(),
        message: 'Gateway timeout',
    });
});

it('shows retry when apply fails and omits retry when the update result cannot be confirmed', async () => {
    vi.useFakeTimers();
    const check = vi
        .fn()
        .mockResolvedValueOnce(status)
        .mockResolvedValue({
            ...status,
            operation: { id: 'other-op', version: 12, status: 'successful', startedAt: 2 },
        });
    const apply = vi
        .fn()
        .mockRejectedValueOnce(new Error('Release is no longer available'))
        .mockResolvedValueOnce(running);

    await act(async () => root.render(<ServerUpdateMenuSection targetKey="ssh:one" request={{ check, apply }} />));
    await act(async () => {
        container.querySelector('button')!.click();
        await vi.advanceTimersByTimeAsync(100);
    });
    expect(dialog()?.querySelector('[role="alert"][data-color="danger"]')).not.toBeNull();
    expect(text()).toContain(m.desktop_connections_server_update_failed());
    expect(text()).toContain('Release is no longer available');
    expect(buttonNamed(dialog()!, m.desktop_try_again())).not.toBeNull();

    await press(buttonNamed(dialog()!, m.desktop_try_again())!);
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(apply).toHaveBeenCalledTimes(2);
    expect(text()).toContain(m.desktop_connections_server_update_result_unavailable());
    expect(buttonNamed(dialog()!, m.desktop_try_again())).toBeFalsy();
});
