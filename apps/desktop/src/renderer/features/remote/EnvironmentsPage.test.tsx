// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EnvironmentsPage } from './EnvironmentsPage';
import { remoteEnvironments } from './remoteStore';
import { BUILD, buttonNamed, LAB, type MockBridge, mockBridge, press, settle, stateOf, watching } from './testing';

import type { OpenConfirmModalOptions } from '@clowdy/components/modals';
import type { RemoteFailure, RemoteState } from '../../../shared/remote';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const confirm = vi.hoisted(() => vi.fn());
const toasts = vi.hoisted(() => ({ info: vi.fn(), error: vi.fn(), success: vi.fn() }));

vi.mock('@clowdy/components/modals', async importOriginal => ({
    ...(await importOriginal<typeof import('@clowdy/components/modals')>()),
    openConfirmModal: confirm,
}));
vi.mock('@clowdy/components/Toast', () => ({ toast: toasts }));

const Page = watching(EnvironmentsPage);

const FINGERPRINT = 'SHA256:nThbg6kXUpJWGl7E1IGOCspRomTxdCARLviKw6E5SY8';

let container: HTMLDivElement;
let root: Root;
let stop: () => void;

async function draw(state: RemoteState, bridge: MockBridge = mockBridge(state)) {
    const started = remoteEnvironments.start(bridge);

    stop = started.stop;
    await started.loaded;
    act(() => root.render(<Page />));
    await settle();

    return bridge;
}

/** The card of an environment, by its name. */
const card = (name: string) => container.querySelector<HTMLElement>(`section[aria-label="${name}"]`)!;
const text = (element: Element | null | undefined) => element?.textContent ?? '';

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    confirm.mockReset();
    toasts.error.mockReset();
    window.sessionStorage.clear();
});

afterEach(() => {
    act(() => root.unmount());
    stop?.();
    container.remove();
    delete (window as { desktop?: unknown }).desktop;
});

