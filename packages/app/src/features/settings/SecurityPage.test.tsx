// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { fixtureSshKeys } from '../sshKeys/fixtureSshKeys';
import { sshKeySharing } from '../sshKeys/sshKeySharing';
import { SecurityPage } from './SecurityPage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
    sshKeySharing.start(undefined);
    Reflect.deleteProperty(window, 'desktop');
    document.body.innerHTML = '';
});

it('shows macOS access and opens the selected settings pane without requesting access', async () => {
    const open = vi.fn().mockResolvedValue(undefined);
    const status = vi.fn().mockResolvedValue({ accessibility: 'unknown', screen: 'allowed', microphone: 'denied' });
    Object.defineProperty(window, 'desktop', {
        configurable: true,
        value: { platform: 'darwin', systemAccess: { open, status } },
    });
    const element = document.createElement('div');
    document.body.append(element);
    const root = createRoot(element);
    await act(async () => root.render(<SecurityPage />));
    expect(element.querySelector('[data-tone=success]')?.textContent).toBe('Allowed');
    expect([...element.querySelectorAll('[data-tone=neutral]')].map(chip => chip.textContent)).toEqual([
        'Unknown',
        'Unknown',
        'Unknown',
    ]);
    expect(element.querySelector('[data-tone=danger]')?.textContent).toBe('Denied');
    const microphone = element.querySelector<HTMLButtonElement>('button[aria-label="Open Microphone settings"]')!;
    await act(async () => microphone.click());
    expect(open).toHaveBeenCalledWith('microphone');
    const button = element.querySelector<HTMLButtonElement>('button[aria-label="Open Accessibility settings"]')!;
    await act(async () => button.click());
    expect(open).toHaveBeenCalledWith('accessibility');
    await act(async () => root.unmount());
});

it('does not show macOS permission states on Windows', async () => {
    Object.defineProperty(window, 'desktop', { configurable: true, value: { platform: 'win32' } });
    const element = document.createElement('div');
    document.body.append(element);
    const root = createRoot(element);
    await act(async () => root.render(<SecurityPage />));
    expect(element.querySelectorAll('button')).toHaveLength(0);
    await act(async () => root.unmount());
});

it('shows only the SSH keys on a phone', async () => {
    sshKeySharing.start(fixtureSshKeys('?sshKeys=mobile'));
    await sshKeySharing.refresh();
    const element = document.createElement('div');
    document.body.append(element);
    const root = createRoot(element);
    await act(async () => root.render(<SecurityPage />));
    expect(element.textContent).toContain('SSH keys from this phone');
    expect(element.textContent).not.toContain('macOS');
    await act(async () => root.unmount());
});

it('says so on a phone that cannot keep keys', async () => {
    const bridge = fixtureSshKeys('?sshKeys=mobile-empty')!;
    const state = await bridge.state();
    sshKeySharing.start({ ...bridge, state: async () => ({ ...state, supported: false }) });
    await sshKeySharing.refresh();
    const element = document.createElement('div');
    document.body.append(element);
    const root = createRoot(element);
    await act(async () => root.render(<SecurityPage />));
    expect(element.textContent).toBe('This phone has no secure hardware for SSH keys');
    await act(async () => root.unmount());
});

it('does not offer settings actions in an older shell without the bridge', async () => {
    Object.defineProperty(window, 'desktop', { configurable: true, value: { platform: 'darwin' } });
    const element = document.createElement('div');
    document.body.append(element);
    const root = createRoot(element);
    await act(async () => root.render(<SecurityPage />));
    expect([...element.querySelectorAll('button')].every(button => button.disabled)).toBe(true);
    await act(async () => root.unmount());
});

it('shows an unreadable window as a control issue rather than a permission denial', async () => {
    Object.defineProperty(window, 'desktop', {
        configurable: true,
        value: {
            platform: 'darwin',
            systemAccess: {
                open: vi.fn(),
                status: vi
                    .fn()
                    .mockResolvedValue({ accessibility: 'allowed', screen: 'allowed', computerIssue: 'window' }),
            },
        },
    });
    const element = document.createElement('div');
    document.body.append(element);
    const root = createRoot(element);
    await act(async () => root.render(<SecurityPage />));
    expect(element.textContent).toContain('An app window could not be read');
    expect(element.textContent).not.toContain('permission denied');
    await act(async () => root.unmount());
});

it('offers the relevant settings pane after a reported screen access issue', async () => {
    const open = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window, 'desktop', {
        configurable: true,
        value: {
            platform: 'darwin',
            systemAccess: {
                open,
                status: vi
                    .fn()
                    .mockResolvedValue({ accessibility: 'unknown', screen: 'unknown', computerIssue: 'screen' }),
            },
        },
    });
    const element = document.createElement('div');
    document.body.append(element);
    const root = createRoot(element);
    await act(async () => root.render(<SecurityPage />));
    expect(element.querySelector('[data-tone=danger]')?.textContent).toBe('Denied');
    const button = element.querySelector<HTMLButtonElement>('button[aria-label="Open system settings"]')!;
    await act(async () => button.click());
    expect(open).toHaveBeenCalledWith('screen');
    await act(async () => root.unmount());
});
