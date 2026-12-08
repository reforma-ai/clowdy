// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { buttonNamed, press, settle } from '../remote/testing';
import { LocalConnectionDetails } from './LocalConnectionDetails';

import type { OpenConfirmModalOptions } from '@clowdy/components/modals';
import type { DesktopBridge } from '../../../shared/bridge';

const confirm = vi.hoisted(() => vi.fn());
vi.mock('@clowdy/components/modals', async original => ({
    ...(await original<typeof import('@clowdy/components/modals')>()),
    openConfirmModal: confirm,
}));
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    confirm.mockReset();
    const create = Modal.create.bind(Modal);
    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
});
afterEach(async () => {
    for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});
async function draw(bridge: Partial<DesktopBridge>) {
    vi.stubGlobal('desktop', bridge);
    act(() => root.render(<LocalConnectionDetails />));
    await settle();
}

test('enables with an interface address, keeps the issued key only until dismissed and never reloads it', async () => {
    let on = false;
    let finish!: () => void;
    const pending = new Promise<void>(resolve => {
        finish = resolve;
    });
    const enable = vi.fn(async () => {
        await pending;
        on = true;
        return { host: '192.168.1.2', port: 4747, key: 'a'.repeat(64) };
    });
    await draw({
        localDirectStatus: async () => (on ? { status: 'on', host: '192.168.1.2', port: 4747 } : { status: 'off' }),
        localDirectInterfaces: async () => [{ name: 'en0', address: '192.168.1.2' }],
        enableLocalDirectAccess: enable,
    });
    await press(buttonNamed(document.body, 'Turn on incoming access'));
    await settle();
    await press(buttonNamed(document.body.querySelector('[role="dialog"]')!, 'Turn on incoming access'));
    await settle();
    expect(buttonNamed(document.body, 'Turning on…')?.disabled).toBe(true);
    expect([...Modal.opened].at(-1)?.dismissable).toBe(false);
    await act(async () => {
        finish();
    });
    await settle();
    expect(enable).toHaveBeenCalledWith({ host: '192.168.1.2', port: 4747 });
    expect(document.querySelector('[data-testid="direct-key"]')?.textContent).toContain('a'.repeat(64));
    await press(buttonNamed(document.body, 'Dismiss key'));
    expect(document.querySelector('[data-testid="direct-key"]')).toBeNull();
    act(() => root.render(<LocalConnectionDetails key="reopened" />));
    await settle();
    expect(document.querySelector('[data-testid="direct-key"]')).toBeNull();
});

test('rotation waits for confirmation and shows only the new key', async () => {
    const rotate = vi.fn(async () => ({ key: 'b'.repeat(64) }));
    await draw({
        localDirectStatus: async () => ({ status: 'on', host: '192.168.1.2', port: 4747 }),
        rotateLocalDirectKey: rotate,
    });
    await press(buttonNamed(document.body, 'Rotate key'));
    expect(rotate).not.toHaveBeenCalled();
    const options = confirm.mock.calls.at(-1)![0] as OpenConfirmModalOptions;
    expect(options.destructive).toBe(true);
    await act(async () => options.onConfirm());
    expect(document.querySelector('[data-testid="direct-key"]')?.textContent).toContain('b'.repeat(64));
});

test('a failed bind reports the reason and allows turning access off', async () => {
    await draw({
        localDirectStatus: async () => ({
            status: 'failed',
            host: '192.168.1.2',
            port: 4747,
            reason: 'Port is already in use',
        }),
    });
    expect(document.body.textContent).toContain('Port is already in use');
    expect(buttonNamed(document.body, 'Copy configured url')).toBeDefined();
    expect(buttonNamed(document.body, 'Turn off')).toBeDefined();
});

test('environment-managed access allows revocation but no enabling or rotation', async () => {
    const revoke = vi.fn(async () => undefined);
    await draw({
        localDirectStatus: async () => ({ status: 'managed-by-env', host: '192.168.1.2', port: 4747 }),
        revokeLocalDirectAccess: revoke,
    });
    expect(buttonNamed(document.body, 'Rotate key')).toBeUndefined();
    expect(buttonNamed(document.body, 'Turn on incoming access')).toBeUndefined();
    await press(buttonNamed(document.body, 'Turn off'));
    const options = confirm.mock.calls.at(-1)![0] as OpenConfirmModalOptions;
    await act(async () => options.onConfirm());
    expect(revoke).toHaveBeenCalledOnce();
});