describe('Environments page', () => {
    it('says remote environments are unavailable where the app has no remote bridge', async () => {
        const started = remoteEnvironments.start(undefined);

        stop = started.stop;
        act(() => root.render(<Page />));
        await settle();

        expect(text(container)).toContain('Remote environments are unavailable');
        expect(buttonNamed(container, 'Connect')).toBeUndefined();
    });

    it('lists each saved SSH machine with its address and badge without a local switching card', async () => {
        await draw(stateOf(null));

        const cards = [...container.querySelectorAll('section[aria-label]')].map(section =>
            section.getAttribute('aria-label')
        );

        expect(cards).toEqual(['Build server', 'Home lab']);
        expect(text(card('Build server'))).toContain('deploy@build.example.com:22');
        expect(text(card('Build server'))).toContain('Not connected');
        expect(text(card('Home lab'))).toContain('max@192.168.1.40:2222');
    });

    it('connects multiple SSH machines independently', async () => {
        const bridge = await draw(stateOf('env_build', { state: 'connected', serverVersion: '0.1.0', protocol: 4 }));

        await press(buttonNamed(card('Home lab'), 'Connect'));
        expect(bridge.connect).toHaveBeenCalledWith('env_lab');
    });

    it('shows a connected environment with its server version, and disconnects it by id', async () => {
        const bridge = await draw(stateOf('env_build', { state: 'connected', serverVersion: '0.1.0', protocol: 4 }));

        expect(text(card('Build server'))).toContain('Connected');
        expect(text(card('Build server'))).toContain('Clowdy server 0.1.0');

        await press(buttonNamed(card('Build server'), 'Disconnect'));

        expect(bridge.disconnect).toHaveBeenCalledExactlyOnceWith('env_build');
    });

    it('tells a restarted server apart: the notice the main process sends is on the card', async () => {
        await draw(
            stateOf('env_build', {
                state: 'connected',
                serverVersion: '0.1.0',
                protocol: 4,
                notice: 'The server was restarted, so the runs in progress were interrupted',
            })
        );

        expect(text(card('Build server'))).toContain('The server restarted');
        expect(text(card('Build server'))).toContain('the runs in progress were interrupted');
    });

    it('asks the person to compare the host key before the first connection, and trusts exactly what it showed', async () => {
        const bridge = await draw(
            stateOf('env_build', { state: 'needs-trust', keyType: 'ssh-ed25519', fingerprint: FINGERPRINT })
        );
        const shown = card('Build server');

        expect(text(shown)).toContain('Needs trust');
        expect(text(shown)).toContain('build.example.com');
        expect(text(shown)).toContain('ssh-ed25519');
        expect(shown.querySelector('[aria-label="Fingerprint"]')?.textContent).toContain(FINGERPRINT);
        expect(shown.querySelector('[aria-label="Command"]')?.textContent).toContain(
            'ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub'
        );
        expect(buttonNamed(shown, 'Copy fingerprint')).toBeDefined();
        expect(buttonNamed(shown, 'Disconnect')).toBeUndefined();

        await press(buttonNamed(shown, 'Trust and connect'));

        expect(bridge.trust).toHaveBeenCalledExactlyOnceWith('env_build', FINGERPRINT);
    });

    it('cancels a host-key prompt by disconnecting that environment', async () => {
        const bridge = await draw(
            stateOf('env_build', { state: 'needs-trust', keyType: 'ssh-ed25519', fingerprint: FINGERPRINT })
        );

        await press(buttonNamed(card('Build server'), 'Cancel'));

        expect(bridge.disconnect).toHaveBeenCalledExactlyOnceWith('env_build');
        expect(bridge.trust).not.toHaveBeenCalled();
    });

    it('shows a lost connection with how long it has been down and the reason the main process gave', async () => {
        await draw(
            stateOf('env_build', {
                state: 'reconnecting',
                since: Date.now() - 134_000,
                reason: 'The tunnel dropped, and the run in progress was interrupted',
            })
        );

        expect(text(card('Build server'))).toContain('Reconnecting');
        expect(text(card('Build server'))).toMatch(/Reconnecting for 2m 1\ds/);
        expect(text(card('Build server'))).toContain('the run in progress was interrupted');
    });

    const failures: Array<[RemoteFailure, string, string]> = [
        ['ssh-missing', 'SSH missing', "SSH isn't installed on this computer"],
        ['unreachable', 'Unreachable', "Can't reach build.example.com"],
        ['host-key-changed', 'Host key changed', "The server's identity changed"],
        ['auth', 'Key refused', 'The server refused your key'],
        ['no-daemon', 'Server unavailable', 'Clowdy could not reach the server'],
        ['protocol-mismatch', 'Version mismatch', 'The server and the app are different versions'],
        ['unknown', 'Failed', 'Something went wrong'],
    ];

    it.each(failures)(
        'explains a %s failure with its badge, its next step and the main process words',
        async (failure, badge, title) => {
            await draw(stateOf('env_build', { state: 'failed', failure, message: 'ssh said: no route' }));

            const shown = text(card('Build server'));

            expect(shown).toContain(badge);
            expect(shown).toContain(title);
            expect(shown).toContain('ssh said: no route');
        }
    );

    it('keeps retired Direct records out of the connection list without altering saved state', async () => {
        const state = stateOf(null);
        state.environments[0] = { ...state.environments[0], transport: 'direct' };
        await draw(state);
        expect(card('Build server')).toBeFalsy();
        expect(state.environments[0].transport).toBe('direct');
    });

    it('retries a failed connection', async () => {
        const bridge = await draw(
            stateOf('env_build', { state: 'failed', failure: 'unreachable', message: 'timed out' })
        );

        await press(buttonNamed(card('Build server'), 'Try again'));

        expect(bridge.connect).toHaveBeenCalledWith('env_build');
    });

    it('offers an update only after checking the installed release', async () => {
        const state = stateOf('env_build', { state: 'connected', serverVersion: '1', protocol: 4 });
        const bridge = mockBridge(state);
        bridge.checkUpdate.mockResolvedValue({ version: 41, available: true });
        await draw(state, bridge);
        expect(buttonNamed(card('Build server'), 'Update server')).toBeUndefined();
        await press(buttonNamed(card('Build server'), 'Check for server updates'));
        await settle();
        await press(buttonNamed(card('Build server'), 'Update server'));
        expect(bridge.update).toHaveBeenCalledWith('env_build');
    });

    it('shows an update in progress', async () => {
        await draw({
            ...stateOf('env_build', { state: 'connected', serverVersion: '1', protocol: 4 }),
            updatingId: 'env_build',
        });
        expect(text(card('Build server'))).toContain('Updating server');
        expect(buttonNamed(card('Build server'), 'Update server')).toBeUndefined();
    });

    it('shows an update failure after a successful availability check', async () => {
        const state = stateOf('env_build', { state: 'connected', serverVersion: '1', protocol: 4 });
        const bridge = mockBridge(state);
        bridge.checkUpdate.mockResolvedValue({ version: 41, available: true });
        bridge.update.mockRejectedValue(new Error('Update refused'));
        await draw(state, bridge);
        await press(buttonNamed(card('Build server'), 'Check for server updates'));
        await press(buttonNamed(card('Build server'), 'Update server'));
        await bridge.send({ ...state, updateResult: { id: 'env_build', message: 'Update refused', failed: true } });

        expect(card('Build server').querySelector('[role="alert"]')?.textContent).toBe('Update refused');
        expect(buttonNamed(card('Build server'), 'Check for server updates')).toBeDefined();
    });

    it('checks the server before offering installation', async () => {
        const bridge = await draw(stateOf('env_build', { state: 'failed', failure: 'no-daemon', message: '' }));

        await settle();
        expect(bridge.checkInstall).toHaveBeenCalledWith('env_build');
        await press(buttonNamed(card('Build server'), 'Install server'));
        expect(bridge.install).toHaveBeenCalledWith('env_build');
    });

    it('checks again after a connection retry remains unavailable', async () => {
        const bridge = await draw(stateOf('env_build', { state: 'failed', failure: 'no-daemon', message: '' }));
        await settle();
        expect(bridge.checkInstall).toHaveBeenCalledTimes(1);

        await press(buttonNamed(card('Build server'), 'Try again'));
        await settle();
        expect(bridge.checkInstall).toHaveBeenCalledTimes(2);
    });

    it('does not offer installation when the check cannot establish absence', async () => {
        const state = stateOf('env_build', { state: 'failed', failure: 'no-daemon', message: '' });
        const bridge = mockBridge(state);
        bridge.checkInstall.mockRejectedValue(new Error('Existing server data'));
        await draw(state, bridge);

        expect(buttonNamed(card('Build server'), 'Install server')).toBeUndefined();
        expect(text(card('Build server'))).toContain('Existing server data');
        expect(buttonNamed(card('Build server'), 'Check again')).toBeDefined();
    });

    it('allows retrying an unsuccessful installation check', async () => {
        const state = stateOf('env_build', { state: 'failed', failure: 'no-daemon', message: '' });
        const bridge = mockBridge(state);
        bridge.checkInstall.mockRejectedValueOnce(new Error('Cannot check yet'));
        await draw(state, bridge);
        expect(buttonNamed(card('Build server'), 'Install server')).toBeUndefined();

        await press(buttonNamed(card('Build server'), 'Check again'));
        await settle();
        expect(bridge.checkInstall).toHaveBeenCalledTimes(2);
        expect(buttonNamed(card('Build server'), 'Install server')).toBeDefined();
    });

    it('shows an ongoing installation', async () => {
        const state = stateOf('env_build', { state: 'failed', failure: 'no-daemon', message: '' });
        await draw({ ...state, installingId: 'env_build' });

        expect(buttonNamed(card('Build server'), 'Installing…')).toBeDefined();
        expect(buttonNamed(card('Build server'), 'Try again')?.disabled).toBe(true);
        expect(buttonNamed(card('Home lab'), 'Connect')?.disabled).toBe(true);
    });

    it('warns that the server identity changed, refuses to connect, and offers no way to accept it', async () => {
        await draw(stateOf('env_build', { state: 'failed', failure: 'host-key-changed', message: 'key mismatch' }));

        const shown = card('Build server');

        expect(text(shown)).toContain('refuses to connect');
        expect(text(shown)).toContain('remove this environment and add it again');
        expect(buttonNamed(shown, 'Trust and connect')).toBeUndefined();
        expect(buttonNamed(shown, 'Try again')).toBeUndefined();
        expect(buttonNamed(shown, 'Trust')).toBeUndefined();
        expect(buttonNamed(shown, 'Remove Build server')).toBeDefined();
    });

    it('shows recovery help when no daemon answers without global setup instructions', async () => {
        await draw(stateOf('env_build', { state: 'failed', failure: 'no-daemon', message: 'no daemon.json' }));

        expect(card('Build server').querySelector('[aria-label="Command"]')?.textContent).toBe(
            '~/.local/bin/clowdy-server status'
        );

        expect(container.querySelector('a[href*="apps/daemon/server/README.md#install"]')).toBeNull();
    });

    it('does not offer a reinstall command on a version mismatch', async () => {
        await draw(stateOf('env_build', { state: 'failed', failure: 'protocol-mismatch', message: '' }));

        expect(card('Build server').querySelector('[aria-label="Command"]')).toBeNull();
    });

    it('says the app asks for no password when the key is refused', async () => {
        await draw(stateOf('env_build', { state: 'failed', failure: 'auth', message: 'denied' }));

        expect(text(card('Build server'))).toContain('~/.ssh');
        expect(text(card('Build server'))).toContain("doesn't ask for passwords");
    });

    it('follows the main process live', async () => {
        const bridge = await draw(stateOf(null));

        expect(text(card('Build server'))).toContain('Not connected');

        await bridge.send(stateOf('env_build', { state: 'connecting' }));
        expect(text(card('Build server'))).toContain('Connecting');

        await bridge.send(stateOf('env_build', { state: 'connected', serverVersion: '0.2.0', protocol: 4 }));
        expect(text(card('Build server'))).toContain('Clowdy server 0.2.0');

        await bridge.send({ ...stateOf(null), environments: [LAB] });
        expect(container.querySelector('section[aria-label="Build server"]')).toBeNull();
    });

    it('asks before it removes an environment, and removes it once confirmed', async () => {
        const bridge = await draw(stateOf(null));

        await press(buttonNamed(card('Build server'), 'Remove Build server'));

        const options = confirm.mock.calls.at(-1)![0] as OpenConfirmModalOptions;

        expect(options.title).toBe('Remove Build server?');
        expect(options.destructive).toBe(true);
        expect(bridge.remove).not.toHaveBeenCalled();

        await options.onConfirm();

        expect(bridge.remove).toHaveBeenCalledExactlyOnceWith(BUILD.id);
    });

    it('prevents editing while connected without window-switching copy', async () => {
        await draw(stateOf('env_build', { state: 'connected', serverVersion: '0.1.0', protocol: 4 }));

        await press(buttonNamed(card('Build server'), 'Remove Build server'));

        const options = confirm.mock.calls.at(-1)![0] as OpenConfirmModalOptions;

        expect(String(options.message)).not.toContain('You go back to This Mac');
        expect(buttonNamed(card('Build server'), 'Edit Build server')?.disabled).toBe(true);
        expect(buttonNamed(card('Home lab'), 'Edit Home lab')?.disabled).toBe(false);
    });

    it('says what the main process refused as a toast', async () => {
        const bridge = mockBridge(stateOf(null));

        bridge.connect.mockRejectedValue(
            new Error("Error invoking remote method 'desktop:remote-connect': Error: No such environment")
        );
        await draw(stateOf(null), bridge);
        await press(buttonNamed(card('Build server'), 'Connect'));

        expect(toasts.error).toHaveBeenCalledWith({ message: 'No such environment' });
    });

    it('ends no sentence of a single phrase with a period', async () => {
        await draw(stateOf('env_build', { state: 'connected', serverVersion: '0.1.0', protocol: 4 }));

        for (const element of container.querySelectorAll('[class]')) {
            const own = [...element.childNodes]
                .filter(node => node.nodeType === Node.TEXT_NODE)
                .map(node => node.textContent!.trim())
                .join(' ');

            if (own.endsWith('.')) expect(own.slice(0, -1)).toMatch(/[.!?]\s/);
        }
    });
});
